#!/usr/bin/env python3
"""Compose backup and clean restore. Requires Python 3 and Docker Compose."""
import hashlib
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent.parent
os.umask(0o077)


def run(args, **kwargs):
    # Subprocess errors can contain credentials, so only report the program.
    result = subprocess.run(args, stderr=subprocess.PIPE, **kwargs)
    if result.returncode:
        raise RuntimeError(f"{args[0]} command failed (exit {result.returncode})")
    return result


def output(args):
    return run(args, stdout=subprocess.PIPE).stdout.decode().strip()


class Compose:
    def __init__(self, project=None):
        self.args = ['docker', 'compose'] + (['-p', project] if project else [])

    def out(self, *args):
        return output(self.args + list(args))

    def call(self, *args, **kwargs):
        return run(self.args + list(args), stdout=subprocess.DEVNULL, **kwargs)

    def containers(self):
        ids = self.out('--profile', '*', 'ps', '-aq').split()
        return json.loads(output(['docker', 'inspect', *ids])) if ids else []


def service_map(compose):
    return {c['Config']['Labels']['com.docker.compose.service']: c for c in compose.containers()}


def maintenance_lock_dir():
    configured = os.environ.get('PINLEA_LOCK_DIR') or os.environ.get('OPENKEEP_LOCK_DIR')
    if configured:
        return Path(configured)
    return Path('/tmp') / f'pinlea-locks-{os.getuid()}'


