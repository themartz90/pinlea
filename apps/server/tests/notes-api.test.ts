import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-notes-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let operation = 0

const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused',
  cookieSecure: false, tokenSecret: 'synthetic-notes-token-secret', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null
}

beforeAll(async () => {
  database = await createTestDatabase()
})

beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  app = await buildApp({ db: database.db, config })
  await app.ready()
  await createAccount(database.db, { username: 'martin', displayName: 'Martin', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})

afterEach(async () => {
  await app.close()
})

afterAll(async () => {
  await database.stop()
})

function operationId() {
  operation += 1
  return `notes-operation-${operation}`
}

function create(payload: Record<string, unknown>, idempotencyKey = operationId()) {
  return app.inject({
    method: 'POST', url: '/api/v1/notes',
    headers: { origin, cookie, 'idempotency-key': idempotencyKey }, payload
  })
}

function update(id: string, revision: number, payload: Record<string, unknown>, key = operationId()) {
  return app.inject({
    method: 'PATCH', url: `/api/v1/notes/${id}`,
    headers: { origin, cookie, 'idempotency-key': key, 'if-match': `"${revision}"` }, payload
  })
}

describe('text notes', () => {
  it('creates, reads, updates, lists, and paginates Markdown and JSON content', async () => {
    const markdown = '# Nákupní seznam 🚀\n\n**Dnes** <u>musíme</u> [jít](https://example.com).\n\n| Stav | Hotovo |\n| --- | --- |\n| Ano | ✓ |'
    const created = await create({ type: 'text', title: 'Nákup', content: { format: 'markdown', value: markdown } })
    expect(created.statusCode).toBe(201)
    const note = created.json()
    expect(note).toMatchObject({ title: 'Nákup', revision: 1, cursor: 1, epoch: 1, pinned: false })
    expect(note.document).toMatchObject({ version: 1, document: { type: 'doc' } })
    expect(note.plainText).toContain('Nákupní seznam 🚀')

    const fetched = await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })
    expect(fetched.statusCode).toBe(200)
    expect(fetched.json()).toEqual(expect.objectContaining({ id: note.id, document: note.document }))

    const updated = await update(note.id, 1, {
      title: '', content: { format: 'json', value: note.document }, pinned: true
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ title: '', revision: 2, pinned: true, cursor: 2 })

    const second = await create({ type: 'text', title: 'Second', content: { format: 'markdown', value: 'x'.repeat(10000) } })
    expect(second.statusCode).toBe(201)
    const page1 = await app.inject({ url: '/api/v1/notes?limit=1', headers: { cookie } })
    expect(page1.json().notes).toHaveLength(1)
    expect(page1.json().nextCursor).toBeTruthy()
    const page2 = await app.inject({ url: `/api/v1/notes?limit=1&cursor=${encodeURIComponent(page1.json().nextCursor)}`, headers: { cookie } })
    expect(page2.statusCode).toBe(200)
    expect(page2.json().notes).toHaveLength(1)
    expect(page2.json().notes[0].id).not.toBe(page1.json().notes[0].id)
  })

  it('rejects unsupported source and invalid canonical documents without creating a note', async () => {
    for (const source of ['<script>alert(1)</script>', '- [ ] No implicit conversion', '[bad](javascript:alert(1))']) {
      const response = await create({ type: 'text', title: 'Unsafe', content: { format: 'markdown', value: source } })
      expect(response.statusCode).toBe(422)
      expect(response.json().code).toBe('UNSUPPORTED_CONTENT')
    }
    const invalid = await create({
      type: 'text', title: 'Invalid',
      content: { format: 'json', value: { version: 1, document: { type: 'doc', content: [{ type: 'script' }] } } }
    })
    expect(invalid.statusCode).toBe(422)
    const unsafeLink = await create({
      type: 'text', title: 'Unsafe link',
      content: { format: 'json', value: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bad', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] }] } } }
    })
    expect(unsafeLink.statusCode).toBe(422)
    expect(await database.db.selectFrom('notes').selectAll().execute()).toHaveLength(0)
  })
})

