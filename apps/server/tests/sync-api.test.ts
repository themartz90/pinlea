import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import { rotateSyncLineages } from '../src/lineage'
import { bootstrapSync } from '../src/sync-api'
import type { ServerConfig } from '../src/config'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-sync-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0

const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-sync-token-secret', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null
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

async function create(content = 'First', epoch?: number, queuedAt?: string) {
  sequence += 1
  const headers: Record<string, string | number> = {
    origin, cookie, 'idempotency-key': `sync-operation-${sequence}`
  }
  if (epoch !== undefined) headers['sync-epoch'] = epoch
  if (queuedAt) headers['operation-queued-at'] = queuedAt
  const response = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers,
    payload: { id: randomUUID(), type: 'text', title: content, content: { format: 'markdown', value: content } }
  })
  expect(response.statusCode).toBe(201)
  return { ...response.json(), operationId: `sync-operation-${sequence}` }
}

describe('bootstrap and replay', () => {
  it('keeps at most three snapshots when one owner starts four downloads concurrently', async () => {
    await create('First page')
    await create('Second page')
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const starts = await Promise.all(Array.from({ length: 4 }, () => bootstrapSync(database.db, owner.id, { limit: 1 })))
    const retained = await database.db.selectFrom('bootstrap_snapshots').select('id').where('owner_id', '=', owner.id).execute()
    expect(retained).toHaveLength(3)
    const retainedIds = new Set(retained.map((row) => row.id))
    for (const start of starts) {
      const id = JSON.parse(Buffer.from(start.nextPage!, 'base64url').toString()).id
      if (retainedIds.has(id)) expect((await bootstrapSync(database.db, owner.id, { page: start.nextPage! })).notes).toHaveLength(1)
      else await expect(bootstrapSync(database.db, owner.id, { page: start.nextPage! })).rejects.toMatchObject({ code: 'SNAPSHOT_EXPIRED' })
    }
  })
  it('fences snapshot tokens by owner, expiry, purge and restore lineage', async () => {
    const first = await create('Snapshot retained phrase')
    await create('Second page')
    const snapshot = async () => (await app.inject({ url: '/api/v1/sync/bootstrap?limit=1', headers: { cookie } })).json()
    const next = (page: string, session = cookie) => app.inject({ url: `/api/v1/sync/bootstrap?page=${encodeURIComponent(page)}`, headers: { cookie: session } })
    const page = await snapshot()
    await createAccount(database.db, { username: 'snapshot-other', displayName: 'Other snapshot owner', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'snapshot-other', password } })
    const otherCookie = String(login.headers['set-cookie']).split(';')[0]!
    const foreign = await next(page.nextPage, otherCookie)
    expect(foreign.statusCode).toBe(410)
    expect(foreign.body).not.toContain('Snapshot retained phrase')
    await database.db.updateTable('bootstrap_snapshots').set({ expires_at: new Date(0) }).execute()
    expect((await next(page.nextPage)).json().code).toBe('SNAPSHOT_EXPIRED')
    const beforePurge = await snapshot()
    const trash = await app.inject({ method: 'POST', url: `/api/v1/notes/${first.id}/trash`, headers: { origin, cookie, 'if-match': '"1"', 'idempotency-key': randomUUID() } })
    expect(trash.statusCode).toBe(200)
    const purge = await app.inject({ method: 'POST', url: `/api/v1/notes/${first.id}/purge`, headers: { origin, cookie, 'if-match': '"2"', 'idempotency-key': randomUUID() } })
    expect(purge.statusCode).toBe(200)
    expect((await next(beforePurge.nextPage)).statusCode).toBe(410)
    expect(await database.db.selectFrom('bootstrap_snapshot_notes').select('position').execute()).toHaveLength(0)
    await create('Restore page')
    const beforeRestore = await snapshot()
    await rotateSyncLineages(database.db)
    expect((await next(beforeRestore.nextPage)).statusCode).toBe(410)
    expect(await database.db.selectFrom('bootstrap_snapshots').select('id').execute()).toHaveLength(0)
  })
  it('retries a bootstrap whose initial owner lock overlaps a committing mutation', async () => {
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    let release!: () => void
    let locked!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const acquired = new Promise<void>((resolve) => { locked = resolve })
    const writer = database.db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', owner.id).forUpdate().executeTakeFirstOrThrow()
      locked()
      await held
      await trx.updateTable('owner_streams').set({ replay_floor: 0 }).where('owner_id', '=', owner.id).execute()
    })
    await acquired
    const snapshot = bootstrapSync(database.db, owner.id).then((value) => ({ value, error: null })).catch((error: unknown) => ({ value: null, error }))
    try {
      await expect.poll(async () => (await sql<{ count: number }>`SELECT count(*)::integer AS count FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE '%for update%'`.execute(database.db)).rows[0]!.count).toBe(1)
    } finally { release() }
    await writer
    const result = await snapshot
    expect(result.error).toBeNull()
    expect(result.value).toMatchObject({ notes: [], cursor: 0 })
  })
  it('pages one frozen snapshot while writes continue, then replays from its watermark', async () => {
    const first = await create('Snapshot first')
    const second = await create('Snapshot second')
    const page = (await app.inject({ url: '/api/v1/sync/bootstrap?limit=1', headers: { cookie } })).json()
    expect(page.notes).toHaveLength(1)
    expect(page.nextPage).toEqual(expect.any(String))
    const changed = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${second.id}`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' }, payload: { title: 'Changed after snapshot' } })
    expect(changed.statusCode).toBe(200)
    const later = await create('Created after snapshot')
    const rest = (await app.inject({ url: `/api/v1/sync/bootstrap?page=${encodeURIComponent(page.nextPage)}&limit=1`, headers: { cookie } })).json()
    expect(rest).toMatchObject({ epoch: page.epoch, cursor: page.cursor, nextPage: null })
    const frozen = [...page.notes, ...rest.notes]
    expect(frozen.map((note) => note.id).sort()).toEqual([first.id, second.id].sort())
    expect(frozen.find((note) => note.id === second.id).title).toBe('Snapshot second')
    const replay = (await app.inject({ url: `/api/v1/sync/changes?epoch=${page.epoch}&after=${page.cursor}`, headers: { cookie } })).json<{ events: Array<{ resourceId: string }> }>()
    expect(replay.events.map((event) => event.resourceId)).toEqual([second.id, later.id])
    expect((await app.inject({ url: `/api/v1/sync/bootstrap?page=${encodeURIComponent(page.nextPage)}&limit=1`, headers: { cookie } })).json()).toEqual(rest)
  })
  it('accepts a current-lineage origin under clock skew while fencing old origins and retaining queue expiry', async () => {
    await rotateSyncLineages(database.db)
    const epoch = (await app.inject({ url: '/api/v1/sync/bootstrap', headers: { cookie } })).json().epoch as string
    const submit = (originEpoch: number | string | undefined, queuedAt: string) => app.inject({ method: 'POST', url: '/api/v1/notes',
      headers: { origin, cookie, 'idempotency-key': randomUUID(), 'sync-epoch': epoch, ...(originEpoch === undefined ? {} : { 'operation-origin-epoch': String(originEpoch) }), 'operation-queued-at': queuedAt },
      payload: { type: 'text', title: 'Current-lineage slow clock', content: { format: 'markdown', value: 'Synthetic' } }
    })
    const slow = new Date(Date.now() - 86_400_000).toISOString()
    expect((await submit(epoch, slow)).statusCode).toBe(201)
    expect((await submit(undefined, slow)).json().code).toBe('STALE_EPOCH')
    expect((await submit(1, new Date().toISOString())).json().code).toBe('STALE_EPOCH')
    expect((await submit(epoch, new Date(Date.now() - 31 * 86_400_000).toISOString())).json().code).toBe('OPERATION_RECONCILIATION_REQUIRED')
  })
  it('creates independent restore lineages and fences legacy and pre-restore operations', async () => {
    const created = await create('Before restore', 1)
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const oldQueuedAt = new Date(Date.now() - 60_000).toISOString()
    await rotateSyncLineages(database.db)
    const first = (await app.inject({ url: '/api/v1/sync/bootstrap', headers: { cookie } })).json().epoch
    expect(first).toMatch(/^[a-f0-9-]{36}$/)
    // Restore the same saved numeric owner state, then rotate again.
    await database.db.updateTable('owner_streams').set({ sync_epoch: 1, lineage_started_at: new Date(0) }).where('owner_id', '=', owner.id).execute()
    await rotateSyncLineages(database.db)
    const second = (await app.inject({ url: '/api/v1/sync/bootstrap', headers: { cookie } })).json().epoch
    expect(second).not.toBe(first)
    for (const epoch of [1, first]) {
      const rejected = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${created.id}`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"', 'sync-epoch': String(epoch) }, payload: { title: 'Old client write' } })
      expect(rejected.json().code).toBe('STALE_EPOCH')
    }
    const blindRebase = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID(), 'sync-epoch': second, 'operation-queued-at': oldQueuedAt }, payload: { id: randomUUID(), type: 'text', title: 'Old queue with new epoch' } })
    expect(blindRebase.json().code).toBe('STALE_EPOCH')
    expect((await app.inject({ url: `/api/v1/notes/${created.id}`, headers: { cookie } })).json().title).toBe('Before restore')
    expect((await database.db.selectFrom('notes').selectAll().execute())).toHaveLength(1)
  })
  it('returns a snapshot, ordered events, and idempotent cursor replay', async () => {
    const first = await create('First')
    const second = await create('Second')
    const bootstrap = await app.inject({ url: '/api/v1/sync/bootstrap', headers: { cookie } })
    expect(bootstrap.statusCode).toBe(200)
    expect(bootstrap.json()).toMatchObject({ epoch: 1, cursor: 2 })
    expect(bootstrap.json().notes.map((note: { id: string }) => note.id)).toEqual([first.id, second.id].sort())

    const replay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=1', headers: { cookie } })
    expect(replay.statusCode).toBe(200)
    expect(replay.json()).toMatchObject({ nextCursor: 2, hasMore: false })
    expect(replay.json().events).toHaveLength(1)
    expect(replay.json().events[0]).toMatchObject({ cursor: 2, resourceId: second.id, kind: 'note.created' })
  })

  it('requires re-bootstrap when the cursor has expired', async () => {
    await create('Old')
    await create('Retained')
    await database.db.deleteFrom('events').where('cursor', '=', '1').execute()
    const response = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })
    expect(response.statusCode).toBe(410)
    expect(response.json().code).toBe('RESYNC_REQUIRED')
    await database.db.deleteFrom('events').execute()
    const emptyLog = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })
    expect(emptyLog.statusCode).toBe(410)
    expect(emptyLog.json().code).toBe('RESYNC_REQUIRED')
  })

  it('advances a notes token past account events without exposing them', async () => {
    const token = await app.inject({
      method: 'POST', url: '/api/v1/tokens',
      headers: { origin, cookie, 'idempotency-key': 'sync-token-create' },
      payload: { name: 'Sync client', password, scopes: ['notes:read'], expiresAt: null }
    })
    const authorization = `Bearer ${token.json().secret}`
    const replay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { authorization } })
    expect(replay.statusCode).toBe(200)
    expect(replay.json()).toMatchObject({ events: [], nextCursor: 1 })
  })
})

