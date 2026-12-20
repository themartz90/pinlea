#!/usr/bin/env python3
"""Destructive synthetic acceptance check, only for a fresh isolated workspace."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import time
import urllib.request
import http.cookiejar
import uuid
import zlib

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('portable', ROOT / 'scripts/portable-backup.py')
portable = importlib.util.module_from_spec(spec)
spec.loader.exec_module(portable)
PREFIX = os.environ['OPENKEEP_R2_PROJECT_PREFIX']
assert ROOT.parent == Path('/tmp') and ROOT.name.startswith('openkeep-r2-'), 'Use a fresh /tmp/openkeep-r2-* workspace'
assert PREFIX.startswith('okr2') and len(PREFIX) > 8
PORT = int(os.environ.get('OPENKEEP_R2_BASE_PORT', '18361'))
projects = [PREFIX + value for value in ['a', 'b', 'c', 'd', 'e']]
RUN_ROOT = ROOT / 'runs' / PREFIX


def compose(project, *args):
    return portable.output(['docker', 'compose', '-p', project, *args])


def wait(port):
    for _ in range(120):
        try:
            if urllib.request.urlopen(f'http://127.0.0.1:{port}/ready', timeout=2).status == 200:
                return
        except Exception:
            pass
        time.sleep(1)
    raise RuntimeError('Synthetic app failed readiness')


def client(port):
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

    def request(path, body=None, method=None, extra=None):
        headers = {'Origin': f'http://localhost:{port}', 'idempotency-key': str(uuid.uuid4())}
        if extra:
            headers.update(extra)
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers['Content-Type'] = 'application/json'
        response = opener.open(urllib.request.Request(f'http://127.0.0.1:{port}{path}', body, headers, method=method), timeout=120)
        return json.load(response)
    return request


def png(rgb):
    def chunk(kind, data):
        return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind + data))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!IIBBBBB', 1, 1, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b'\x00' + bytes(rgb))) + chunk(b'IEND', b'')


def fixture(project, port, name, rgb):
    os.environ['OPENKEEP_PORT'] = str(port)
    os.environ['OPENKEEP_BASE_URL'] = f'http://localhost:{port}'
    compose(project, 'up', '-d', 'app')
    wait(port)
    api = client(port)
    password = uuid.uuid4().hex
    api('/api/v1/auth/setup', {'username': 'synthetic', 'displayName': name, 'password': password})
    api('/api/v1/auth/login', {'username': 'synthetic', 'password': password})
    label = api('/api/v1/labels', {'name': name})
    image = png(rgb)
    upload = api('/api/v1/uploads', {'filename': name + '.png', 'mediaType': 'image/png', 'kind': 'image', 'size': len(image)})
    api(f"/api/v1/uploads/{upload['uploadId']}/content", image, 'PUT', {'Content-Type': 'image/png'})
    api(f"/api/v1/uploads/{upload['uploadId']}/complete", None, 'POST')
    ids = []
    for i in range(3):
        note = api('/api/v1/notes', {'type': 'text', 'title': f'{name} note {i}', 'content': {'format': 'markdown', 'value': f'Synthetic {name} body {i}'}, 'color': 'mint', 'labelIds': [label['id']], 'attachmentIds': [upload['uploadId']]})
        ids.append(note['id'])
    compose(project, '--profile', 'processing', 'create', 'processing')
    return api, password, hashlib.sha256(image).hexdigest(), ids


def state(project):
    return portable.states(portable.service_map(portable.Compose(project)))


def do_backup(project, directory, fail=False):
    before = state(project)
    env = dict(os.environ, COMPOSE_PROJECT_NAME=project)
    if fail:
        # Fail pg_dump after writers have stopped. The wrapper intercepts only
        # this test process, forwarding all other Docker commands unchanged.
        wrapper = ROOT / 'fault-bin'
        wrapper.mkdir(exist_ok=True)
        real = shutil.which('docker')
        (wrapper / 'docker').write_text(f'#!/usr/bin/env python3\nimport os,sys\nif "pg_dump" in sys.argv: sys.exit(73)\nos.execv({real!r}, [{real!r}]+sys.argv[1:])\n')
        (wrapper / 'docker').chmod(0o700)
        env['PATH'] = str(wrapper) + ':' + env['PATH']
    result = subprocess.run(['bash', 'scripts/backup.sh', str(directory)], env=env, capture_output=True)
    assert result.returncode == (1 if fail else 0), result.stderr.decode()
    assert state(project) == before, 'Backup changed source service states'
    if fail:
        assert not directory.exists()
    return before


def check_failed_restore(directory, project, port):
    # A valid outer manifest with an invalid dump exercises failure after the
    # new target has been created, rather than only checksum preflight.
    (directory / 'openkeep.dump').write_bytes(b'synthetic-invalid-postgres-dump')
    (directory / 'SHA256SUMS').write_text(''.join(f'{portable.sha(directory / name)}  {name}\n' for name in ['openkeep.dump', 'media.tar.gz', 'metadata.json']))
    env = dict(os.environ, OPENKEEP_RESTORE_PROJECT=project, OPENKEEP_RESTORE_PORT=str(port))
    result = subprocess.run(['bash', 'scripts/restore.sh', str(directory)], env=env, capture_output=True)
    assert result.returncode == 1
    failed = state(project)
    assert set(failed) == {'app', 'db'} and all(not item['running'] for item in failed.values()), 'Failed restore left target services running'
    return failed


def main():
    os.chdir(ROOT)
    RUN_ROOT.mkdir(parents=True)
    for project in projects:
        assert not portable.Compose(project).containers(), 'Acceptance projects must be unused'
    image = os.environ.get('OPENKEEP_R2_IMAGE', PREFIX + 'a-app')
    portable.run(['docker', 'tag', image, PREFIX + 'a-app'], stdout=subprocess.DEVNULL)
    for tag in [PREFIX + 'b-app', PREFIX + 'a-processing', PREFIX + 'b-processing', PREFIX + 'c-app', PREFIX + 'd-app', PREFIX + 'e-app']:
        portable.run(['docker', 'tag', image, tag], stdout=subprocess.DEVNULL)
    api_a, password_a, hash_a, ids = fixture(projects[0], PORT, 'Source-A', [30, 150, 80])
    api_b, _, hash_b, _ = fixture(projects[1], PORT + 1, 'Other-B', [180, 40, 90])
    assert hash_a != hash_b
    # Every backup command below selects A explicitly, even while B is present.
    compose(projects[0], '--profile', 'processing', 'start', 'processing')
    before_b = state(projects[1])
    first_states = do_backup(projects[0], RUN_ROOT / 'backup-original')
    assert state(projects[1]) == before_b
    metadata = portable.validate_backup(RUN_ROOT / 'backup-original')
    assert metadata['project'] == projects[0]
    assert hash_a in [item['sha256'] for item in metadata['media'].values()]
    assert hash_b not in [item['sha256'] for item in metadata['media'].values()]
    relocated = RUN_ROOT / 'moved' / 'different-name'
    relocated.parent.mkdir()
    (RUN_ROOT / 'backup-original').rename(relocated)
    wait(PORT)
    original_epoch = api_a('/api/v1/sync/bootstrap')['epoch']
    restored_epochs = []
    for index, project in enumerate(projects[2:4], 2):
        port = PORT + index
        env = dict(os.environ, OPENKEEP_RESTORE_PROJECT=project, OPENKEEP_RESTORE_PORT=str(port))
        result = subprocess.run(['bash', 'scripts/restore.sh', str(relocated)], env=env, capture_output=True)
        assert result.returncode == 0, result.stderr.decode()
        wait(port)
        api = client(port)
        api('/api/v1/auth/login', {'username': 'synthetic', 'password': password_a})
        snapshot = api('/api/v1/sync/bootstrap')
        restored_epochs.append(snapshot['epoch'])
        assert {note['id'] for note in snapshot['notes']} == set(ids)
        assert {note['title'] for note in snapshot['notes']} == {f'Source-A note {i}' for i in range(3)}
        for old in [original_epoch, *restored_epochs[:-1]]:
            try:
                api('/api/v1/notes', {'type': 'text', 'title': 'Rejected old client', 'content': {'format': 'markdown', 'value': 'Synthetic'}}, extra={'sync-epoch': str(old)})
                raise AssertionError('Old lineage mutation was accepted')
            except urllib.error.HTTPError as error:
                assert error.code == 409
                assert json.load(error)['code'] == 'STALE_EPOCH'
        assert state(project)['app']['running'] and state(project)['db']['running']
    assert len(set(restored_epochs + [original_epoch])) == 3
    # Source app stopped / worker stopped must stay stopped on success and error.
    compose(projects[0], '--profile', 'processing', 'stop', 'app', 'processing')
    stopped_states = do_backup(projects[0], RUN_ROOT / 'backup-stopped')
    do_backup(projects[0], RUN_ROOT / 'backup-failed-stopped', True)
    compose(projects[0], 'stop', 'db')
    all_stopped_states = do_backup(projects[0], RUN_ROOT / 'backup-all-stopped')
    compose(projects[0], 'start', 'db', 'app')
    do_backup(projects[0], RUN_ROOT / 'backup-failed-running', True)
    compose(projects[0], '--profile', 'processing', 'start', 'processing')
    wait(PORT)
    compose(projects[0], '--profile', 'processing', 'pause', 'app', 'processing', 'db')
    paused_states = do_backup(projects[0], RUN_ROOT / 'backup-paused')
    do_backup(projects[0], RUN_ROOT / 'backup-failed-paused', True)
    compose(projects[0], '--profile', 'processing', 'unpause', 'db', 'app', 'processing')
    # Checksum rejection must happen before creating the new project.
    damaged = RUN_ROOT / 'damaged-backup'
    shutil.copytree(relocated, damaged)
    with (damaged / 'openkeep.dump').open('ab') as stream:
        stream.write(b'corrupt')
    env = dict(os.environ, OPENKEEP_RESTORE_PROJECT=projects[4], OPENKEEP_RESTORE_PORT=str(PORT + 4))
    result = subprocess.run(['bash', 'scripts/restore.sh', str(damaged)], env=env, capture_output=True)
    assert result.returncode == 1 and not portable.Compose(projects[4]).containers()
    failed_restore_states = check_failed_restore(damaged, projects[4], PORT + 4)
    assert state(projects[1]) == before_b
    record = {'projects': projects, 'ports': list(range(PORT, PORT + 4)), 'sourceMount': metadata['mounts']['media'], 'databaseInventory': metadata['database'], 'mediaInventory': metadata['media'], 'sourceStates': first_states, 'stoppedStates': stopped_states, 'allStoppedStates': all_stopped_states, 'pausedStates': paused_states, 'originalEpoch': original_epoch, 'restoredEpochs': restored_epochs, 'checks': ['two isolated fixtures', 'selected actual mount', 'moved backup', 'database and all file hashes checked before app start', 'two identical-byte restores', 'old numeric and prior UUID epochs rejected', 'running, stopped and paused source service states preserved on success and pg_dump failure', 'checksum rejection before mutation']}
    record['failedRestoreStates'] = failed_restore_states
    record['checks'].append('invalid dump after target creation leaves new services stopped')
    (RUN_ROOT / 'acceptance.json').write_text(json.dumps(record, indent=2) + '\n')
    print('Backup/restore acceptance passed; evidence saved in acceptance.json')


if __name__ == '__main__':
    main()
