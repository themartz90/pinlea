#!/usr/bin/env python3
"""Isolated Linux regression checks for concurrent backup and restore maintenance."""

import copy
import fcntl
import hashlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parent.parent
LIVE_PROJECT = Path('/home/martin/Docker/openkeep')
SOURCE_A = 'okr2bcruu0fl7a'
SOURCE_B = 'okr2bcruu0fl7b'
PREFIX = os.environ.get('OPENKEEP_R2_ROUND_PREFIX', '')
BASE_PORT = int(os.environ.get('OPENKEEP_R2_BASE_PORT', '0'))
IMAGE = os.environ.get('OPENKEEP_R2_IMAGE', '')
if not re.fullmatch(r'okr2[a-z0-9_-]{5,30}', PREFIX):
    raise SystemExit('Set OPENKEEP_R2_ROUND_PREFIX to a unique okr2 project prefix.')
if BASE_PORT < 1024 or BASE_PORT + 20 > 65535 or BASE_PORT == 18080:
    raise SystemExit('Set OPENKEEP_R2_BASE_PORT to an isolated non-live port range.')
if not IMAGE:
    raise SystemExit('Set OPENKEEP_R2_IMAGE to the supplied application image.')
if ROOT.resolve() != Path('/tmp/openkeep-r2-20261116-bcruu0Fl') or ROOT == LIVE_PROJECT:
    raise SystemExit('Run only from the supplied isolated /tmp R2 workspace.')
if PREFIX in (SOURCE_A, SOURCE_B) or PREFIX.startswith((SOURCE_A, SOURCE_B)):
    raise SystemExit('The restore prefix must be distinct from fixture projects A and B.')

RUN_ROOT = ROOT / 'runs' / PREFIX
if RUN_ROOT.exists():
    raise SystemExit('The unique regression evidence directory already exists.')
RUN_ROOT.mkdir(parents=True)

spec = importlib.util.spec_from_file_location('portable_backup', ROOT / 'scripts' / 'portable-backup.py')
portable = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(portable)
DOCKER = shutil.which('docker')
if not DOCKER:
    raise SystemExit('Docker is unavailable in the isolated Linux workspace.')
os.environ['OPENKEEP_PORT'] = str(BASE_PORT)
os.environ['OPENKEEP_BASE_URL'] = f'http://localhost:{BASE_PORT}'

RESTORE_PROJECTS = {
    'race': PREFIX + '-race',
    'startup-failure': PREFIX + '-startup-failure',
    'legacy-reject': PREFIX + '-legacy-reject',
    'legacy-ok': PREFIX + '-legacy-ok',
    'legacy-corrupt': PREFIX + '-legacy-corrupt',
}
RESTORE_PORTS = {name: BASE_PORT + 10 + index for index, name in enumerate(RESTORE_PROJECTS)}


def command(args, *, env=None, timeout=60, input_bytes=None):
    result = subprocess.run(args, cwd=ROOT, env=env, input=input_bytes, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'Command failed safely (exit {result.returncode}): {Path(args[0]).name}')
    return result.stdout


def docker_json(args, *, env=None):
    return json.loads(command([DOCKER, *args], env=env).decode())


def compose(project, *args, env=None):
    return command([DOCKER, 'compose', '-p', project, *args], env=env)


def env_for(project=None, port=None, **extra):
    env = os.environ.copy()
    env['OPENKEEP_PORT'] = str(port or BASE_PORT)
    env['OPENKEEP_BASE_URL'] = f'http://localhost:{env["OPENKEEP_PORT"]}'
    if project:
        env['COMPOSE_PROJECT_NAME'] = project
    env.update({key: str(value) for key, value in extra.items()})
    return env


def project_containers(project):
    ids = command([DOCKER, 'ps', '-aq', '--filter', f'label=com.docker.compose.project={project}']).decode().split()
    return docker_json(['inspect', *ids]) if ids else []


def project_networks(project):
    return command([DOCKER, 'network', 'ls', '-q', '--filter', f'label=com.docker.compose.project={project}']).decode().split()


def project_volumes(project):
    return command([DOCKER, 'volume', 'ls', '-q', '--filter', f'label=com.docker.compose.project={project}']).decode().split()


def require_unused_project(project):
    if project_containers(project) or project_networks(project) or project_volumes(project):
        raise RuntimeError(f'Isolated target project is already in use: {project}')


