import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

assert.match(process.env.OPENKEEP_R4_FIXTURE ?? '', /^okr4[a-z0-9]+$/)
const mode = process.argv[2]
if (mode === 'tree') {
  const { runOwnedJob } = await import('/checks/src/owned-job.ts')
  const { runEngineProcess } = await import('/checks/src/engine-process.ts')
  const root = await mkdtemp(join(tmpdir(), 'openkeep-r4-tree-')); const marker = join(root, 'pids.json')
  try {
    let published = false
    const result = await runOwnedJob({ heartbeat: async () => !existsSync(marker), heartbeatMs: 25,
      complete: async () => { published = true; return true }, fail: async () => { published = true; return true },
      run: (signal, progress) => runEngineProcess({ kind: 'ocr', path: marker, language: 'eng', modelRoot: '' }, signal, progress, new URL('file:///checks/engine-fixture.mjs')) })
    assert.equal(result, false); assert.equal(published, false)
    const pids = Object.values(JSON.parse(await readFile(marker, 'utf8')))
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && pids.some((pid) => { try { process.kill(pid, 0); return true } catch { return false } })) await new Promise((done) => setTimeout(done, 20))
    for (const pid of pids) assert.throws(() => process.kill(pid, 0))
    console.log(JSON.stringify({ phase: 'tree', engineAndChildStopped: true, published }))
  } finally { await rm(root, { recursive: true, force: true }) }
  process.exit(0)
}

const base = process.env.OPENKEEP_R4_BASE_URL ?? 'http://app:3000'
assert.ok(['http://app:3000', 'http://127.0.0.1:19094'].includes(base))
const origin = 'http://127.0.0.1:19094'
let cookie = ''
async function api(path, method = 'GET', input, headers = {}) {
  const binary = input instanceof Buffer
  const response = await fetch(base + '/api/v1' + path, { method, headers: { origin, ...(cookie ? { cookie } : {}),
    ...(input === undefined ? {} : { 'content-type': binary ? 'image/png' : 'application/json' }), ...headers },
    ...(input === undefined ? {} : { body: binary ? input : JSON.stringify(input) }) })
  assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`)
  return { response, body: await response.json() }
}
const credentials = { username: 'r4-fixture', password: 'synthetic-r4-fixture-password' }
if (mode === 'seed') {
  assert.equal((await api('/auth/setup')).body.required, true)
  const setup = await api('/auth/setup', 'POST', { ...credentials, displayName: 'R4 isolated fixture' })
  cookie = setup.response.headers.get('set-cookie').split(';')[0]
} else {
  const login = await api('/auth/login', 'POST', credentials)
  cookie = login.response.headers.get('set-cookie').split(';')[0]
}
const mutate = (path, input, method = 'POST') => api(path, method, input, { 'idempotency-key': randomUUID() })
const image = await readFile('/checks/ocr.png'); const digest = createHash('sha256').update(image).digest('hex')
if (mode === 'seed') {
  const one = (await mutate('/notes', { type: 'text', title: 'R4 one shot' })).body
  const repeat = (await mutate('/notes', { type: 'text', title: 'R4 repeat' })).body
  for (const [noteId, recurrence] of [[one.id, undefined], [repeat.id, { frequency: 'daily', interval: 1 }]]) {
    await mutate('/reminders', { noteId, localDateTime: '1950-01-01T09:00', timeZone: 'UTC', ...(recurrence ? { recurrence } : {}) })
  }
  const staged = (await mutate('/uploads', { filename: 'r4-ocr.png', kind: 'image', mediaType: 'image/png', size: image.length })).body
  await api(`/uploads/${staged.uploadId}/content`, 'PUT', image)
  await mutate(`/uploads/${staged.uploadId}/complete`)
  await mutate('/notes', { type: 'text', title: 'R4 processing', content: { format: 'markdown', value: 'Authored fixture content' }, attachmentIds: [staged.uploadId] })
  await mutate(`/attachments/${staged.uploadId}/jobs`, { kind: 'ocr', language: 'eng' })
  assert.equal((await api('/jobs')).body.jobs[0].status, 'queued')
  await mutate('/notes', { type: 'text', title: 'R4 worker-free capture' })
  console.log(JSON.stringify({ phase: 'seed', workerFreeCapture: true, queuedWithoutWorker: true, imageSha256: digest }))
} else {
  const deadline = Date.now() + 60_000
  let jobs
  do {
    jobs = (await api('/jobs')).body.jobs
    if (jobs[0]?.status === 'succeeded') break
    assert.notEqual(jobs[0]?.status, 'failed', 'The fixture engine failed')
    await new Promise((done) => setTimeout(done, 500))
  } while (Date.now() < deadline)
  assert.equal(jobs[0]?.status, 'succeeded')
  assert.match(jobs[0].resultText, /OPENKEEP.*R4.*ENGINE/i)
  const note = (await api('/search?q=ENGINE')).body.notes[0]
  assert.equal(note.title, 'R4 processing'); assert.equal(note.plainText, 'Authored fixture content')
  const downloaded = await fetch(`${base}/api/v1/attachments/${jobs[0].attachmentId}`, { headers: { cookie } })
  assert.ok(downloaded.ok); assert.equal(createHash('sha256').update(Buffer.from(await downloaded.arrayBuffer())).digest('hex'), digest)
  let reminders
  do {
    reminders = (await api('/reminders?all=true')).body.reminders
    if (reminders.length === 2 && reminders.every((row) => row.revision >= 2)) break
    await new Promise((done) => setTimeout(done, 500))
  } while (Date.now() < deadline)
  assert.ok(reminders.every((row) => row.revision >= 2))
  assert.deepEqual(reminders.map((row) => row.status).sort(), ['completed', 'scheduled'])
  assert.equal((await api('/search?reminder=true')).body.notes.length, 1)
  console.log(JSON.stringify({ phase: 'verify', engine: 'ocr-eng', succeeded: true, imageSha256: digest, remindersConverged: true }))
}
