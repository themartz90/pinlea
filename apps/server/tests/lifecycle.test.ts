import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { purgeExpiredNotes } from '../src/notes'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-lifecycle-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0

const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-lifecycle-token', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null
}
beforeAll(async () => { database = await createTestDatabase() })
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  app = await buildApp({ db: database.db, config })
  await app.ready()
  await createAccount(database.db, { username: 'martin', displayName: 'Martin', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})
afterEach(async () => { await app.close() })
afterAll(async () => { await database.stop() })

function key() { sequence += 1; return `lifecycle-${sequence}` }
async function create(title: string) {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { type: 'text', title, content: { format: 'markdown', value: title } }
  })
  expect(response.statusCode).toBe(201)
  return response.json()
}
async function action(id: string, action: 'trash' | 'restore' | 'purge', revision: number) {
  return app.inject({
    method: 'POST', url: `/api/v1/notes/${id}/${action}`,
    headers: { origin, cookie, 'idempotency-key': key(), 'if-match': `"${revision}"` }
  })
}

describe('ordering and trash lifecycle', () => {
  it('reorders within a section and rejects a concurrent stale reorder', async () => {
    const first = await create('First')
    const second = await create('Second')
    const moved = await app.inject({
      method: 'POST', url: `/api/v1/notes/${first.id}/reorder`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { targetId: second.id, direction: 'after' }
    })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().rank).toBe(1)
    const stale = await app.inject({
      method: 'POST', url: `/api/v1/notes/${first.id}/reorder`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { targetId: second.id, direction: 'before' }
    })
    expect(stale.statusCode).toBe(412)
  })

  it('keeps repeated moves deterministic instead of creating rank ties', async () => {
    const first = await create('First')
    const second = await create('Second')
    const third = await create('Third')
    for (const [id, targetId] of [[third.id, first.id], [second.id, first.id]] as const) {
      const current = await app.inject({ url: `/api/v1/notes/${id}`, headers: { cookie } })
      const response = await app.inject({
        method: 'POST', url: `/api/v1/notes/${id}/reorder`,
        headers: { origin, cookie, 'idempotency-key': key(), 'if-match': `"${current.json().revision}"` },
        payload: { targetId, direction: 'before' }
      })
      expect(response.statusCode).toBe(200)
    }
    const ordered = await database.db.selectFrom('notes').select('title').orderBy('rank').orderBy('created_at').orderBy('id').execute()
    expect(ordered.map((note) => note.title)).toEqual(['Third', 'Second', 'First'])
  })

  it('restores, purges, and expires only old trashed notes', async () => {
    const note = await create('Lifecycle')
    expect((await action(note.id, 'trash', 1)).statusCode).toBe(200)
    const restored = await action(note.id, 'restore', 2)
    expect(restored.json()).toMatchObject({ trashed: false, revision: 3 })
    expect((await action(note.id, 'trash', 3)).statusCode).toBe(200)
    await database.db.updateTable('notes').set({ trashed_at: new Date(Date.now() - 8 * 86400000) }).where('id', '=', note.id).execute()
    const recent = await create('Recent trash')
    expect((await action(recent.id, 'trash', 1)).statusCode).toBe(200)
    expect(await purgeExpiredNotes(database.db, 7)).toBe(1)
    expect(await database.db.selectFrom('notes').selectAll().where('id', '=', note.id).execute()).toHaveLength(0)
    expect(await database.db.selectFrom('notes').selectAll().where('id', '=', recent.id).execute()).toHaveLength(1)
    expect(await database.db.selectFrom('retired_ids').selectAll().where('id', '=', note.id).execute()).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/capabilities' })).json().trashRetentionDays).toBe(7)
  })
})

describe('batch actions', () => {
  it('returns explicit partial conflicts and retries successful items idempotently', async () => {
    const first = await create('Archive one')
    const second = await create('Trash two')
    const third = await create('Conflict three')
    await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${third.id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { title: 'Newer revision' }
    })
    const actions = [
      { id: first.id, action: 'archive', expectedRevision: 1, operationId: 'batch-first' },
      { id: second.id, action: 'trash', expectedRevision: 1, operationId: 'batch-second' },
      { id: third.id, action: 'archive', expectedRevision: 1, operationId: 'batch-third' }
    ]
    const response = await app.inject({ method: 'POST', url: '/api/v1/notes/batch', headers: { origin, cookie }, payload: { actions } })
    expect(response.statusCode).toBe(200)
    expect(response.json().results.map((result: { ok: boolean }) => result.ok)).toEqual([true, true, false])
    expect(response.json().results[2].code).toBe('STALE_REVISION')
    const retry = await app.inject({ method: 'POST', url: '/api/v1/notes/batch', headers: { origin, cookie }, payload: { actions } })
    expect(retry.json()).toEqual(response.json())
    expect(await database.db.selectFrom('events').selectAll().execute()).toHaveLength(6)
  })

  it('keeps foreign IDs as per-item 404 without affecting the owner note', async () => {
    const note = await create('Private')
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const response = await app.inject({
      method: 'POST', url: '/api/v1/notes/batch', headers: { origin, cookie: otherCookie },
      payload: { actions: [{ id: note.id, action: 'trash', expectedRevision: 1, operationId: 'foreign-batch' }] }
    })
    expect(response.json().results[0]).toMatchObject({ ok: false, code: 'NOTE_NOT_FOUND' })
    expect((await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })).json().trashed).toBe(false)
  })
})