def require_unused_port(port):
    if port == 18080:
        raise RuntimeError('Refusing to touch the live OpenKeep port.')
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(('127.0.0.1', port))
    except OSError as error:
        raise RuntimeError(f'Isolated target port is already in use: {port}') from error
    finally:
        sock.close()


def service_map(project, env=None):
    return portable.service_map(portable.Compose(project))


def service_states(project, env=None):
    return portable.states(service_map(project, env))


def db_args(project):
    services = service_map(project)
    args, user, name = portable.pg(portable.Compose(project), services)
    return args, user, name


def psql(project, query):
    args, user, name = db_args(project)
    return command(args + ['psql', '-U', user, '-d', name, '-Atc', query], timeout=45).decode().strip()


def database_snapshot(project):
    services = service_map(project)
    compose_obj = portable.Compose(project)
    return portable.db_inventory(compose_obj, services)


def ready_references(project):
    rows = psql(project, "SELECT json_build_object('id',id,'storageId',storage_id,'size',size,'sha256',content_hash,'kind',kind)::text FROM attachments WHERE state='ready' ORDER BY id")
    return [json.loads(line) for line in rows.splitlines() if line]


def wait_ready(port, timeout=90):
    deadline = time.monotonic() + timeout
    url = f'http://127.0.0.1:{port}/ready'
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as response:
                if response.status == 200:
                    return
        except (OSError, urllib.error.URLError, http.client.HTTPException):
            pass
        time.sleep(0.25)
    raise RuntimeError(f'Synthetic app did not become ready on isolated port {port}.')


def wait_marker(directory, pattern, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        matches = sorted(directory.glob(pattern))
        if matches:
            return matches[0]
        time.sleep(0.05)
    raise RuntimeError('Timed out waiting for a bounded test synchronization marker.')


def make_docker_wrapper(directory):
    directory.mkdir(parents=True, exist_ok=True)
    wrapper = directory / 'docker'
    wrapper.write_text('''#!/usr/bin/env python3
import os, pathlib, sys, time
real = os.environ['OPENKEEP_TEST_REAL_DOCKER']
root = pathlib.Path(os.environ['OPENKEEP_TEST_GATE_DIR'])
run = os.environ.get('OPENKEEP_TEST_RUN', 'plain')
pid = os.getppid()
args = sys.argv[1:]
def mark(name):
    (root / f'{name}-{pid}').touch()
def gated(name, release, timeout=180):
    mark(name)
    deadline = time.monotonic() + timeout
    while not (root / release).exists():
        if time.monotonic() >= deadline:
            sys.exit(92)
        time.sleep(0.05)
if args and args[0] == 'info':
    mark(f'info-{run}')
if 'pg_dump' in args:
    gated(f'pgdump-{run}', f'release-{run}')
if 'create' in args and 'compose' in args:
    if run == 'restore-first':
        gated(f'create-{run}', f'release-{run}', 240)
    elif run == 'restore-second':
        mark(f'create-{run}')
        sys.exit(97)
if os.environ.get('OPENKEEP_TEST_BLOCK_DOCKER_WRITES') == '1':
    mutation = (('compose' in args and any(item in args for item in ('create','up','start','run','down','rm'))) or
                (args and args[0] in ('start','stop','pause','unpause','run','rm','volume','network') and
                 (args[0] != 'volume' or 'create' in args) and (args[0] != 'network' or 'create' in args)))
    if mutation:
        mark(f'forbidden-write-{run}')
        sys.exit(98)
os.execv(real, [real] + args)
''')
    wrapper.chmod(0o700)
    return wrapper


def wrapped_env(project, wrapper, gate_dir, run, port=None, **extra):
    env = env_for(project, port, **extra)
    env['PATH'] = str(wrapper.parent) + os.pathsep + env['PATH']
    env['OPENKEEP_TEST_REAL_DOCKER'] = DOCKER
    env['OPENKEEP_TEST_GATE_DIR'] = str(gate_dir)
    env['OPENKEEP_TEST_RUN'] = run
    return env


def spawn_script(script, args, env):
    return subprocess.Popen(['bash', f'scripts/{script}.sh', *map(str, args)], cwd=ROOT, env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True)


def finish_process(process, timeout=240):
    try:
        return process.wait(timeout=timeout)
    except subprocess.TimeoutExpired as error:
        stop_process(process)
        raise RuntimeError('Maintenance subprocess exceeded its bounded deadline.') from error


def stop_process(process):
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=5)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass


