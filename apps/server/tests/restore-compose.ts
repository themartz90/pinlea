import assert from 'node:assert/strict'

const base = process.env.OPENKEEP_TEST_BASE_URL ?? 'http://plex-mint:18081'
const origin = process.env.OPENKEEP_TEST_ORIGIN ?? base
let cookie = ''
async function request<T>(path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { origin, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...init.headers }
  })
  const body = await response.json().catch(() => null) as T
  return { response, body }
}
const login = await request('/api/v1/auth/login', { method: 'POST', body: JSON.stringify({ username: 'cp08test', password: process.env.OPENKEEP_TEST_PASSWORD ?? 'cp08-synthetic-password' }) })
assert.ok(login.response.ok, JSON.stringify(login.body))
cookie = login.response.headers.get('set-cookie')!.split(';')[0]!
const notes = await request<{ notes: Array<{ id: string; revision: number; attachmentIds: string[]; title: string }> }>('/api/v1/notes?limit=100')
assert.ok(notes.response.ok, JSON.stringify(notes.body))
assert.ok(notes.body.notes.length > 0)
const note = notes.body.notes.find((item) => item.attachmentIds.length > 0) ?? notes.body.notes[0]!
assert.ok(note.attachmentIds.length > 0, 'The restored fixture must include a media note')
if (note.attachmentIds.length) {
  const media = await fetch(`${base}/api/v1/attachments/${note.attachmentIds[0]}`, { headers: { cookie } })
  assert.ok(media.ok)
  assert.ok((await media.arrayBuffer()).byteLength > 0)
}
const before = await request<typeof note>(`/api/v1/notes/${note.id}`)
assert.ok(before.response.ok)
const stale = await request('/api/v1/notes/' + note.id, {
  method: 'PATCH', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${note.revision}"`, 'sync-epoch': '1' },
  body: JSON.stringify({ title: `${note.title} must not overwrite restore` })
})
assert.equal(stale.response.status, 409, JSON.stringify(stale.body))
const after = await request<typeof note>(`/api/v1/notes/${note.id}`)
assert.equal(after.body.title, before.body.title)
console.log(JSON.stringify({ notes: notes.body.notes.length, mediaChecked: note.attachmentIds.length > 0, staleEpochStatus: stale.response.status }))
