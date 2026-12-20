import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'

const base = process.env.OPENKEEP_TEST_BASE_URL ?? 'http://plex-mint:18080'
const password = process.env.OPENKEEP_TEST_PASSWORD ?? 'cp08-synthetic-password'
const origin = base
let cookie = ''

async function request<T = unknown>(path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { origin, ...(init.body && !(init.body instanceof Buffer) ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...init.headers }
  })
  const body = await response.json().catch(() => null) as T
  assert.ok(response.ok, `${init.method ?? 'GET'} ${path}: ${response.status} ${JSON.stringify(body)}`)
  return { response, body }
}

await request('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ username: 'cp08test', password }) }).then(({ response }) => {
  cookie = response.headers.get('set-cookie')!.split(';')[0]!
})
const image = await sharp({ create: { width: 1400, height: 320, channels: 3, background: 'white' } })
  .composite([{ input: Buffer.from('<svg width="1400" height="320"><text x="60" y="190" font-family="Arial" font-size="76" fill="black">OPENKEEP LINUX WORKER</text></svg>') }]).png().toBuffer()
const audio = await readFile('../server/tests/fixtures/synthetic-tone.webm')

async function upload(name: string, mediaType: string, kind: 'image' | 'audio', content: Buffer) {
  const staged = await request<{ uploadId: string }>('/api/v1/uploads', {
    method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ filename: name, mediaType, kind, size: content.length })
  })
  const id = staged.body.uploadId as string
  await request(`/api/v1/uploads/${id}/content`, { method: 'PUT', headers: { 'content-type': mediaType }, body: content })
  await request(`/api/v1/uploads/${id}/complete`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } })
  const downloaded = await fetch(`${base}/api/v1/attachments/${id}`, { headers: { cookie } })
  assert.ok(downloaded.ok)
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).equals(content), true)
  return id
}

const imageId = await upload('linux-worker.png', 'image/png', 'image', image)
const audioId = await upload('synthetic-tone.webm', 'audio/webm', 'audio', audio)
await request(`/api/v1/attachments/${imageId}/jobs`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ kind: 'ocr', language: 'eng' }) })
await request(`/api/v1/attachments/${audioId}/jobs`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ kind: 'transcription', language: 'eng' }) })
const jobStarted = Date.now()
const started = Date.now()
await request('/api/v1/notes', {
  method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
  body: JSON.stringify({ type: 'text', title: 'CP08 Linux', content: { format: 'markdown', value: 'Authored content' }, attachmentIds: [imageId, audioId], audioAttachmentId: audioId })
})
const noteSaveMs = Date.now() - started
let jobs: Array<{ status: string; kind: string; error: string | null }> = []
while (Date.now() - jobStarted < 300_000) {
  jobs = (await request<{ jobs: typeof jobs }>('/api/v1/jobs')).body.jobs
  if (jobs.every((job) => ['succeeded', 'failed', 'cancelled'].includes(job.status))) break
  await new Promise((resolve) => setTimeout(resolve, 1000))
}
assert.equal(jobs.length, 2)
assert.ok(jobs.every((job) => job.status === 'succeeded'), JSON.stringify(jobs))
const search = await request<{ notes: unknown[] }>('/api/v1/search?q=LINUX')
assert.equal(search.body.notes.length, 1)
console.log(JSON.stringify({ noteSaveMs, processingMs: Date.now() - jobStarted, jobs: jobs.map((job) => ({ kind: job.kind, status: job.status })) }, null, 2))