def wait_for_flock(process, timeout=10):
    expected = {'x86_64': {73}, 'aarch64': {32}}.get(os.uname().machine, {32, 73})
    path = Path('/proc') / str(process.pid) / 'syscall'
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            return False
        try:
            fields = path.read_text().split()
            if fields and int(fields[0], 0) in expected:
                return True
        except (OSError, ValueError):
            pass
        time.sleep(0.025)
    return False


def reset_service_states(project, original):
    containers = service_map(project)
    real = DOCKER
    by_name = {name: containers[name]['Id'] for name in original if name in containers}
    for name, state in original.items():
        if name in by_name and containers[name]['State']['Paused'] and not state['paused']:
            subprocess.run([real, 'unpause', by_name[name]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for name in ['db', 'app', 'processing']:
        if name in by_name and original[name]['running'] and not containers[name]['State']['Running']:
            subprocess.run([real, 'start', by_name[name]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    containers = service_map(project)
    for name in ['app', 'processing', 'db']:
        if name in by_name and not original[name]['running'] and containers[name]['State']['Running']:
            subprocess.run([real, 'stop', by_name[name]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    containers = service_map(project)
    for name, state in original.items():
        if name in by_name and state['paused'] and not containers[name]['State']['Paused']:
            subprocess.run([real, 'pause', by_name[name]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if service_states(project) != original:
        raise RuntimeError('Could not restore the source project service states after the test.')


def target_image(project, env):
    config = json.loads(compose(project, 'config', '--format', 'json', env=env))
    image = config['services']['app'].get('image') or f'{project}-app'
    command([DOCKER, 'tag', IMAGE, image], timeout=30)
    return image


def target_snapshot(project):
    containers = project_containers(project)
    named = [item for item in containers if item['Config']['Labels'].get('com.docker.compose.oneoff') != 'True']
    return {
        'containers': sorted((item['Id'], item['Config']['Labels'].get('com.docker.compose.service'),
                              item['Config']['Labels'].get('org.openkeep.restore-run'), item['State']['Running'],
                              item['State'].get('Health', {}).get('Status')) for item in named),
        'volumes': sorted((volume['Name'], (docker_json(['volume', 'inspect', volume['Name']])[0].get('Labels') or {}).get('org.openkeep.restore-run'))
                          for item in named for volume in item.get('Mounts', []) if volume['Type'] == 'volume')
    }


def wait_healthy(project, port, timeout=45):
    wait_ready(port, timeout)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        services = {item['Config']['Labels'].get('com.docker.compose.service'): item for item in project_containers(project)}
        if services.get('db', {}).get('State', {}).get('Health', {}).get('Status') == 'healthy' and services.get('app', {}).get('State', {}).get('Health', {}).get('Status') == 'healthy':
            return
        time.sleep(0.25)
    raise RuntimeError('Restored test target did not report healthy app and database containers.')


def target_media_inventory(project):
    app = next((item for item in project_containers(project) if item['Config']['Labels'].get('com.docker.compose.service') == 'app' and item['Config']['Labels'].get('com.docker.compose.oneoff') != 'True'), None)
    if not app:
        raise RuntimeError('Restored target has no app container.')
    mount = next((item for item in app['Mounts'] if item['Destination'] == '/app/media'), None)
    if not mount or mount['Type'] != 'volume':
        raise RuntimeError('Restored target media is not on a named volume.')
    script = "const fs=require('node:fs'),p=require('node:path'),c=require('node:crypto');const root='/data';const out={};for(const n of fs.readdirSync(root)){const f=p.join(root,n),s=fs.statSync(f);if(s.isFile())out[n]={size:s.size,sha256:c.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}}process.stdout.write(JSON.stringify(out))"
    data = command([DOCKER, 'run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'node',
                    '--mount', f"type=volume,src={mount['Name']},dst=/data,readonly", IMAGE, '-e', script], timeout=60)
    return json.loads(data)


def insert_legacy_fixture(project):
    owner_id = psql(project, 'SELECT id FROM users ORDER BY created_at LIMIT 1')
    if not owner_id:
        raise RuntimeError('The supplied synthetic source fixture has no owner.')
    import_id = str(uuid.uuid4())
    staged_id, staged_storage = str(uuid.uuid4()), str(uuid.uuid4())
    sql = (
        f"INSERT INTO imports(owner_id,id,kind,status,report,archive_size) VALUES ('{owner_id}','{import_id}','takeout','failed','[]'::jsonb,321);"
        f"INSERT INTO attachments(owner_id,id,storage_id,filename,media_type,kind,size,state) VALUES ('{owner_id}','{staged_id}','{staged_storage}','r2-staged.png','image/png','image',5,'staged');"
    )
    args, user, name = db_args(project)
    command(args + ['psql', '-U', user, '-d', name, '-v', 'ON_ERROR_STOP=1', '-c', sql], timeout=45)
    app = service_map(project)['app']
    root = portable.environment(app, 'OPENKEEP_MEDIA_ROOT', '/app/media')
    js = f"const fs=require('node:fs'),p=require('node:path');fs.writeFileSync(p.join(process.env.OPENKEEP_MEDIA_ROOT||'/app/media','{staged_storage}.upload'),Buffer.from('stage'))"
    command([DOCKER, 'exec', app['Id'], 'node', '-e', js], timeout=30)
    return {'importId': import_id, 'stagedAttachmentId': staged_id, 'stagedStorageId': staged_storage}


def rewrite_tar(source, destination, *, extra_files=(), corrupt_name=None):
    with tarfile.open(source, 'r:gz') as original, tarfile.open(destination, 'w:gz') as rebuilt:
        seen = set()
        for member in original:
            name = str(PurePosixPath(member.name))
            if name in seen:
                raise RuntimeError('Fixture media archive unexpectedly contains duplicate paths.')
            seen.add(name)
            if not member.isfile():
                rebuilt.addfile(member)
                continue
            stream = original.extractfile(member)
            if stream is None:
                raise RuntimeError('Unable to read the synthetic media fixture archive.')
            data = stream.read()
            if name == corrupt_name:
                if not data:
                    raise RuntimeError('Referenced synthetic media file is empty.')
                data = bytes([data[0] ^ 0xff]) + data[1:]
            rebuilt.addfile(copy.copy(member), io.BytesIO(data))
        for name, value in extra_files:
            if name in seen:
                raise RuntimeError('Synthetic legacy archive entry already exists.')
            data = value if isinstance(value, bytes) else value.encode()
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o600
            info.uid = info.gid = 1000
            rebuilt.addfile(info, io.BytesIO(data))


def prepare_legacy(source, destination, *, extra_files=(), corrupt_name=None):
    shutil.copytree(source, destination)
    tar_path = destination / 'media.tar.gz'
    rebuilt = destination / 'media.rebuilt.tar.gz'
    rewrite_tar(tar_path, rebuilt, extra_files=extra_files, corrupt_name=corrupt_name)
    rebuilt.replace(tar_path)
    (destination / 'metadata.json').write_text('{"format":1}\n')
    sums = {name: portable.sha(destination / name) for name in ('openkeep.dump', 'media.tar.gz', 'metadata.json')}
    (destination / 'SHA256SUMS').write_text(''.join(f'{value}  {name}\n' for name, value in sums.items()))


def wait_for_http_code(port, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/ready', timeout=2) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code
        except (OSError, urllib.error.URLError, http.client.HTTPException):
            time.sleep(0.25)
    return None


def run_backup_race(original_states, b_snapshot, refs):
    gate = RUN_ROOT / 'backup-gate'
    gate.mkdir(parents=True)
    wrapper = make_docker_wrapper(RUN_ROOT / 'bin-backup')
    first_dir, second_dir = RUN_ROOT / 'backup-one', RUN_ROOT / 'backup-two'
    env1 = wrapped_env(SOURCE_A, wrapper, gate, 'backup-first', BASE_PORT)
    env2 = wrapped_env(SOURCE_A, wrapper, gate, 'backup-second', BASE_PORT)
    first = second = None
    try:
        first = spawn_script('backup', [first_dir], env1)
        marker1 = wait_marker(gate, 'pgdump-backup-first-*')
        during = service_states(SOURCE_A)
        if during.get('app', {}).get('running') or during.get('processing', {}).get('running'):
            raise RuntimeError('Backup did not stop every source writer before pg_dump.')
        if not during.get('db', {}).get('running'):
            raise RuntimeError('Source database was not running for pg_dump.')
        second = spawn_script('backup', [second_dir], env2)
        wait_marker(gate, 'info-backup-second-*')
        if not wait_for_flock(second):
            raise RuntimeError('Second backup did not block on the per-project flock.')
        if len(list(gate.glob('pgdump-backup-*-*'))) != 1 or first.poll() is not None or second.poll() is not None:
            raise RuntimeError('Overlapping backup entered pg_dump twice or exited before release.')
        if service_states(SOURCE_A) != during or project_snapshot(SOURCE_B) != b_snapshot:
            raise RuntimeError('A source or unrelated project changed while backup was gated.')
        (gate / 'release-backup-second').touch()
        (gate / 'release-backup-first').touch()
        if finish_process(first) != 0 or finish_process(second) != 0:
            raise RuntimeError('A serialized backup did not complete successfully.')
        one = portable.validate_backup(first_dir)
        two = portable.validate_backup(second_dir)
        if one['database'] != two['database'] or one['media'] != two['media'] or one['mediaReferences'] != two['mediaReferences']:
            raise RuntimeError('Serialized backups did not contain matching fixture snapshots.')
        if one['mediaReferences'] != refs or one['services'] != original_states or two['services'] != original_states:
            raise RuntimeError('Backup snapshot or original service states did not match the synthetic source.')
        if service_states(SOURCE_A) != original_states or project_snapshot(SOURCE_B) != b_snapshot:
            raise RuntimeError('Backup changed source service states or unrelated project B.')
        return {'pgDumpEntrantsBeforeRelease': 1, 'secondAtFlockBeforeRelease': True,
                'writerStatesDuringPgDump': during, 'snapshotsMatch': True, 'sourceStatesRestored': True,
                'unrelatedProjectUnchanged': True, 'metadata': one}
    finally:
        for name in ('release-backup-first', 'release-backup-second'):
            (gate / name).touch()
        for process in (first, second):
            if process:
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    stop_process(process)
        if service_states(SOURCE_A) != original_states:
            reset_service_states(SOURCE_A, original_states)


def run_restore_race(backup_path, b_snapshot):
    project = RESTORE_PROJECTS['race']
    port = RESTORE_PORTS['race']
    env_config = env_for(project, port)
    target_image(project, env_config)
    gate = RUN_ROOT / 'restore-gate'
    gate.mkdir(parents=True)
    wrapper = make_docker_wrapper(RUN_ROOT / 'bin-restore')
    env1 = wrapped_env(project, wrapper, gate, 'restore-first', port, OPENKEEP_RESTORE_PROJECT=project,
                       OPENKEEP_RESTORE_PORT=port, OPENKEEP_RESTORE_BASE_URL=f'http://localhost:{port}', OPENKEEP_RESTORE_READY_TIMEOUT=90)
    env2 = wrapped_env(project, wrapper, gate, 'restore-second', port, OPENKEEP_RESTORE_PROJECT=project,
                       OPENKEEP_RESTORE_PORT=port, OPENKEEP_RESTORE_BASE_URL=f'http://localhost:{port}', OPENKEEP_RESTORE_READY_TIMEOUT=90)
    first = second = None
    try:
        first = spawn_script('restore', [backup_path], env1)
        wait_marker(gate, 'create-restore-first-*')
        if project_containers(project) or project_networks(project) or project_volumes(project):
            raise RuntimeError('First restore touched Docker before its gated create call.')
        second = spawn_script('restore', [backup_path], env2)
        if not wait_for_flock(second):
            raise RuntimeError('Second restore did not block on the per-project flock.')
        if list(gate.glob('create-restore-second-*')) or first.poll() is not None or second.poll() is not None:
            raise RuntimeError('Two restores entered target creation or exited before the first gate released.')
        (gate / 'release-restore-first').touch()
        if finish_process(first, 180) != 0:
            raise RuntimeError('First restore did not finish and pass its bounded readiness check.')
        wait_healthy(project, port)
        first_snapshot = target_snapshot(project)
        if not first_snapshot['containers'] or len({item[2] for item in first_snapshot['containers']}) != 1:
            raise RuntimeError('First restore containers do not share one invocation owner token.')
        if any(token != first_snapshot['containers'][0][2] for _, token in first_snapshot['volumes']):
            raise RuntimeError('First restore volumes do not share the container owner token.')
        if finish_process(second, 60) != 1:
            raise RuntimeError('Second restore did not reject the project created by the first restore.')
        if list(gate.glob('create-restore-second-*')) or target_snapshot(project) != first_snapshot:
            raise RuntimeError('Second restore entered create or changed the first restore target.')
        wait_healthy(project, port)
        if project_snapshot(SOURCE_B) != b_snapshot:
            raise RuntimeError('Restore race changed unrelated project B.')
        return {'createEntrantsBeforeRelease': 1, 'secondAtFlockBeforeRelease': True,
                'secondRejectedExistingTarget': True, 'firstTargetRemainsHealthyAndOwned': True,
                'ownerToken': first_snapshot['containers'][0][2]}
    finally:
        (gate / 'release-restore-first').touch()
        for process in (first, second):
            if process:
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    stop_process(process)


def restore_target(name, backup_path, *, port, wrapper, gate, run, extra_env=None):
    project = RESTORE_PROJECTS[name]
    env = env_for(project, port, OPENKEEP_RESTORE_PROJECT=project, OPENKEEP_RESTORE_PORT=port,
                  OPENKEEP_RESTORE_BASE_URL=f'http://localhost:{port}', OPENKEEP_RESTORE_READY_TIMEOUT=90)
    if extra_env:
        env.update(extra_env)
    if wrapper:
        env['PATH'] = str(wrapper.parent) + os.pathsep + env['PATH']
        env['OPENKEEP_TEST_REAL_DOCKER'] = DOCKER
        env['OPENKEEP_TEST_GATE_DIR'] = str(gate)
        env['OPENKEEP_TEST_RUN'] = run
    return subprocess.run(['bash', 'scripts/restore.sh', str(backup_path)], cwd=ROOT, env=env,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)


def test_startup_failure(backup_path, b_snapshot):
    project = RESTORE_PROJECTS['startup-failure']
    port = RESTORE_PORTS['startup-failure']
    override = RUN_ROOT / 'startup-failure.override.yaml'
    override.write_text('services:\n  app:\n    command: ["node", "-e", "process.exit(13)"]\n')
    env = env_for(project, port)
    env['COMPOSE_FILE'] = f'{ROOT / "compose.yaml"}:{override}'
    target_image(project, env)
    wrapper = make_docker_wrapper(RUN_ROOT / 'bin-startup-failure')
    gate = RUN_ROOT / 'startup-failure-gate'
    gate.mkdir(parents=True)
    result = restore_target('startup-failure', backup_path, port=port, wrapper=wrapper, gate=gate,
                            run='startup-failure', extra_env={'COMPOSE_FILE': env['COMPOSE_FILE'], 'OPENKEEP_RESTORE_READY_TIMEOUT': '5'})
    states = service_states(project)
    containers = project_containers(project)
    if result.returncode != 1 or set(states) != {'app', 'db'} or any(value['running'] for value in states.values()):
        raise RuntimeError('Startup-failure restore did not stop only its new app and database target.')
    snapshot = target_snapshot(project)
    tokens = {item[2] for item in snapshot['containers']}
    if len(tokens) != 1 or any(token not in tokens for _, token in snapshot['volumes']):
        raise RuntimeError('Startup-failure target contains resources not owned by its restore invocation.')
    if any(item['Config']['Labels'].get('com.docker.compose.project') != project for item in containers):
        raise RuntimeError('Startup-failure target contains an unrelated container.')
    if wait_for_http_code(port, 2) == 200 or project_snapshot(SOURCE_B) != b_snapshot:
        raise RuntimeError('Failed restore remained ready or changed unrelated project B.')
    return {'exitCode': result.returncode, 'readyTimeoutSeconds': 5, 'targetStates': states,
            'ownedByInvocation': True, 'unrelatedProjectUnchanged': True}


def legacy_recovery(backup_path, b_snapshot, fixture_ids):
    legacy = RUN_ROOT / 'format1'
    unreferenced_name = 'r2-unreferenced.synthetic'
    staged_name = fixture_ids['stagedStorageId'] + '.upload'
    orphan_import_name = 'r2-orphan.import'
    prepare_legacy(backup_path, legacy, extra_files=[(unreferenced_name, b'test-only-unreferenced'), (orphan_import_name, b'test-only-source-archive')])

    reject_project = RESTORE_PROJECTS['legacy-reject']
    reject_port = RESTORE_PORTS['legacy-reject']
    target_image(reject_project, env_for(reject_project, reject_port))
    wrapper_reject = make_docker_wrapper(RUN_ROOT / 'bin-legacy-reject')
    gate = RUN_ROOT / 'legacy-reject-gate'
    gate.mkdir(parents=True)
    env = wrapped_env(reject_project, wrapper_reject, gate, 'legacy-reject', reject_port,
                      OPENKEEP_RESTORE_PROJECT=reject_project, OPENKEEP_RESTORE_PORT=reject_port,
                      OPENKEEP_RESTORE_BASE_URL=f'http://localhost:{reject_port}', OPENKEEP_RESTORE_READY_TIMEOUT=5,
                      OPENKEEP_TEST_BLOCK_DOCKER_WRITES='1')
    env.pop('OPENKEEP_RECOVER_FORMAT1', None)
    rejected = subprocess.run(['bash', 'scripts/restore.sh', str(legacy)], cwd=ROOT, env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    if rejected.returncode != 1 or list(gate.glob('forbidden-write-legacy-reject-*')):
        raise RuntimeError('Format 1 backup was not rejected before any Docker write.')
    if project_containers(reject_project) or project_networks(reject_project) or project_volumes(reject_project):
        raise RuntimeError('Default format 1 rejection created target Docker resources.')

    good_project = RESTORE_PROJECTS['legacy-ok']
    good_port = RESTORE_PORTS['legacy-ok']
    target_image(good_project, env_for(good_project, good_port))
    result = restore_target('legacy-ok', legacy, port=good_port, wrapper=None, gate=None, run='legacy-ok',
                            extra_env={'OPENKEEP_RECOVER_FORMAT1': '1'})
    if result.returncode != 0:
        raise RuntimeError('Explicit format 1 recovery did not complete successfully.')
    wait_healthy(good_project, good_port)
    refs = ready_references(good_project)
    if not refs or any(reference['sha256'] != next(item['sha256'] for item in ready_references(SOURCE_A) if item['storageId'] == reference['storageId']) for reference in refs):
        raise RuntimeError('Format 1 recovery did not preserve every database-ready media hash.')
    files = target_media_inventory(good_project)
    expected_files = set()
    for reference in refs:
        binary = reference['storageId'] + '.bin'
        expected_files.add(binary)
        if binary not in files or files[binary] != {'size': reference['size'], 'sha256': reference['sha256']}:
            raise RuntimeError('Format 1 recovery media bytes do not match a ready database reference.')
        if reference['kind'] != 'audio':
            thumbnail = reference['storageId'] + '.thumb.webp'
            expected_files.add(thumbnail)
            if thumbnail not in files:
                raise RuntimeError('An image preview was not regenerated in format 1 recovery.')
    if set(files) != expected_files:
        raise RuntimeError('Format 1 recovery restored a file outside the verified ready binaries and regenerated previews.')
    if unreferenced_name in files or orphan_import_name in files or staged_name in files:
        raise RuntimeError('Format 1 recovery restored unverified archive files.')
    staged_row = psql(good_project, f"SELECT count(*) FROM attachments WHERE id='{fixture_ids['stagedAttachmentId']}' AND state='staged'")
    import_state = psql(good_project, f"SELECT source_state || '|' || archive_size::text || '|' || error FROM imports WHERE id='{fixture_ids['importId']}'")
    if staged_row != '1' or import_state != 'deleted|0|LEGACY_SOURCE_UNVERIFIED':
        raise RuntimeError('Format 1 import cleanup state or retained staged reservation did not match expectations.')

    corrupt = RUN_ROOT / 'format1-corrupt-media'
    corrupt_name = refs[0]['storageId'] + '.bin'
    prepare_legacy(backup_path, corrupt, corrupt_name=corrupt_name)
    bad_project = RESTORE_PROJECTS['legacy-corrupt']
    bad_port = RESTORE_PORTS['legacy-corrupt']
    target_image(bad_project, env_for(bad_project, bad_port))
    bad = restore_target('legacy-corrupt', corrupt, port=bad_port, wrapper=None, gate=None, run='legacy-corrupt',
                         extra_env={'OPENKEEP_RECOVER_FORMAT1': '1'})
    bad_states = service_states(bad_project)
    if bad.returncode != 1 or set(bad_states) != {'app', 'db'} or any(value['running'] for value in bad_states.values()):
        raise RuntimeError('Corrupt referenced legacy media did not fail with its target stopped.')
    bad_snapshot = target_snapshot(bad_project)
    if len({item[2] for item in bad_snapshot['containers']}) != 1 or project_snapshot(SOURCE_B) != b_snapshot:
        raise RuntimeError('Corrupt legacy restore ownership or unrelated project B state changed.')
    return {
        'defaultRejectedBeforeDockerWrites': True,
        'explicitRecoveryReady': True,
        'readyReferencesVerified': len(refs),
        'imageThumbnailsRegenerated': sum(reference['kind'] != 'audio' for reference in refs),
        'unreferencedEntriesOmitted': [unreferenced_name, orphan_import_name, staged_name],
        'legacyImportState': import_state,
        'stagedReservationRetainedWithoutFile': True,
        'corruptReferencedBinaryRejected': True,
        'corruptTargetStates': bad_states,
    }


def project_snapshot(project):
    return {
        'states': service_states(project),
        'containers': sorted((item['Id'], item['Config']['Labels'].get('com.docker.compose.service'), item['Image']) for item in project_containers(project)),
        'database': database_snapshot(project),
        'readyMedia': ready_references(project),
    }


def prepare_source_fixtures():
    for project in (SOURCE_A, SOURCE_B):
        if not project_containers(project):
            raise RuntimeError(f'The supplied fixture project is not available: {project}')
    if wait_for_http_code(BASE_PORT, 2) != 200 or wait_for_http_code(BASE_PORT + 1, 2) != 200:
        raise RuntimeError('Synthetic source A or unrelated project B is not ready on its configured port.')
    staged = insert_legacy_fixture(SOURCE_A)
    refs = ready_references(SOURCE_A)
    if not refs:
        raise RuntimeError('The supplied synthetic source A fixture needs a ready image attachment.')
    original_states = service_states(SOURCE_A)
    b_snapshot = project_snapshot(SOURCE_B)
    a_database = database_snapshot(SOURCE_A)
    a_media = ready_references(SOURCE_A)
    return original_states, b_snapshot, refs, staged, a_database, a_media


def main():
    os.chdir(ROOT)
    for name, project in RESTORE_PROJECTS.items():
        require_unused_project(project)
        require_unused_port(RESTORE_PORTS[name])
    original_states, b_before, refs, fixture_ids, a_database, a_media = prepare_source_fixtures()
    backup_result = run_backup_race(original_states, b_before, refs)
    backup_path = RUN_ROOT / 'moved' / 'different-name'
    backup_path.parent.mkdir(parents=True)
    (RUN_ROOT / 'backup-one').rename(backup_path)
    if portable.validate_backup(backup_path)['database'] != a_database or ready_references(SOURCE_A) != a_media:
        raise RuntimeError('Source A data changed after backup serialization.')

    race_result = run_restore_race(backup_path, b_before)
    failure_result = test_startup_failure(backup_path, b_before)
    legacy_result = legacy_recovery(backup_path, b_before, fixture_ids)
    if service_states(SOURCE_A) != original_states or database_snapshot(SOURCE_A) != a_database or ready_references(SOURCE_A) != a_media:
        reset_service_states(SOURCE_A, original_states)
        raise RuntimeError('Source A changed during isolated maintenance checks.')
    if project_snapshot(SOURCE_B) != b_before:
        raise RuntimeError('Unrelated synthetic project B changed during maintenance checks.')

    evidence = {
        'fixture': {'sourceProject': SOURCE_A, 'unrelatedProject': SOURCE_B, 'prefix': PREFIX,
                    'basePort': BASE_PORT, 'restorePorts': RESTORE_PORTS},
        'backupConcurrency': {key: value for key, value in backup_result.items() if key != 'metadata'},
        'restoreConcurrency': race_result,
        'startupFailure': failure_result,
        'format1Recovery': legacy_result,
        'sourceAStatesPreserved': original_states,
        'sourceADatabaseInventoryPreserved': True,
        'sourceAMediaReferencesPreserved': True,
        'unrelatedProjectBUnchanged': True,
        'livePathAndPortUntouched': True,
    }
    (RUN_ROOT / 'maintenance-regressions.json').write_text(json.dumps(evidence, indent=2) + '\n')
    print(f'Maintenance regressions passed; synthetic evidence is in {RUN_ROOT / "maintenance-regressions.json"}')


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        if isinstance(error, KeyboardInterrupt):
            raise
        # Do not print subprocess diagnostics or environment values, which may
        # contain project credentials. The exception message is synthetic.
        print(f'Maintenance regression check failed: {type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
