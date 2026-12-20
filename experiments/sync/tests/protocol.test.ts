import { dirname, join, resolve } from 'node:path'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import EmbeddedPostgres from 'embedded-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  applyMutation,
  bootstrap,
  getChanges,
  schema,
  type Mutation,
} from '../src/protocol'
import { ReplayClient } from './replay-client'

let port: number
let databaseDir: string
let database: EmbeddedPostgres
let pool: Pool
let operationSequence = 0

function mutation(overrides: Partial<Mutation> = {}): Mutation {
  operationSequence += 1
  return {
    epoch: 1,
    operationId: `operation-${operationSequence}`,
    noteId: 'note-1',
    expectedRevision: 0,
    kind: 'upsert',
    content: 'First version',
    ...overrides,
  }
}

beforeAll(async () => {
  const portProbe = createServer()
  await new Promise<void>((resolve) => portProbe.listen(0, '127.0.0.1', resolve))
  const address = portProbe.address()
  if (!address || typeof address === 'string') throw new Error('No experiment test port available.')
  port = address.port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  const testRoot = resolve('data')
  await mkdir(testRoot, { recursive: true })
  databaseDir = await mkdtemp(join(testRoot, 'protocol-test-'))
  if (dirname(databaseDir) !== testRoot) throw new Error('Temporary database is outside its experiment directory.')
  database = new EmbeddedPostgres({
    databaseDir,
    port,
    user: 'postgres',
    password: 'synthetic-test-password',
    persistent: true,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: () => {},
  })
  const stopPostgres = database.stop.bind(database)
  let stopping: Promise<void> | undefined
  database.stop = () => stopping ??= (async () => {
    await pool?.end()
    await stopPostgres()
    await rm(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })()
  await database.initialise()
  await database.start()
  pool = new Pool({
    host: '127.0.0.1',
    port,
    user: 'postgres',
    password: 'synthetic-test-password',
    database: 'postgres',
    max: 12,
  })
  await pool.query(schema)
  const version = await pool.query<{ server_version: string }>('SHOW server_version')
  console.log(`CP01 test server: PostgreSQL ${version.rows[0].server_version}`)
})

beforeEach(async () => {
  await pool.query('TRUNCATE note_events, operation_receipts, notes, owners')
  await pool.query("INSERT INTO owners (id) VALUES ('owner')")
})

afterAll(async () => {
  await database?.stop()
})

describe('atomic mutations', () => {
  it('deduplicates identical retries and rejects changed operation reuse', async () => {
    const operation = mutation()
    const first = await applyMutation(pool, 'owner', operation)
    const retry = await applyMutation(pool, 'owner', operation)

    expect(first).toMatchObject({ revision: 1, cursor: 1, duplicate: false })
    expect(retry).toMatchObject({ revision: 1, cursor: 1, duplicate: true })
    await expect(applyMutation(pool, 'owner', { ...operation, content: 'Changed' }))
      .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })
    expect(await pool.query('SELECT 1 FROM notes')).toHaveProperty('rowCount', 1)
    expect(await pool.query('SELECT 1 FROM note_events')).toHaveProperty('rowCount', 1)
    expect(await pool.query('SELECT 1 FROM operation_receipts')).toHaveProperty('rowCount', 1)
  })

  it('recovers an acknowledgement lost after commit', async () => {
    const operation = mutation()
    await expect(applyMutation(pool, 'owner', operation, {
      afterCommit: () => { throw new Error('Simulated lost acknowledgement') },
    })).rejects.toThrow('Simulated lost acknowledgement')

    const retry = await applyMutation(pool, 'owner', operation)
    expect(retry).toMatchObject({ revision: 1, cursor: 1, duplicate: true })
    expect(await pool.query('SELECT 1 FROM note_events')).toHaveProperty('rowCount', 1)
  })

  it('rolls back note, cursor, event, and receipt together on a pre-commit failure', async () => {
    const operation = mutation()
    await expect(applyMutation(pool, 'owner', operation, {
      beforeCommit: () => { throw new Error('Simulated pre-commit failure') },
    })).rejects.toThrow('Simulated pre-commit failure')

    expect(await pool.query('SELECT 1 FROM notes')).toHaveProperty('rowCount', 0)
    expect(await pool.query('SELECT 1 FROM note_events')).toHaveProperty('rowCount', 0)
    expect(await pool.query('SELECT 1 FROM operation_receipts')).toHaveProperty('rowCount', 0)
    expect((await pool.query('SELECT next_cursor FROM owners')).rows[0].next_cursor).toBe('1')

    const retry = await applyMutation(pool, 'owner', operation)
    expect(retry).toMatchObject({ revision: 1, cursor: 1, duplicate: false })
  })

  it('rejects one overlapping stale edit instead of overwriting an acknowledged edit', async () => {
    const first = mutation({ operationId: 'client-a', content: 'From client A' })
    const second = mutation({ operationId: 'client-b', content: 'From client B' })
    const results = await Promise.allSettled([
      applyMutation(pool, 'owner', first),
      applyMutation(pool, 'owner', second),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect(rejected).toMatchObject({ reason: { code: 'STALE_REVISION' } })
    const winningMutation = results[0].status === 'fulfilled' ? first : second
    const note = await pool.query('SELECT content FROM notes')
    expect(note.rows[0].content).toBe(winningMutation.content)
  })

  it('assigns every concurrent commit one contiguous cursor in commit order', async () => {
    const commitOrder: number[] = []
    const observer = new ReplayClient(pool, 'owner')
    await observer.bootstrap()
    let replay = Promise.resolve()
    const results = await Promise.all(Array.from({ length: 16 }, (_, index) =>
      applyMutation(pool, 'owner', mutation({
        noteId: `note-${index}`,
        content: `Concurrent note ${index}`,
      }), {
        afterCommit: async (result) => {
          commitOrder.push(result.cursor)
          replay = replay.then(() => observer.reconnect())
          await replay
        },
      }),
    ))

    const expectedCursors = Array.from({ length: 16 }, (_, i) => i + 1)
    expect(results.map((result) => result.cursor).sort((a, b) => a - b)).toEqual(expectedCursors)
    expect(commitOrder).toEqual(expectedCursors)
    const events = await getChanges(pool, 'owner', 1, 0)
    expect(events.map((event) => event.cursor)).toEqual(expectedCursors)
    expect(observer.cursor).toBe(16)
    expect(observer.notes.size).toBe(16)
  })

  it('does not resurrect a deleted note through a stale edit', async () => {
    await applyMutation(pool, 'owner', mutation())
    await applyMutation(pool, 'owner', mutation({ expectedRevision: 1, kind: 'delete', content: undefined }))

    await expect(applyMutation(pool, 'owner', mutation({ expectedRevision: 1, content: 'Stale edit' })))
      .rejects.toMatchObject({ code: 'NOTE_DELETED' })
  })
})

describe('owner isolation', () => {
  it('keeps notes, receipts, and events separate for identical client IDs', async () => {
    await pool.query("INSERT INTO owners (id) VALUES ('other-owner')")
    const shared = { operationId: 'shared-operation', noteId: 'shared-note' }
    await applyMutation(pool, 'owner', mutation({ ...shared, content: 'Owner note' }))
    await applyMutation(pool, 'other-owner', mutation({ ...shared, content: 'Other note' }))

    const ownerEvents = await getChanges(pool, 'owner', 1, 0)
    const otherSnapshot = await bootstrap(pool, 'other-owner')
    expect(ownerEvents).toHaveLength(1)
    expect(ownerEvents[0]).toMatchObject({ noteId: 'shared-note', content: 'Owner note' })
    expect(otherSnapshot.notes).toEqual([{ id: 'shared-note', revision: 1, content: 'Other note' }])
  })
})

describe('two-client replay', () => {
  it('converges after reconnect and applies duplicate events idempotently', async () => {
    const clientA = new ReplayClient(pool, 'owner')
    const clientB = new ReplayClient(pool, 'owner')
    await clientA.bootstrap()
    await clientB.bootstrap()

    await applyMutation(pool, 'owner', mutation())
    await clientA.reconnect()
    await clientB.reconnect()
    expect(clientA.notes.get('note-1')).toEqual({ revision: 1, content: 'First version' })
    expect(clientB.notes).toEqual(clientA.notes)

    await applyMutation(pool, 'owner', mutation({ expectedRevision: 1, content: 'Second version' }))
    await applyMutation(pool, 'owner', mutation({ expectedRevision: 2, kind: 'delete', content: undefined }))
    const replayed = await getChanges(pool, 'owner', 1, 1)
    clientA.apply([...replayed, ...replayed])
    await clientB.reconnect()

    expect(clientA.cursor).toBe(3)
    expect(clientA.notes.size).toBe(0)
    expect(clientB.notes).toEqual(clientA.notes)
  })

  it('returns a consistent snapshot and watermark while a write commits', async () => {
    let snapshotStarted!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    let releaseSnapshot!: () => void
    const release = new Promise<void>((resolve) => { releaseSnapshot = resolve })

    const pendingBootstrap = bootstrap(pool, 'owner', {
      beforeNotes: async () => {
        snapshotStarted()
        await release
      },
    })
    await started
    await applyMutation(pool, 'owner', mutation({ content: 'Committed during bootstrap' }))
    releaseSnapshot()
    const snapshot = await pendingBootstrap

    expect(snapshot).toEqual({ epoch: 1, cursor: 0, notes: [] })
    const client = new ReplayClient(pool, 'owner')
    client.epoch = snapshot.epoch
    client.cursor = snapshot.cursor
    await client.reconnect()
    expect(client.notes.get('note-1')).toEqual({ revision: 1, content: 'Committed during bootstrap' })
  })
})

describe('restore epochs', () => {
  it('rejects old-epoch retries before receipt lookup and bootstraps the new epoch', async () => {
    const operation = mutation()
    await applyMutation(pool, 'owner', operation)
    await pool.query("UPDATE owners SET sync_epoch = 2 WHERE id = 'owner'")

    await expect(applyMutation(pool, 'owner', operation))
      .rejects.toMatchObject({ code: 'STALE_EPOCH' })
    await expect(getChanges(pool, 'owner', 1, 0))
      .rejects.toMatchObject({ code: 'STALE_EPOCH' })

    const snapshot = await bootstrap(pool, 'owner')
    expect(snapshot).toMatchObject({ epoch: 2, cursor: 1 })
    expect(snapshot.notes).toEqual([{ id: 'note-1', revision: 1, content: 'First version' }])
  })
})
