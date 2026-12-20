import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { searchTerms } from '@openkeep/contracts'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import { searchNotes } from '../src/notes'
import type { ServerConfig } from '../src/config'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-label-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0

const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-label-token-secret', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null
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

function key() { sequence += 1; return `label-operation-${sequence}` }
async function createLabel(name = 'Práce') {
  return app.inject({ method: 'POST', url: '/api/v1/labels', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name } })
}
async function createNote(title: string, options: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { type: 'text', title, content: { format: 'markdown', value: title }, ...options }
  })
  expect(response.statusCode, response.body).toBe(201)
  return response.json()
}

describe('labels', () => {
  it('uses the same Unicode word terms as the local index', async () => {
    for (const text of ['PŘÍLIŠ žluťoučký ČAJ', 'Project-link https://example.com/a_b?q=42', 'ΟΣ ΣΊΣΥΦΟΣ', 'İstanbul I i ı', 'Straße STRAẞE', '１２３ ١٢٣ ½', 'Cafe\u0301 čaj', '中文 こんにちは 한국어', '📚 _tag item42']) {
      const terms = (await sql<{ terms: string[] }>`SELECT openkeep_search_terms(${text}) AS terms`.execute(database.db)).rows[0]!.terms
      expect([...terms].sort(), text).toEqual(searchTerms(text).sort())
    }
  })
  it('creates, renames, assigns, filters, and deletes labels', async () => {
    const created = await createLabel()
    expect(created.statusCode).toBe(201)
    const label = created.json()
    const replay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })
    expect(replay.json().events[0]).toMatchObject({ resourceType: 'label', resourceId: label.id, kind: 'label.created' })
    const retry = await app.inject({
      method: 'POST', url: '/api/v1/labels', headers: { origin, cookie, 'idempotency-key': 'label-operation-1' }, payload: { name: 'Práce' }
    })
    expect(retry.json()).toEqual(label)
    const renamed = await app.inject({
      method: 'PATCH', url: `/api/v1/labels/${label.id}`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { name: 'Osobní' }
    })
    expect(renamed.json()).toMatchObject({ name: 'Osobní', revision: 2 })

    const note = await createNote('Assigned note', { labelIds: [label.id] })
    expect(note.labelIds).toEqual([label.id])
    const filtered = await app.inject({ url: `/api/v1/search?labelId=${label.id}`, headers: { cookie } })
    expect(filtered.json().notes.map((item: { id: string }) => item.id)).toEqual([note.id])
    const removed = await app.inject({
      method: 'DELETE', url: `/api/v1/labels/${label.id}`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' }
    })
    expect(removed.statusCode).toBe(200)
    const fetched = await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })
    expect(fetched.json().labelIds).toEqual([])
    expect((await app.inject({ url: '/api/v1/labels', headers: { cookie } })).json().labels).toEqual([])
  })

  it('rejects duplicate names, stale renames, and foreign assignments', async () => {
    const label = (await createLabel()).json()
    expect((await createLabel('práce')).statusCode).toBe(409)
    const stale = await app.inject({
      method: 'PATCH', url: `/api/v1/labels/${label.id}`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' }, payload: { name: 'New' }
    })
    expect(stale.statusCode).toBe(412)
    const foreign = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Bad assignment', content: { format: 'markdown', value: 'No' }, labelIds: ['foreign-label'] }
    })
    expect(foreign.statusCode).toBe(404)
  })

  it('does not expose foreign labels or notes through search', async () => {
    const label = (await createLabel('Private label')).json()
    const note = await createNote('Private search text', { labelIds: [label.id] })
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const result = await app.inject({ url: '/api/v1/search?q=Private', headers: { cookie: otherCookie } })
    expect(result.json().notes).toEqual([])
    const foreignDelete = await app.inject({
      method: 'DELETE', url: `/api/v1/labels/${label.id}`,
      headers: { origin, cookie: otherCookie, 'idempotency-key': key(), 'if-match': '"1"' }
    })
    expect(foreignDelete.statusCode).toBe(404)
    expect((await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })).statusCode).toBe(200)
  })
})

describe('search', () => {
  it('groups every media alternative inside the owner and state predicate', async () => {
    let predicate = ''
    const inspected = database.db.withPlugin({
      transformQuery(args) { predicate = database.db.getExecutor().compileQuery(args.node, args.queryId).sql; return args.node },
      async transformResult(args) { return args.result }
    })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    await searchNotes(inspected, owner.id, { media: 'any', state: 'active' })
    expect(predicate).toMatch(/"owner_id" = \$\d+ and \(cardinality\(attachment_ids\) > 0 OR audio_attachment_id IS NOT NULL OR drawing IS NOT NULL\) and "trashed_at" is null and "archived" =/)
    await createNote('Ordinary owner note')
    const drawing = { version: 1, width: 640, height: 480, backgroundAttachmentId: null, strokes: [] }
    const mediaNote = await createNote('Owned drawing', { drawing })
    await createNote('Archived drawing', { drawing, archived: true })
    const result = await app.inject({ url: '/api/v1/search?media=any', headers: { cookie } })
    expect(result.statusCode).toBe(200)
    expect(result.json().notes.map((note: { id: string }) => note.id)).toEqual([mediaNote.id])
  })
  it('applies text, color, type, state, and cursor filters with documented accent behavior', async () => {
    await createNote('Příliš žluťoučký kůň', { color: 'ocean' })
    const checklist = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'checklist', title: 'Nákup', checklist: [{ id: 'one', text: 'Mléko', checked: false, parentId: null }] }
    })
    expect(checklist.statusCode).toBe(201)
    await createNote('Archived note', { archived: true })
    await createNote('Second result')

    expect((await app.inject({ url: '/api/v1/search?q=příliš', headers: { cookie } })).json().notes).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/search?q=prilis', headers: { cookie } })).json().notes).toHaveLength(0)
    expect((await app.inject({ url: '/api/v1/search?color=ocean', headers: { cookie } })).json().notes).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/search?type=checklist', headers: { cookie } })).json().notes).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/search?state=archived', headers: { cookie } })).json().notes).toHaveLength(1)
    const first = await app.inject({ url: '/api/v1/search?limit=1', headers: { cookie } })
    expect(first.json().nextCursor).toBeTruthy()
    const second = await app.inject({ url: `/api/v1/search?limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`, headers: { cookie } })
    expect(second.json().notes).toHaveLength(1)
    expect(second.json().notes[0].id).not.toBe(first.json().notes[0].id)
  })
})
