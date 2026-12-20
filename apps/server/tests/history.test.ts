import { sql } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { purgeExpiredNoteRevisions } from '../src/history'

const origin = 'http://127.0.0.1:5173'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0
const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-history-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-history-media', staticRoot: null
}
function key() { sequence += 1; return `history-operation-${sequence}` }
beforeAll(async () => { database = await createTestDatabase() })
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  app = await buildApp({ db: database.db, config })
  await app.ready()
  await createAccount(database.db, { username: 'martin', displayName: 'Martin', password: 'synthetic-history-password' })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password: 'synthetic-history-password' } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})
afterEach(async () => { await app.close() })
afterAll(async () => { await database.stop() })

describe('note history', () => {
  it('restores text and checklist snapshots as new revisions and isolates ownership', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Original', content: { format: 'markdown', value: 'Original text' } }
    })
    const id = created.json().id
    await app.inject({ method: 'PATCH', url: `/api/v1/notes/${id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { title: 'Edited', content: { format: 'markdown', value: 'Edited text' } } })
    await app.inject({ method: 'POST', url: `/api/v1/notes/${id}/convert-to-checklist`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' }, payload: { source: '- [ ] First task' } })
    const history = await app.inject({ url: `/api/v1/notes/${id}/history`, headers: { cookie } })
    expect(history.json().revisions.map((item: { revision: number }) => item.revision)).toEqual([2, 1])
    const restored = await app.inject({ method: 'POST', url: `/api/v1/notes/${id}/history/1/restore`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"3"' } })
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json()).toMatchObject({ revision: 4, type: 'text', title: 'Original' })
    expect((await app.inject({ url: `/api/v1/notes/${id}/history`, headers: { cookie } })).json().revisions[0].revision).toBe(3)
    const checklist = await app.inject({ method: 'POST', url: `/api/v1/notes/${id}/history/3/restore`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"4"' } })
    expect(checklist.json()).toMatchObject({ revision: 5, type: 'checklist' })
    await createAccount(database.db, { username: 'other', displayName: 'Other', password: 'synthetic-history-password' })
    const other = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password: 'synthetic-history-password' } })
    const header = other.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    expect((await app.inject({ url: `/api/v1/notes/${id}/history`, headers: { cookie: otherCookie } })).statusCode).toBe(404)
  })

  it('expires only old history snapshots', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Retention', content: { format: 'markdown', value: 'Current' } }
    })
    await app.inject({ method: 'PATCH', url: `/api/v1/notes/${created.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { title: 'Changed' } })
    await database.db.updateTable('note_revisions').set({ created_at: new Date(Date.now() - 31 * 86_400_000) }).execute()
    expect(await purgeExpiredNoteRevisions(database.db, 30)).toBe(1)
    expect((await app.inject({ url: `/api/v1/notes/${created.json().id}`, headers: { cookie } })).json().title).toBe('Changed')
    expect((await app.inject({ url: `/api/v1/notes/${created.json().id}/history`, headers: { cookie } })).json().revisions).toEqual([])
  })
})
