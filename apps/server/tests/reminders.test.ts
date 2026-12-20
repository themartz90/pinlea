import { sql } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { createReminder, processDueReminders } from '../src/reminders'
import { randomUUID } from 'node:crypto'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-reminder-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0
const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-reminder-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-reminder-media', staticRoot: null
}
function key() { sequence += 1; return `reminder-operation-${sequence}` }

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

async function note() {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { type: 'text', title: 'Reminder note', content: { format: 'markdown', value: 'Remember this' } }
  })
  return response.json()
}

async function create(noteId: string, localDateTime = '2026-01-01T09:00', recurrence?: { frequency: 'daily'; interval: number }) {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/reminders', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { noteId, localDateTime, timeZone: 'Europe/Prague', ...(recurrence ? { recurrence } : {}) }
  })
  expect(response.statusCode, response.body).toBe(201)
  return response.json()
}

describe('reminders and inbox', () => {
  it('reports a claim failure immediately so the maintenance runner can retry', async () => {
    let queries = 0
    const interrupted = database.db.withPlugin({
      transformQuery() { queries++; throw new Error('Synthetic claim failure') },
      async transformResult({ result }) { return result }
    })
    await expect(processDueReminders(interrupted)).rejects.toThrow('Synthetic claim failure')
    expect(queries).toBe(1)
  })

  it.each([false, true])('reclaims an expired reminder lease before delivery (first attempt throws: %s)', async (fail) => {
    await create((await note()).id)
    let now = new Date('2026-01-02T00:00Z')
    const tokens: Array<string | null> = []
    const processed = await processDueReminders(database.db, () => now, { beforeCompletion: async () => {
      const row = await database.db.selectFrom('reminders').select('lease_token').executeTakeFirstOrThrow()
      tokens.push(row.lease_token)
      if (tokens.length === 1) {
        now = new Date(now.getTime() + 30_000)
        if (fail) throw new Error('Synthetic processing delay')
      }
    } })
    expect(processed).toBe(1)
    expect(new Set(tokens).size).toBe(2)
    expect(await database.db.selectFrom('notifications').select('id').execute()).toHaveLength(1)
  })

  it('filters by owned note before the upcoming reminder limit', async () => {
    const early = await note()
    const late = await note()
    await create(early.id)
    const template = await database.db.selectFrom('reminders').selectAll().executeTakeFirstOrThrow()
    await database.db.insertInto('reminders').values(Array.from({ length: 200 }, () => ({ ...template, recurrence: JSON.stringify(template.recurrence), id: randomUUID() }))).execute()
    const expected = await create(late.id, '2030-01-01T10:00')
    const result = await app.inject({ url: `/api/v1/reminders?noteId=${late.id}`, headers: { cookie } })
    expect(result.statusCode).toBe(200)
    expect(result.json().reminders.map((item: { id: string }) => item.id)).toEqual([expected.id])
    await createAccount(database.db, { username: 'second', displayName: 'Second', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'second', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const foreign = await app.inject({ url: `/api/v1/reminders?noteId=${late.id}`, headers: { cookie: otherCookie } })
    expect(foreign.json().reminders).toEqual([])
  })

  it('delivers beyond a locked owner page without blocking another owner', async () => {
    const current = await note(); await create(current.id)
    const first = await database.db.selectFrom('reminders').selectAll().executeTakeFirstOrThrow()
    for (let index = 0; index < 51; index++) await database.db.insertInto('reminders').values({ ...first, recurrence: JSON.stringify(first.recurrence), id: randomUUID(), next_occurrence_at: new Date(0) }).execute()
    const free = await createAccount(database.db, { username: 'free', displayName: 'Free', password })
    const source = await database.db.selectFrom('notes').selectAll().where('id', '=', current.id).executeTakeFirstOrThrow()
    const noteId = randomUUID(); const reminderId = randomUUID()
    await database.db.insertInto('notes').values({ owner_id: free.id, id: noteId, type: source.type, title: source.title, document: JSON.stringify(source.document), plain_text: source.plain_text, color: source.color, pinned: source.pinned, archived: source.archived, background: null, trashed_at: null, audio_attachment_id: null, created_at: source.created_at, updated_at: source.updated_at }).execute()
    await database.db.insertInto('reminders').values({ ...first, recurrence: JSON.stringify(first.recurrence), owner_id: free.id, id: reminderId, note_id: noteId }).execute()
    let unlock!: () => void; let locked!: () => void
    const gate = new Promise<void>((resolve) => { unlock = resolve }); const ready = new Promise<void>((resolve) => { locked = resolve })
    const holding = database.db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', first.owner_id).forUpdate().execute()
      locked(); await gate
    })
    await ready
    try { expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(1) }
    finally { unlock(); await holding }
    expect((await database.db.selectFrom('notifications').selectAll().where('owner_id', '=', free.id).execute()).map((row) => row.reminder_id)).toEqual([reminderId])
    await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))
    await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))
    expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(0)
    expect(await database.db.selectFrom('notifications').selectAll().execute()).toHaveLength(53)
  })
  it('defers completion when its owner becomes locked after claim and continues with a free owner', async () => {
    const current = await note(); const first = await create(current.id, '1950-01-01T09:00')
    const row = await database.db.selectFrom('reminders').selectAll().where('id', '=', first.id).executeTakeFirstOrThrow()
    await createAccount(database.db, { username: 'free', displayName: 'Free', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'free', password } })
    const header = login.headers['set-cookie']; const originalCookie = cookie
    cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const second = await create((await note()).id)
    cookie = originalCookie
    let unlock!: () => void; let holding: Promise<void> | undefined
    const now = new Date('2026-01-02T00:00Z')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const processing = processDueReminders(database.db, now, { beforeCompletion: async () => {
        if (holding) return
        let locked!: () => void
        const ready = new Promise<void>((resolve) => { locked = resolve })
        const gate = new Promise<void>((resolve) => { unlock = resolve })
        holding = database.db.transaction().execute(async (trx) => {
          await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', row.owner_id).forUpdate().execute()
          locked(); await gate
        })
        await ready
      } })
      const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('A locked completion blocked the maintenance pass')), 3000) })
      expect(await Promise.race([processing, deadline])).toBe(1)
      expect((await database.db.selectFrom('notifications').selectAll().execute()).map((item) => item.reminder_id)).toEqual([second.id])
    } finally { if (timer) clearTimeout(timer); unlock?.(); await holding }
    expect(await processDueReminders(database.db, new Date(now.getTime() + 31_000))).toBe(1)
    expect(await processDueReminders(database.db, new Date(now.getTime() + 31_000))).toBe(0)
    expect(await database.db.selectFrom('notifications').selectAll().execute()).toHaveLength(2)
  })
  it('publishes scheduled revisions and per-note filter state atomically', async () => {
    const current = await note()
    const one = await create(current.id)
    const repeat = await create(current.id, '2026-01-01T09:00', { frequency: 'daily', interval: 1 })
    const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: 'Filter reader', password, scopes: ['notes:read'] } })
    const cursor = Number((await database.db.selectFrom('owner_streams').select('next_cursor').executeTakeFirstOrThrow()).next_cursor) - 1
    expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(2)
    const rows = (await app.inject({ url: '/api/v1/reminders?all=true', headers: { cookie } })).json().reminders
    expect(rows.find((row: { id: string }) => row.id === one.id)).toMatchObject({ status: 'completed', revision: 2 })
    expect(rows.find((row: { id: string }) => row.id === repeat.id)).toMatchObject({ status: 'scheduled', revision: 2 })
    const authorized = (await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${cursor}`, headers: { cookie } })).json()
    expect(authorized.events.filter((event: { resourceType: string }) => event.resourceType === 'reminder')).toHaveLength(2)
    expect(authorized.events.map((event: { revision: number }) => event.revision)).toEqual([2, 2])
    const projected = (await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${cursor}`, headers: { authorization: `Bearer ${token.json().secret}` } })).json()
    expect(projected.events).toHaveLength(2)
    for (const event of projected.events) expect(event).toMatchObject({ kind: 'note.reminder-filter', payload: { noteId: current.id, hasReminder: true } })
    expect(JSON.stringify(projected)).not.toContain(repeat.id)
    const stale = await app.inject({ method: 'POST', url: `/api/v1/reminders/${repeat.id}/snooze`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { minutes: 10 } })
    expect(stale.statusCode).toBe(412)
    await app.inject({ method: 'POST', url: `/api/v1/reminders/${repeat.id}/close`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' }, payload: { status: 'completed' } })
    expect((await app.inject({ url: '/api/v1/search?reminder=true', headers: { cookie } })).json().notes).toHaveLength(0)
    const final = (await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${projected.nextCursor}`, headers: { authorization: `Bearer ${token.json().secret}` } })).json()
    expect(final.events[0].payload).toEqual({ noteId: current.id, hasReminder: false })
  })

  it('isolates a corrupt due reminder and still delivers a decades-old recurrence and a normal reminder', async () => {
    const current = await note()
    const broken = await create(current.id, '1940-01-01T09:00', { frequency: 'daily', interval: 1 })
    await database.db.updateTable('reminders').set({ time_zone: 'Invalid/Zone' }).where('id', '=', broken.id).execute()
    await create(current.id, '1950-01-01T09:00', { frequency: 'daily', interval: 1 })
    await create(current.id, '2026-01-01T09:00')
    expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(2)
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie } })).json().notifications).toHaveLength(2)
  })
  it('validates local recurrence fields when preserving an imported occurrence', async () => {
    const current = await note()
    const owner = await database.db.selectFrom('users').select('id').where('normalized_username', '=', 'martin').executeTakeFirstOrThrow()
    for (const input of [
      { localDateTime: 'not-a-date', timeZone: 'Europe/Prague' },
      { localDateTime: '2030-01-01T09:00', timeZone: 'Not/A_Zone' }
    ]) {
      await expect(createReminder(database.db, owner.id, {
        noteId: current.id, ...input, nextAt: '2030-01-01T08:00:00.000Z', recurrence: { frequency: 'daily', interval: 1 }
      }, key())).rejects.toMatchObject({ code: 'INVALID_REMINDER_TIME' })
    }
    expect(await database.db.selectFrom('reminders').selectAll().execute()).toHaveLength(0)
  })


  it('delivers one logical notification with competing workers and supports read/dismiss', async () => {
    const current = await note()
    const reminder = await create(current.id)
    const results = await Promise.all([
      processDueReminders(database.db, new Date('2026-01-02T00:00Z')),
      processDueReminders(database.db, new Date('2026-01-02T00:00Z'))
    ])
    expect(results.reduce((sum, value) => sum + value, 0)).toBe(1)
    expect((await processDueReminders(database.db, new Date('2026-01-02T00:00Z')))).toBe(0)
    const inbox = await app.inject({ url: '/api/v1/notifications', headers: { cookie } })
    expect(inbox.json().notifications).toHaveLength(1)
    expect(inbox.json().notifications[0].title).toBe('Reminder note')
    const id = inbox.json().notifications[0].id
    const read = await app.inject({ method: 'POST', url: `/api/v1/notifications/${id}`, headers: { origin, cookie, 'idempotency-key': key() }, payload: { action: 'read' } })
    expect(read.json().readAt).toBeTruthy()
    await app.inject({ method: 'POST', url: `/api/v1/notifications/${id}`, headers: { origin, cookie, 'idempotency-key': key() }, payload: { action: 'dismiss' } })
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie } })).json().notifications).toEqual([])
    expect((await app.inject({ url: '/api/v1/reminders', headers: { cookie } })).json().reminders).toEqual([])
    expect(reminder.nextAt).toBe('2026-01-01T08:00:00.000Z')
  })

  it('advances recurrence without a missed-notification burst and preserves snooze semantics', async () => {
    const current = await note()
    const reminder = await create(current.id, '2026-01-01T09:00', { frequency: 'daily', interval: 1 })
    expect(await processDueReminders(database.db, new Date('2026-01-04T12:00Z'))).toBe(1)
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie } })).json().notifications).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/reminders', headers: { cookie } })).json().reminders[0].localDateTime).toBe('2026-01-05T09:00')
    const snoozed = await app.inject({
      method: 'POST', url: `/api/v1/reminders/${reminder.id}/snooze`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' },
      payload: { minutes: 10 }
    })
    expect(snoozed.json().localDateTime).toBe('2026-01-05T09:00')
    expect(snoozed.json().revision).toBe(3)
    const closed = await app.inject({
      method: 'POST', url: `/api/v1/reminders/${reminder.id}/close`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"3"' },
      payload: { status: 'completed' }
    })
    expect(closed.json().status).toBe('completed')
  })

  it('pauses in trash, resumes on restore, isolates accounts, and cascades purge', async () => {
    const current = await note()
    const reminder = await create(current.id)
    await app.inject({ method: 'POST', url: `/api/v1/notes/${current.id}/trash`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })
    expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(0)
    expect((await app.inject({ url: '/api/v1/reminders', headers: { cookie } })).json().reminders).toEqual([])
    await app.inject({ method: 'POST', url: `/api/v1/notes/${current.id}/restore`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' } })
    expect(await processDueReminders(database.db, new Date('2026-01-02T00:00Z'))).toBe(1)

    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    expect((await app.inject({ url: '/api/v1/reminders', headers: { cookie: otherCookie } })).json().reminders).toEqual([])
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie: otherCookie } })).json().notifications).toEqual([])
    expect((await app.inject({ method: 'POST', url: `/api/v1/reminders/${reminder.id}/close`, headers: { origin, cookie: otherCookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { status: 'cancelled' } })).statusCode).toBe(404)

    await app.inject({ method: 'POST', url: `/api/v1/notes/${current.id}/trash`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"3"' } })
    await app.inject({ method: 'POST', url: `/api/v1/notes/${current.id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"4"' } })
    expect(await database.db.selectFrom('reminders').selectAll().execute()).toEqual([])
  })
})