def open_maintenance_lock(identity):
    lock_dir = maintenance_lock_dir()
    uid = os.getuid()
    os.makedirs(lock_dir, mode=0o700, exist_ok=True)
    dir_fd = os.open(lock_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        dir_stat = os.fstat(dir_fd)
        if not stat.S_ISDIR(dir_stat.st_mode) or dir_stat.st_uid != uid or (stat.S_IMODE(dir_stat.st_mode) & 0o077) != 0:
            raise RuntimeError('Unsafe maintenance lock directory ownership or permissions')
        # Keep this inode between invocations. Unlinking a lock with waiters would
        # let a later process lock a different inode for the same project.
        descriptor = os.open(f'openkeep-maintenance-{identity}.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=dir_fd)
    finally:
        os.close(dir_fd)
    try:
        file_stat = os.fstat(descriptor)
        if not stat.S_ISREG(file_stat.st_mode) or file_stat.st_uid != uid or (stat.S_IMODE(file_stat.st_mode) & 0o077) != 0:
            raise RuntimeError('Unsafe maintenance lock file ownership or permissions')
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


@contextmanager
def project_maintenance(compose):
    config = json.loads(compose.out('--profile', '*', 'config', '--format', 'json'))
    daemon = output(['docker', 'info', '--format', '{{.ID}}'])
    identity = hashlib.sha256((daemon + ':' + config['name']).encode()).hexdigest()
    descriptor = open_maintenance_lock(identity)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        try:
            yield config
        finally:
            fcntl.flock(descriptor, fcntl.LOCK_UN)
    finally:
        os.close(descriptor)


def environment(container, key, default=None):
    for value in container['Config']['Env']:
        if value.startswith(key + '='):
            return value[len(key) + 1:]
    return default


def mount_at(container, destination):
    matches = [m for m in container['Mounts'] if destination == m['Destination'] or destination.startswith(m['Destination'].rstrip('/') + '/')]
    if not matches:
        raise RuntimeError('Required persistent storage is not mounted')
    mount = dict(max(matches, key=lambda m: len(m['Destination'])))
    if mount['Type'] not in ('volume', 'bind'):
        raise RuntimeError('Only volume and bind storage can be backed up')
    mount['RelativeRoot'] = destination[len(mount['Destination']):].strip('/')
    if ',' in mount['Source'] or ',' in mount.get('Name', ''):
        raise RuntimeError('Mount paths containing commas are unsupported')
    return mount


def media_command(image, mount, writable=False):
    source = mount.get('Name') if mount['Type'] == 'volume' else mount['Source']
    spec = f"type={mount['Type']},src={source},dst=/data" + ('' if writable else ',readonly')
    return ['docker', 'run', '--rm', '--interactive', '--network', 'none', '--user', '0', '--entrypoint', 'tar', '--mount', spec, image, '-C', '/data/' + mount['RelativeRoot']]


def sha(path):
    value = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def tar_inventory(path):
    result = {}
    with tarfile.open(path, 'r:gz') as archive:
        for member in archive:
            name = str(PurePosixPath(member.name))
            if name.startswith('/') or '..' in PurePosixPath(name).parts or '\\' in name:
                raise RuntimeError('Unsafe media archive path')
            if member.isdir():
                continue
            if not member.isfile() or name in result:
                raise RuntimeError('Media archives must contain unique regular files')
            digest = hashlib.sha256()
            source = archive.extractfile(member)
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
            result[name] = {'size': member.size, 'sha256': digest.hexdigest()}
    return result


def pg(compose, services):
    db = services['db']
    return compose.args + ['exec', '-T', 'db'], environment(db, 'POSTGRES_USER', 'pinlea'), environment(db, 'POSTGRES_DB', 'pinlea')


def wait_db(compose, services):
    args, user, name = pg(compose, services)
    # The Postgres image starts a socket-only server while initializing an empty volume.
    probe = args + ['pg_isready', '-h', '127.0.0.1', '-U', user, '-d', name]
    for _ in range(90):
        if subprocess.run(probe, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            return
        time.sleep(1)
    raise RuntimeError('Database did not become ready')


def db_inventory(compose, services):
    args, user, name = pg(compose, services)
    tables = output(args + ['psql', '-U', user, '-d', name, '-Atc', "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"]).splitlines()
    inventory = {}
    for table in tables:
        if not re.fullmatch('[a-zA-Z_][a-zA-Z0-9_]*', table):
            raise RuntimeError('Unsupported database table identifier')
        query = f'COPY (SELECT row_to_json(t)::text AS value FROM "{table}" t ORDER BY value) TO STDOUT'
        with tempfile.TemporaryFile() as contents:
            run(args + ['psql', '-U', user, '-d', name, '-v', 'ON_ERROR_STOP=1', '-c', query], stdout=contents)
            contents.seek(0)
            digest, count = hashlib.sha256(), 0
            for line in contents:
                digest.update(line)
                count += 1
            inventory[table] = {'rows': count, 'sha256': digest.hexdigest()}
    return inventory


def media_references(compose, services):
    args, user, name = pg(compose, services)
    query = "SELECT json_build_object('id',id,'storageId',storage_id,'size',size,'sha256',content_hash,'kind',kind)::text FROM attachments WHERE state='ready' ORDER BY id"
    return [json.loads(line) for line in output(args + ['psql', '-U', user, '-d', name, '-Atc', query]).splitlines()]


def retained_imports(compose, services):
    args, user, name = pg(compose, services)
    query = "SELECT json_build_object('id',id,'size',archive_size,'sha256',archive_digest)::text FROM imports WHERE source_state='ready' ORDER BY id"
    return [json.loads(line) for line in output(args + ['psql', '-U', user, '-d', name, '-Atc', query]).splitlines()]


def require_complete_media_references(compose, services):
    args, user, name = pg(compose, services)
    query = """SELECT count(*) FROM notes n CROSS JOIN LATERAL unnest(n.attachment_ids || array_remove(ARRAY[n.audio_attachment_id,n.drawing->>'backgroundAttachmentId',n.drawing->>'previewAttachmentId'],NULL)) ref(id)
WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.owner_id=n.owner_id AND a.id=ref.id AND a.state='ready' AND a.content_hash IS NOT NULL)"""
    if output(args + ['psql', '-U', user, '-d', name, '-Atc', query]) != '0':
        raise RuntimeError('Database note media references cannot all be verified')


def validate_references(metadata, require_previews=True):
    for reference in metadata['mediaReferences']:
        if not re.fullmatch('[a-fA-F0-9-]{36}', reference['storageId']):
            raise RuntimeError('Invalid media storage identity')
        item = metadata['media'].get(reference['storageId'] + '.bin')
        if item != {'size': reference['size'], 'sha256': reference['sha256']}:
            raise RuntimeError('Ready database media does not match the file inventory')
        if require_previews and reference['kind'] != 'audio' and not metadata['media'].get(reference['storageId'] + '.thumb.webp', {}).get('size'):
            raise RuntimeError('Ready image media is missing its thumbnail')
    for source in metadata.get('importReferences', []):
        if metadata['media'].get(source['id'] + '.import') != {'size': source['size'], 'sha256': source['sha256']}:
            raise RuntimeError('Retained import source does not match the file inventory')


def flush_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def states(services):
    return {name: {'running': c['State']['Running'], 'paused': c['State']['Paused']} for name, c in services.items()}


def restore_states(compose, before):
    failures = []
    # Use the already selected container IDs. Compose start may start a
    # dependency too, which would change a previously stopped service's state.
    # Reapply pauses only after all intended containers have been restarted.
    for phase in ['unpause', 'start', 'stop', 'pause']:
        order = ['app', 'processing', 'db'] if phase == 'stop' else ['db', 'app', 'processing']
        for service in order:
            state = before.get(service)
            if not state:
                continue
            try:
                container = service_map(compose)[service]
                current = container['State']
                needed = (phase == 'unpause' and current['Paused']) or (phase == 'start' and state['running'] and not current['Running']) or (phase == 'stop' and not state['running'] and current['Running']) or (phase == 'pause' and state['paused'] and not current['Paused'])
                if needed:
                    run(['docker', phase, container['Id']], stdout=subprocess.DEVNULL)
            except Exception:
                failures.append(service)
    if failures:
        raise RuntimeError('Could not restore service states: ' + ', '.join(failures))


def backup(target):
    compose = Compose()
    with project_maintenance(compose):
        backup_locked(target, compose)


def backup_locked(target, compose):
    services = service_map(compose)
    if 'app' not in services or 'db' not in services:
        raise RuntimeError('Select an existing Compose project with app and db containers')
    before = states(services)
    media = mount_at(services['app'], environment(services['app'], 'PINLEA_MEDIA_ROOT', environment(services['app'], 'OPENKEEP_MEDIA_ROOT', '/app/media')))
    database = mount_at(services['db'], '/var/lib/postgresql')
    if target.exists():
        raise RuntimeError('Backup destination must not already exist')
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix='.openkeep-backup-', dir=target.parent))
    try:
        try:
            # Restoration is active before the first service mutation.
            for service in ['app', 'processing', 'db']:
                state = before.get(service)
                if state and state['paused']:
                    compose.call('unpause', service)
                if service != 'db' and state and state['running']:
                    compose.call('stop', service)
            if not before['db']['running']:
                compose.call('start', 'db')
            wait_db(compose, services)
            require_complete_media_references(compose, services)
            args, user, name = pg(compose, services)
            with (staging / 'openkeep.dump').open('wb') as dump:
                run(args + ['pg_dump', '-U', user, '-d', name, '-Fc'], stdout=dump)
            with (staging / 'media.tar.gz').open('wb') as files:
                run(media_command(services['app']['Image'], media) + ['-czf', '-', '.'], stdout=files)
            metadata = {'format': 2, 'createdAt': datetime.now(timezone.utc).isoformat(),
                        'project': services['app']['Config']['Labels']['com.docker.compose.project'],
                        'services': before, 'mounts': {'media': media, 'database': database},
                        'database': db_inventory(compose, services), 'media': tar_inventory(staging / 'media.tar.gz'),
                        'mediaReferences': media_references(compose, services),
                        'importReferences': retained_imports(compose, services)}
            validate_references(metadata)
            (staging / 'metadata.json').write_text(json.dumps(metadata, indent=2) + '\n')
            checksums = {name: sha(staging / name) for name in ['openkeep.dump', 'media.tar.gz', 'metadata.json']}
            (staging / 'SHA256SUMS').write_text(''.join(f'{value}  {name}\n' for name, value in checksums.items()))
            for path in staging.iterdir():
                with path.open('rb') as stream:
                    os.fsync(stream.fileno())
            flush_directory(staging)
            staging.rename(target)
            flush_directory(target.parent)
        finally:
            restore_states(compose, before)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    print(f'Backup written to {target}')


def validate_backup(source, allow_legacy=False):
    required = {'openkeep.dump', 'media.tar.gz', 'metadata.json'}
    found = {}
    for line in (source / 'SHA256SUMS').read_text().splitlines():
        match = re.fullmatch(r'([a-f0-9]{64})  (openkeep.dump|media.tar.gz|metadata.json)', line)
        if not match or match[2] in found:
            raise RuntimeError('Invalid checksum manifest')
        found[match[2]] = match[1]
    if set(found) != required or any(sha(source / name) != value for name, value in found.items()):
        raise RuntimeError('Backup checksum mismatch')
    metadata = json.loads((source / 'metadata.json').read_text())
    inventory = tar_inventory(source / 'media.tar.gz')
    if metadata.get('format') == 1 and allow_legacy:
        return {**metadata, 'media': inventory, 'legacyRecovery': True}
    if metadata.get('format') != 2:
        raise RuntimeError('Format 1 requires explicit isolated recovery; set PINLEA_RECOVER_FORMAT1=1 after reading operations.md')
    if inventory != metadata['media']:
        raise RuntimeError('Media inventory mismatch')
    validate_references(metadata)
    return metadata


def restore(source):
    project = os.environ.get('PINLEA_RESTORE_PROJECT') or os.environ.get('OPENKEEP_RESTORE_PROJECT', '')
    if not re.fullmatch('[a-z0-9][a-z0-9_-]{0,62}', project):
        raise RuntimeError('Set PINLEA_RESTORE_PROJECT to a new project name')
    restore_port = os.environ.get('PINLEA_RESTORE_PORT') or os.environ.get('OPENKEEP_RESTORE_PORT', '18081')
    restore_base = os.environ.get('PINLEA_RESTORE_BASE_URL') or os.environ.get('OPENKEEP_RESTORE_BASE_URL', 'http://localhost:' + restore_port)
    os.environ['PINLEA_PORT'] = restore_port
    os.environ['PINLEA_BASE_URL'] = restore_base
    os.environ['OPENKEEP_PORT'] = restore_port
    os.environ['OPENKEEP_BASE_URL'] = restore_base
    compose = Compose(project)
    with project_maintenance(compose) as config:
        restore_locked(source, project, compose, config)


def owned_target(compose, project, token):
    return [c for c in compose.containers() if c['Config']['Labels'].get('com.docker.compose.project') == project
            and c['Config']['Labels'].get('org.openkeep.restore-run') == token]


def stop_owned_target(compose, project, token):
    containers = owned_target(compose, project, token)
    for database in [False, True]:
        ids = [c['Id'] for c in containers if (c['Config']['Labels'].get('com.docker.compose.service') == 'db') == database]
        if ids:
            run(['docker', 'stop', *ids], stdout=subprocess.DEVNULL)


def require_owned_volumes(services, project, token):
    for container in services.values():
        for mount in container['Mounts']:
            if mount['Type'] != 'volume':
                raise RuntimeError('Restore target has an unexpected non-volume mount')
            volume = json.loads(output(['docker', 'volume', 'inspect', mount['Name']]))[0]
            labels = volume.get('Labels') or {}
            if labels.get('com.docker.compose.project') != project or labels.get('org.openkeep.restore-run') != token:
                raise RuntimeError('Restore target volume is not owned by this invocation')


def wait_app(compose, project, token):
    timeout = int(os.environ.get('PINLEA_RESTORE_READY_TIMEOUT') or os.environ.get('OPENKEEP_RESTORE_READY_TIMEOUT', '120'))
    if timeout < 1 or timeout > 900:
        raise RuntimeError('PINLEA_RESTORE_READY_TIMEOUT must be between 1 and 900 seconds')
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        app = next((c for c in owned_target(compose, project, token) if c['Config']['Labels'].get('com.docker.compose.service') == 'app' and not c['Config']['Labels'].get('com.docker.compose.oneoff', '').lower() == 'true'), None)
        if not app or not app['State']['Running'] or app['State'].get('Restarting'):
            raise RuntimeError('Restored app exited before readiness')
        command = ['docker', 'exec', app['Id'], 'node', '-e', "fetch('http://127.0.0.1:3000/ready',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        if result.returncode == 0:
            return
        time.sleep(1)
    raise RuntimeError('Restored app did not become ready before the deadline')


def verified_legacy_media(source, destination, references):
    names = {r['storageId'] + '.bin' for r in references}
    with tarfile.open(source, 'r:gz') as original, tarfile.open(destination, 'w:gz') as recovered:
        for member in original:
            name = str(PurePosixPath(member.name))
            if name not in names:
                continue
            info = tarfile.TarInfo(name)
            info.size = member.size
            info.uid = info.gid = 1000
            info.mode = 0o600
            recovered.addfile(info, original.extractfile(member))


def regenerate_legacy_previews(compose, references):
    script = """import {createRequire} from 'node:module'; import {open} from 'node:fs/promises'; import {join} from 'node:path';
const sharp=createRequire('/app/apps/server/package.json')('sharp');
let input=''; for await(const chunk of process.stdin) input+=chunk;
const root=process.env.PINLEA_MEDIA_ROOT||process.env.OPENKEEP_MEDIA_ROOT||'/app/media';
for(const item of JSON.parse(input)) if(item.kind!=='audio') {
  const target=join(root,item.storageId+'.thumb.webp');
  await sharp(join(root,item.storageId+'.bin'),{limitInputPixels:40000000}).resize({width:640,height:480,fit:'inside',withoutEnlargement:true}).webp({quality:82}).toFile(target);
  const file=await open(target,'r+'); try {await file.sync()} finally {await file.close()}
}
const directory=await open(root,'r'); try {await directory.sync()} finally {await directory.close()}
"""
    run(compose.args + ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'app', '--input-type=module', '-e', script], input=json.dumps(references).encode(), stdout=subprocess.DEVNULL)


def restore_locked(source, project, compose, config):
    metadata = validate_backup(source, (os.environ.get('PINLEA_RECOVER_FORMAT1') or os.environ.get('OPENKEEP_RECOVER_FORMAT1')) == '1')
    if compose.containers() or output(['docker', 'network', 'ls', '-q', '--filter', f'label=com.docker.compose.project={project}']):
        raise RuntimeError('Restore project already exists')
    for service in ['db', 'app']:
        for mount in config['services'][service].get('volumes', []):
            if mount['type'] != 'volume':
                raise RuntimeError('Clean restore requires unused named volumes')
            volume = config['volumes'][mount['source']]
            if volume.get('external'):
                raise RuntimeError('Clean restore cannot use external volumes')
            if subprocess.run(['docker', 'volume', 'inspect', volume['name']], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                raise RuntimeError('Restore volume already exists')
    token = str(uuid.uuid4())
    for service in ['db', 'app']:
        config['services'][service].setdefault('labels', {})['org.openkeep.restore-run'] = token
    for volume in config['volumes'].values():
        volume.setdefault('labels', {})['org.openkeep.restore-run'] = token
    with tempfile.TemporaryDirectory(prefix='openkeep-restore-') as temporary:
        # Resolved Compose configuration can include secrets. This private file
        # is removed on exit and is never included in a backup or diagnostic.
        snapshot = Path(temporary) / 'compose.json'
        snapshot.write_text(json.dumps(config))
        compose.args += ['-f', str(snapshot)]
        try:
            compose.call('create', 'db', 'app')
            services = service_map(compose)
            if len(owned_target(compose, project, token)) != 2:
                raise RuntimeError('Restore target containers are not owned by this invocation')
            require_owned_volumes(services, project, token)
            media = mount_at(services['app'], environment(services['app'], 'PINLEA_MEDIA_ROOT', environment(services['app'], 'OPENKEEP_MEDIA_ROOT', '/app/media')))
            compose.call('start', 'db')
            wait_db(compose, services)
            args, user, name = pg(compose, services)
            print('Database is ready. Restoring the PostgreSQL dump.', flush=True)
            with (source / 'openkeep.dump').open('rb') as dump:
                run(args + ['pg_restore', '-U', user, '-d', name, '--exit-on-error'], stdin=dump, stdout=subprocess.DEVNULL)
            print('Database restored. Verifying the inventory and restoring media.', flush=True)
            references = media_references(compose, services)
            require_complete_media_references(compose, services)
            legacy = metadata.get('legacyRecovery', False)
            validate_references({'mediaReferences': references, 'media': metadata['media'],
                                 'importReferences': [] if legacy else retained_imports(compose, services)},
                                require_previews=not legacy)
            if not legacy and db_inventory(compose, services) != metadata['database']:
                raise RuntimeError('Restored database differs from the backup inventory')
            archive = source / 'media.tar.gz'
            expected = metadata['media']
            if legacy:
                archive = Path(temporary) / 'verified-media.tar.gz'
                verified_legacy_media(source / 'media.tar.gz', archive, references)
                expected = tar_inventory(archive)
            with archive.open('rb') as files:
                run(media_command(services['app']['Image'], media, True) + ['-xzf', '-'], stdin=files, stdout=subprocess.DEVNULL)
            with tempfile.NamedTemporaryFile(suffix='.tar.gz') as check:
                run(media_command(services['app']['Image'], media) + ['-czf', '-', '.'], stdout=check)
                check.flush()
                if tar_inventory(Path(check.name)) != expected:
                    raise RuntimeError('Restored media differs from the verified file inventory')
            if legacy:
                regenerate_legacy_previews(compose, references)
            compose.call('run', '--rm', '--no-deps', 'app', 'node', 'apps/server/dist/rotate-sync-epoch-cli.js', '--all')
            if legacy:
                run(args + ['psql', '-U', user, '-d', name, '-v', 'ON_ERROR_STOP=1', '-c', "UPDATE imports SET source_state='deleted',archive_size=0,status=CASE WHEN status='succeeded' THEN status ELSE 'failed' END,error=CASE WHEN status='succeeded' THEN NULL ELSE 'LEGACY_SOURCE_UNVERIFIED' END,lease_token=NULL,lease_until=NULL"], stdout=subprocess.DEVNULL)
            compose.call('start', 'app')
            wait_app(compose, project, token)
            if legacy:
                print(f'Legacy recovery verified {len(references)} ready media files; unverified files and retained source ZIPs were omitted. Create a new format 2 backup after verification.')
            print(f'Restored database and media into {project}. App readiness passed; processing remains stopped.')
        except BaseException:
            stop_owned_target(compose, project, token)
            raise


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ['backup', 'restore']:
        raise RuntimeError('Usage: backup.sh /absolute/new/directory or restore.sh /absolute/backup/directory')
    target = Path(sys.argv[2])
    if not target.is_absolute():
        raise RuntimeError('Use an absolute backup directory')
    os.chdir(ROOT)
    (backup if sys.argv[1] == 'backup' else restore)(target)


if __name__ == '__main__':
    def interrupted(signum, frame):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, interrupted)
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        print(f'Backup/restore failed: {error}', file=sys.stderr)
        sys.exit(1)