describe('checklist notes', () => {
  it('creates and updates stable structured items', async () => {
    const items = [
      { id: 'item-a', text: 'Parent', checked: false, parentId: null },
      { id: 'item-b', text: 'Child', checked: false, parentId: 'item-a' }
    ]
    const created = await create({ type: 'checklist', title: 'Tasks', checklist: items })
    expect(created.statusCode).toBe(201)
    expect(created.json().checklist).toEqual(items)
    const updated = await update(created.json().id, 1, {
      checklist: [items[0], { ...items[1], checked: true }]
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().checklist[1].checked).toBe(true)
  })

  it('rejects invalid item relationships and text/checklist mixed storage', async () => {
    const invalid = await create({
      type: 'checklist', title: 'Invalid', checklist: [
        { id: 'same', text: 'One', checked: false, parentId: null },
        { id: 'same', text: 'Two', checked: false, parentId: null }
      ]
    })
    expect(invalid.statusCode).toBe(422)
    const mixed = await create({ type: 'text', title: 'Mixed', checklist: [] })
    expect(mixed.statusCode).toBe(422)
  })

  it('converts an explicit source draft and stores the recoverable prior revision', async () => {
    const created = await create({ type: 'text', title: 'Convert', content: { format: 'markdown', value: 'Original rich text' } })
    const id = created.json().id
    const converted = await app.inject({
      method: 'POST', url: `/api/v1/notes/${id}/convert-to-checklist`,
      headers: { origin, cookie, 'idempotency-key': operationId(), 'if-match': '"1"' },
      payload: { source: '- [ ] Parent\n  - [x] Child\n- [ ] Next' }
    })
    expect(converted.statusCode).toBe(200)
    expect(converted.json()).toMatchObject({ type: 'checklist', revision: 2 })
    expect(converted.json().checklist).toEqual([
      { id: `${id}:item:2:0`, text: 'Parent', checked: false, parentId: null },
      { id: `${id}:item:2:1`, text: 'Child', checked: true, parentId: `${id}:item:2:0` },
      { id: `${id}:item:2:2`, text: 'Next', checked: false, parentId: null }
    ])
    const previous = await database.db.selectFrom('note_revisions').selectAll().execute()
    expect(previous).toHaveLength(1)
    expect(previous[0]!.document).toMatchObject({ version: 1 })
  })

  it('commits conversion metadata and the checklist together, with one idempotent receipt', async () => {
    const created = await create({ type: 'text', title: 'Original title', content: { format: 'markdown', value: 'Original content' } })
    const id = created.json().id
    const key = operationId()
    const request = { method: 'POST' as const, url: `/api/v1/notes/${id}/convert-to-checklist`,
      headers: { origin, cookie, 'idempotency-key': key, 'if-match': '"1"' },
      payload: { source: '- [ ] Converted task', itemIdMode: 'operation', metadata: { title: 'Edited title', color: 'mint', background: 'dots', pinned: true, labelIds: [], audioAttachmentId: null } } }
    const first = await app.inject(request)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json()).toMatchObject({ title: 'Edited title', color: 'mint', background: 'dots', pinned: true, type: 'checklist', revision: 2,
      checklist: [{ id: `${id}:item:op-${key}:0`, text: 'Converted task' }] })
    expect((await app.inject(request)).json()).toEqual(first.json())
    const changedMode = await app.inject({ ...request, payload: { source: request.payload.source, metadata: request.payload.metadata } })
    expect(changedMode.statusCode).toBe(409)
    expect(await database.db.selectFrom('note_revisions').select('revision').execute()).toHaveLength(1)
    expect(await database.db.selectFrom('events').select('cursor').where('resource_id', '=', id).execute()).toHaveLength(2)
    const overLimit = await app.inject({ ...request, headers: { ...request.headers, 'idempotency-key': operationId(), 'if-match': '"2"' }, payload: { source: '- [ ] Small task' + ' '.repeat(500_001) } })
    expect(overLimit.statusCode).toBe(400)
    expect((await app.inject({ url: `/api/v1/notes/${id}`, headers: { cookie } })).json().revision).toBe(2)
  })
})

describe('write safety and isolation', () => {
  it('deduplicates creates, rejects operation reuse, and preserves stale edits', async () => {
    const key = operationId()
    const input = { id: randomUUID(), type: 'text', title: 'Once', content: { format: 'markdown', value: 'Original' } }
    const first = await create(input, key)
    const retry = await create(input, key)
    expect(retry.json()).toEqual(first.json())
    expect(await database.db.selectFrom('notes').selectAll().execute()).toHaveLength(1)
    expect(await database.db.selectFrom('events').selectAll().execute()).toHaveLength(1)
    expect((await create({ ...input, title: 'Changed' }, key)).statusCode).toBe(409)

    const stale = await update(input.id, 1, { title: 'First write' })
    expect(stale.statusCode).toBe(200)
    const conflict = await update(input.id, 1, { title: 'Stale overwrite' })
    expect(conflict.statusCode).toBe(412)
    expect((await app.inject({ url: `/api/v1/notes/${input.id}`, headers: { cookie } })).json().title).toBe('First write')
  })

  it('returns 404 for foreign note IDs without allowing writes', async () => {
    const created = await create({ type: 'text', title: 'Private', content: { format: 'markdown', value: 'Secret synthetic text' } })
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const otherLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = otherLogin.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const id = created.json().id
    expect((await app.inject({ url: `/api/v1/notes/${id}`, headers: { cookie: otherCookie } })).statusCode).toBe(404)
    const foreignUpdate = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${id}`,
      headers: { origin, cookie: otherCookie, 'idempotency-key': operationId(), 'if-match': '"1"' },
      payload: { title: 'Stolen' }
    })
    expect(foreignUpdate.statusCode).toBe(404)
    expect(foreignUpdate.body).not.toContain('Secret synthetic text')
  })
})