describe('reminder authorization and claim races', () => {
  it('enforces dedicated reminder token scopes', async () => {
    const current = await note()
    const notesToken = await app.inject({
      method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { name: 'Notes only', password, scopes: ['notes:read'] }
    })
    await create(current.id)
    const projection = (await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { authorization: `Bearer ${notesToken.json().secret}` } })).json()
    const flag = projection.events.find((event: { kind: string }) => event.kind === 'note.reminder-filter')
    expect(flag).toMatchObject({ resourceType: 'note', resourceId: current.id, payload: { noteId: current.id, hasReminder: true } })
    expect(Object.keys(flag.payload).sort()).toEqual(['hasReminder', 'noteId'])
    expect(flag.operationId).toMatch(/^note-reminder:/)
    expect(projection.events.some((event: { resourceType: string }) => event.resourceType === 'reminder')).toBe(false)
    expect((await app.inject({ url: '/api/v1/reminders', headers: { authorization: `Bearer ${notesToken.json().secret}` } })).statusCode).toBe(403)
    const remindersToken = await app.inject({
      method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { name: 'Reminders only', password, scopes: ['reminders:read'] }
    })
    expect((await app.inject({ url: '/api/v1/reminders', headers: { authorization: `Bearer ${remindersToken.json().secret}` } })).statusCode).toBe(200)
    expect((await app.inject({
      method: 'POST', url: '/api/v1/reminders', headers: { origin, authorization: `Bearer ${remindersToken.json().secret}`, 'idempotency-key': key() },
      payload: { noteId: current.id, localDateTime: '2026-01-01T09:00', timeZone: 'UTC' }
    })).statusCode).toBe(403)
  })

  it('does not deliver an occurrence snoozed after its claim', async () => {
    const current = await note()
    const reminder = await create(current.id)
    await processDueReminders(database.db, new Date('2026-01-02T00:00Z'), {
      beforeCompletion: async () => {
        await app.inject({ method: 'POST', url: `/api/v1/reminders/${reminder.id}/snooze`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { minutes: 60 } })
      }
    })
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie } })).json().notifications).toEqual([])
    expect((await app.inject({ url: '/api/v1/reminders', headers: { cookie } })).json().reminders[0].revision).toBe(2)
  })

  it('does not deliver an occurrence trashed after its claim', async () => {
    const current = await note()
    await create(current.id)
    await processDueReminders(database.db, new Date('2026-01-02T00:00Z'), {
      beforeCompletion: async () => {
        await app.inject({ method: 'POST', url: `/api/v1/notes/${current.id}/trash`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })
      }
    })
    expect((await app.inject({ url: '/api/v1/notifications', headers: { cookie } })).json().notifications).toEqual([])
  })
})
