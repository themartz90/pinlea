import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

// This probe only operates on its disposable R5 project and loopback port.
const project = process.env.COMPOSE_PROJECT_NAME ?? ''
assert.match(project, /^okr5[a-z0-9]+$/)
assert.match(process.cwd(), /^\/tmp\/openkeep-r5-[a-z0-9-]+$/)
const run = promisify(execFile)
const origin = 'http://127.0.0.1:19095'
const credentials = { username: 'r5-fixture', password: 'synthetic-r5-fixture-password' }
const mode = process.argv[2]
let cookie = ''
async function request(path, method = 'GET', input, extra = {}, expected = 200) {
  const binary = input instanceof Buffer
  const response = await fetch(origin + path, { method, headers: { origin, ...(cookie ? { cookie } : {}),
    ...(input === undefined ? {} : { 'content-type': binary ? 'image/png' : 'application/json' }), ...extra },
    ...(input === undefined ? {} : { body: binary ? input : JSON.stringify(input) }) })
  assert.equal(response.status, expected, `${method} ${path}: HTTP ${response.status}`)
  return response
}
const api = (path, method, input, headers, status) => request('/api/v1' + path, method, input, headers, status)
const json = async (response) => (await response).json()
const mutate = (path, input, headers = {}, status = 200) => json(api(path, 'POST', input, { 'idempotency-key': randomUUID(), ...headers }, status))
async function query(sql) {
  const child = spawn('docker', ['compose', 'exec', '-T', 'db', 'psql', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-U', 'openkeep', '-d', 'openkeep'], { stdio: ['pipe', 'pipe', 'ignore'] })
  let output = ''; child.stdout.on('data', (bytes) => { output += bytes })
  const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  child.stdin.end(sql)
  assert.equal(await exit, 0, 'Disposable SQL failed')
  return output.trim()
}
async function until(check) {
  const deadline = Date.now() + 10_000
  while (!(await check())) { assert.ok(Date.now() < deadline, 'Fixture condition timed out'); await new Promise((resolve) => setTimeout(resolve, 50)) }
}
if (mode === 'seed') {
  const setup = await api('/auth/setup', 'POST', { ...credentials, displayName: 'R5 isolated fixture' }, {}, 201)
  cookie = setup.headers.get('set-cookie').split(';')[0]
  const context = await json(api('/sync/context'))
  const token = await mutate('/tokens', { name: 'R5 capture', password: credentials.password, scopes: ['notes:write', 'media:write'], expiresAt: null }, {}, 201)
  const session = cookie; cookie = ''
  const writer = { authorization: `Bearer ${token.secret}`, 'openkeep-account-id': context.accountId }
  const writerContext = await json(api('/sync/context', 'GET', undefined, writer))
  assert.deepEqual(Object.keys(writerContext).sort(), ['accountId', 'epoch', 'lineageStartedAt', 'serverTime'])
  await api('/sync/bootstrap', 'GET', undefined, writer, 403)
  await request('/api/docs/json', 'GET', undefined, {}, 401)
  await request('/api/docs/json', 'GET', undefined, writer)
  cookie = session
  const image = await readFile('apps/web/public/icons/icon-192.png')
  const sha256 = createHash('sha256').update(image).digest('hex')
  const upload = await mutate('/uploads', { filename: 'r5-synthetic.png', kind: 'image', mediaType: 'image/png', size: image.length }, {}, 201)
  const lineage = { 'sync-epoch': String(context.epoch), 'operation-origin-epoch': String(context.epoch), 'operation-queued-at': context.serverTime }
  await api(`/uploads/${upload.uploadId}/content`, 'PUT', image, lineage)
  const stale = await json(api(`/uploads/${upload.uploadId}/content`, 'PUT', Buffer.alloc(image.length, 106), { ...lineage, 'operation-origin-epoch': randomUUID() }, 409))
  assert.equal(stale.code, 'STALE_EPOCH')
  await mutate(`/uploads/${upload.uploadId}/complete`)
  const key = randomUUID()
  const input = { id: key, type: 'text', title: 'R5 persistent capture', content: { format: 'markdown', value: 'Synthetic Linux lifecycle fixture' }, attachmentIds: [upload.uploadId] }
  const headers = { 'idempotency-key': key, 'sync-epoch': String(context.epoch), 'operation-origin-epoch': String(context.epoch), 'operation-queued-at': context.serverTime }
  const captured = await json(api('/notes', 'POST', input, headers, 201))
  const retry = await json(api('/notes', 'POST', input, headers, 201))
  assert.equal(retry.id, captured.id)
  await mutate(`/attachments/${upload.uploadId}/jobs`, { kind: 'ocr', language: 'eng' }, {}, 201)
  assert.equal((await json(api('/jobs'))).jobs[0].status, 'queued')
  assert.equal((await json(api('/notes'))).notes.length, 1)
  await writeFile('fixture-state.json', JSON.stringify({ id: captured.id, uploadId: upload.uploadId, sha256, epoch: context.epoch }))
  console.log(JSON.stringify({ phase: 'seed', stableRetry: true, writeOnlyContext: true, scopeDenied: true, referenceAuthenticated: true, queuedWithoutWorker: true, uploadLineage: true, staleUploadRejected: true, mediaSha256: sha256 }))
} else if (mode === 'import-shutdown') {
  const login = await api('/auth/login', 'POST', credentials)
  cookie = login.headers.get('set-cookie').split(';')[0]
  const archive = Buffer.from(await (await api('/export')).arrayBuffer())
  const preview = await json(api('/imports/preview?kind=openkeep', 'POST', archive, { 'content-type': 'application/zip' }))
  assert.equal(preview.canApply, true)
  await query("CREATE FUNCTION r5_hold_import() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'running' AND OLD.status <> 'running' THEN PERFORM pg_advisory_xact_lock(9350123); END IF; RETURN NEW; END $$; CREATE TRIGGER r5_hold_import BEFORE UPDATE ON imports FOR EACH ROW EXECUTE FUNCTION r5_hold_import();")
  const holder = spawn('docker', ['compose', 'exec', '-T', '-e', 'PGAPPNAME=r5-import-hold', 'db', 'psql', '-q', '-t', '-A', '-U', 'openkeep', '-d', 'openkeep'], { stdio: ['pipe', 'ignore', 'ignore'] })
  const heldExit = new Promise((resolve, reject) => { holder.once('error', reject); holder.once('exit', resolve) })
  holder.stdin.end('SELECT pg_advisory_lock(9350123); SELECT pg_sleep(60);')
  try {
    await until(async () => Number(await query("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 9350123 AND granted")) === 1)
    const accepted = await json(api('/imports?kind=openkeep&acceptWarnings=true', 'POST', archive, { 'content-type': 'application/zip', 'sync-epoch': String(preview.epoch), 'idempotency-key': randomUUID() }, 201))
    await until(async () => Number(await query("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = 9350123 AND NOT granted")) === 1)
    const { stdout } = await run('docker', ['compose', 'ps', '-aq', 'app'])
    const since = new Date().toISOString()
    const stopping = run('docker', ['compose', 'stop', '-t', '20', 'app'], { timeout: 30_000 })
    await until(async () => (await run('docker', ['compose', 'logs', '--since', since, '--no-color', 'app'])).stdout.includes('Draining application work'))
    assert.equal(JSON.parse((await run('docker', ['inspect', stdout.trim()])).stdout)[0].State.Running, true)
    await query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'r5-import-hold'")
    await heldExit; await stopping
    const state = JSON.parse((await run('docker', ['inspect', stdout.trim()])).stdout)[0].State
    assert.equal(state.ExitCode, 0); assert.equal(state.OOMKilled, false)
    await run('docker', ['compose', 'up', '-d', '--wait', 'app'], { timeout: 120_000 })
    const imported = await json(api(`/imports/${accepted.id}`))
    assert.equal(imported.status, 'succeeded')
    assert.equal((await json(api('/notes'))).notes.length, 2)
    console.log(JSON.stringify({ phase: mode, acceptedStatus: 201, heldDuringShutdown: true, exitCode: state.ExitCode, importedStatus: imported.status, restartedNotes: 2 }))
  } finally {
    await query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'r5-import-hold'")
    await heldExit
    await query('DROP TRIGGER IF EXISTS r5_hold_import ON imports; DROP FUNCTION IF EXISTS r5_hold_import();')
  }
} else {
  assert.equal(mode, 'restart')
  const login = await api('/auth/login', 'POST', credentials)
  cookie = login.headers.get('set-cookie').split(';')[0]
  const state = JSON.parse(await readFile('fixture-state.json', 'utf8'))
  const bootstrap = await json(api('/sync/bootstrap'))
  const response = await api(`/sync/events?epoch=${encodeURIComponent(bootstrap.epoch)}&after=${bootstrap.cursor}`)
  const reader = response.body.getReader()
  assert.equal((await reader.read()).done, false)
  const streamEnded = (async () => { while (!(await reader.read()).done) { /* drain until graceful close */ } })()
  await run('docker', ['compose', 'stop', '-t', '20', 'app'], { timeout: 30_000 })
  await Promise.race([streamEnded, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('SSE did not finish')), 5000); timer.unref() })])
  const { stdout } = await run('docker', ['compose', 'ps', '-aq', 'app'])
  const inspection = JSON.parse((await run('docker', ['inspect', stdout.trim()])).stdout)[0]
  assert.equal(inspection.Config.Labels['com.docker.compose.project'], project)
  assert.equal(inspection.State.ExitCode, 0); assert.equal(inspection.State.OOMKilled, false)
  await run('docker', ['compose', 'up', '-d', '--wait', 'app'], { timeout: 120_000 })
  const note = await json(api(`/notes/${state.id}`))
  assert.equal(note.title, 'R5 persistent capture')
  assert.equal((await json(api('/notes'))).notes.length, 1)
  const bytes = await api(`/attachments/${state.uploadId}`)
  assert.equal(createHash('sha256').update(Buffer.from(await bytes.arrayBuffer())).digest('hex'), state.sha256)
  const worker = await (await request('/sw.js')).text()
  const shell = JSON.parse(worker.split('\n')[0].replace('const shell = ', ''))
  for (const file of shell.files) {
    const asset = await request(file.url)
    assert.equal(createHash('sha256').update(Buffer.from(await asset.arrayBuffer())).digest('hex'), file.sha256)
  }
  console.log(JSON.stringify({ phase: 'restart', sseClosed: true, exitCode: inspection.State.ExitCode, oomKilled: false, persistedNoteAndMedia: true, mediaSha256: state.sha256, shellId: shell.id, verifiedShellFiles: shell.files.length }))
}