describe('recovery and deletion', () => {
  it('rejects old queued operations and expired receipts for reconciliation', async () => {
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
    sequence += 1
    const response = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { origin, cookie, 'idempotency-key': `sync-operation-${sequence}`, 'operation-queued-at': old },
      payload: { type: 'text', title: 'Old', content: { format: 'markdown', value: 'Old' } }
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('OPERATION_RECONCILIATION_REQUIRED')

    const created = await create('Receipt')
    await database.db.updateTable('operation_receipts').set({ created_at: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) }).execute()
    sequence += 1
    const retry = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { origin, cookie, 'idempotency-key': created.operationId },
      payload: { id: created.id, type: 'text', title: 'Receipt', content: { format: 'markdown', value: 'Receipt' } }
    })
    expect(retry.statusCode).toBe(409)
    expect(retry.json().code).toBe('OPERATION_RECONCILIATION_REQUIRED')
  })

  it('checks restore epoch before an existing receipt', async () => {
    const created = await create('Before restore', 1)
    await database.db.updateTable('owner_streams').set({ sync_epoch: 2 }).execute()
    sequence += 1
    const retry = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { origin, cookie, 'idempotency-key': created.operationId, 'sync-epoch': 1 },
      payload: { id: created.id, type: 'text', title: 'Before restore', content: { format: 'markdown', value: 'Before restore' } }
    })
    expect(retry.statusCode).toBe(409)
    expect(retry.json().code).toBe('STALE_EPOCH')
    const conversion = await app.inject({
      method: 'POST', url: `/api/v1/notes/${created.id}/convert-to-checklist`,
      headers: { origin, cookie, 'idempotency-key': 'old-epoch-conversion', 'sync-epoch': 1, 'if-match': '"1"' },
      payload: { source: '- [ ] Task' }
    })
    expect(conversion.statusCode).toBe(409)
    expect(conversion.json().code).toBe('STALE_EPOCH')
    const bootstrap = await app.inject({ url: '/api/v1/sync/bootstrap', headers: { cookie } })
    expect(bootstrap.json()).toMatchObject({ epoch: 2, cursor: 1 })
  })

  it('rejects old-epoch batch, label, and preference mutations without changing state', async () => {
    const note = await create('Keep after restore', 1)
    const label = await app.inject({
      method: 'POST', url: '/api/v1/labels',
      headers: { origin, cookie, 'idempotency-key': 'epoch-label-create', 'sync-epoch': 1 },
      payload: { name: 'Keep label' }
    })
    expect(label.statusCode).toBe(201)
    await database.db.updateTable('owner_streams').set({ sync_epoch: 2 }).execute()
    const beforeEvents = await database.db.selectFrom('events').selectAll().execute()
    const beforeReceipts = await database.db.selectFrom('operation_receipts').selectAll().execute()

    const batch = await app.inject({
      method: 'POST', url: '/api/v1/notes/batch',
      headers: { origin, cookie, 'sync-epoch': 1 },
      payload: { actions: [{ id: note.id, action: 'purge', expectedRevision: 1, operationId: 'old-epoch-batch-purge' }] }
    })
    expect(batch.statusCode).toBe(200)
    expect(batch.json().results).toEqual([{ id: note.id, ok: false, code: 'STALE_EPOCH' }])
    expect((await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })).statusCode).toBe(200)

    const deletedLabel = await app.inject({
      method: 'DELETE', url: `/api/v1/labels/${label.json().id}`,
      headers: { origin, cookie, 'idempotency-key': 'old-epoch-label-delete', 'if-match': '"1"', 'sync-epoch': 1 }
    })
    expect(deletedLabel.statusCode).toBe(409)
    expect(deletedLabel.json().code).toBe('STALE_EPOCH')
    expect((await app.inject({ url: '/api/v1/labels', headers: { cookie } })).json().labels).toHaveLength(1)

    const preferences = await app.inject({
      method: 'PATCH', url: '/api/v1/me/preferences',
      headers: { origin, cookie, 'idempotency-key': 'old-epoch-preferences', 'if-match': '"1"', 'sync-epoch': 1 },
      payload: { theme: 'dark', sort: 'manual', checklistMoveChecked: true, checklistNewItem: 'bottom' }
    })
    expect(preferences.statusCode).toBe(409)
    expect(preferences.json().code).toBe('STALE_EPOCH')
    expect(await database.db.selectFrom('events').selectAll().execute()).toEqual(beforeEvents)
    expect(await database.db.selectFrom('operation_receipts').selectAll().execute()).toEqual(beforeReceipts)
  })

  it('emits deletion and purge tombstones and never resurrects a retired ID', async () => {
    const note = await create('Delete me')
    for (const [action, expectedKind] of [['trash', 'note.deleted'], ['purge', 'note.purged']] as const) {
      const revision = action === 'trash' ? 1 : 2
      const response = await app.inject({
        method: 'POST', url: `/api/v1/notes/${note.id}/${action}`,
        headers: { origin, cookie, 'idempotency-key': `delete-${action}`, 'if-match': `"${revision}"` }
      })
      expect(response.statusCode).toBe(200)
      const events = await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${response.json().cursor - 1}`, headers: { cookie } })
      expect(events.json().events.at(-1).kind).toBe(expectedKind)
    }
    const update = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${note.id}`,
      headers: { origin, cookie, 'idempotency-key': 'stale-after-purge', 'if-match': '"1"' },
      payload: { title: 'Resurrect' }
    })
    expect(update.statusCode).toBe(409)
    expect(update.json().code).toBe('NOTE_DELETED')
    const recreated = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': 'recreate-retired' },
      payload: { id: note.id, type: 'text', title: 'Resurrect', content: { format: 'markdown', value: 'No' } }
    })
    expect(recreated.statusCode).toBe(409)
  })
})

describe('SSE notifications', () => {
  it('notifies a connected client and supports abort/reconnect without a durable connection', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.addresses()[0]!
    if (typeof address === 'string') throw new Error('Expected a TCP test address')
    const baseUrl = `http://${address.address}:${address.port}`
    const controller = new AbortController()
    const response = await fetch(`${baseUrl}/api/v1/sync/events?epoch=1&after=0`, {
      headers: { cookie }, signal: controller.signal
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    try {
      await create('Live update')
      const deadline = Date.now() + 5000
      while (!received.includes('event: change') && Date.now() < deadline) {
        const chunk = await reader.read()
        if (chunk.done) break
        received += decoder.decode(chunk.value, { stream: true })
      }
      expect(received).toContain('event: change')
      expect(received).toContain('"cursor":1')
    } finally {
      controller.abort()
      await reader.cancel().catch(() => {})
    }
  })
})
