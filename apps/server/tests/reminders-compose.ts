import assert from 'node:assert/strict'

const base = process.env.OPENKEEP_TEST_BASE_URL ?? 'http://plex-mint:18080'
let cookie = ''
async function request<T>(path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { origin: base, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...init.headers }
  })
  const body = await response.json().catch(() => null) as T
  assert.ok(response.ok, `${init.method ?? 'GET'} ${path}: ${response.status} ${JSON.stringify(body)}`)
  return { response, body }
}
const login = await request('/api/v1/auth/login', {
  method: 'POST', body: JSON.stringify({ username: 'cp08test', password: process.env.OPENKEEP_TEST_PASSWORD ?? 'cp08-synthetic-password' })
})
cookie = login.response.headers.get('set-cookie')!.split(';')[0]!
const note = await request<{ id: string }>('/api/v1/notes', {
  method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
  body: JSON.stringify({ type: 'text', title: 'CP09 Compose reminder', content: { format: 'markdown', value: 'Synthetic restart check' } })
})
await request('/api/v1/reminders', {
  method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
  body: JSON.stringify({ noteId: note.body.id, localDateTime: '2020-01-01T09:00', timeZone: 'Europe/Prague' })
})
let notifications: unknown[] = []
const started = Date.now()
while (Date.now() - started < 45_000) {
  notifications = (await request<{ notifications: unknown[] }>('/api/v1/notifications')).body.notifications
  if (notifications.length) break
  await new Promise((resolve) => setTimeout(resolve, 1000))
}
assert.ok(notifications.length > 0, 'No reminder notification arrived within 45 seconds')
console.log(JSON.stringify({ deliveredMs: Date.now() - started, notifications: notifications.length }))
