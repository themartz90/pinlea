import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { cleanupOrphanedMedia, drainFileDeletions } from '../src/media'
import { expireSyncPayloads } from '../src/retention'
import { reconcileRetiredNotes } from '../src/notes'
import { claimProcessingJob, completeProcessingJob } from '@openkeep/processing'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-r1-password'
const config: ServerConfig = {
  port: 0, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-r1-secret', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-r1-media', staticRoot: null
}
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: Awaited<ReturnType<typeof buildApp>>
let accountId: string
let cookie: string
beforeAll(async () => {
  database = await createTestDatabase()
  config.mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r1-'))
})
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  await database.db.deleteFrom('pending_file_deletions').execute()
  app = await buildApp({ db: database.db, config })
  const user = await createAccount(database.db, { username: 'alpha', displayName: 'Alpha', password })
  accountId = user.id
  cookie = await signIn('alpha')
})
afterEach(async () => { await app.close() })
afterAll(async () => { await database.stop(); await rm(config.mediaRoot, { recursive: true, force: true }) })
async function signIn(username: string) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username, password } })
  const header = response.headers['set-cookie']!
  return (Array.isArray(header) ? header[0]! : header).split(';')[0]!
}
async function note(title: string, id = randomUUID(), operationId = randomUUID()) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': operationId },
    payload: { id, type: 'text', title, content: { format: 'markdown', value: title } } })
  expect(response.statusCode).toBe(201)
  return response.json()
}

it('rejects a stale account binding before reads or writes, including SSE', async () => {
  await createAccount(database.db, { username: 'bravo', displayName: 'Bravo', password })
  const otherCookie = await signIn('bravo')
  for (const url of ['/api/v1/sync/bootstrap', '/api/v1/sync/changes?epoch=1&after=0', `/api/v1/sync/events?epoch=1&after=0&accountId=${accountId}`]) {
    const response = await app.inject({ url, headers: { cookie: otherCookie, 'openkeep-account-id': accountId } })
    expect(response.statusCode).toBe(409)
    expect(response.json().code).toBe('ACCOUNT_CHANGED')
  }
  const response = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie: otherCookie, 'openkeep-account-id': accountId, 'idempotency-key': randomUUID() },
    payload: { type: 'text', title: 'Alpha pending draft' } })
  expect(response.statusCode).toBe(409)
  expect(await database.db.selectFrom('notes').selectAll().execute()).toEqual([])
  const events = await app.inject({ url: `/api/v1/sync/events?epoch=1&after=0&accountId=${accountId}`, headers: { cookie: otherCookie } })
  expect(events.statusCode).toBe(409)
})

it('projects processing events by scope and advances across detached results', async () => {
  const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': randomUUID() },
    payload: { name: 'Notes only', password, scopes: ['notes:read'], expiresAt: null } })
  const created = await note('Visible note')
  await database.db.insertInto('events').values({ owner_id: accountId, epoch: 1, cursor: 3, operation_id: randomUUID(), resource_type: 'processing_job', resource_id: 'detached-job', kind: 'processing.completed',
    payload: JSON.stringify({ job: { resultText: 'R1 detached secret phrase' }, noteUpdates: [{ id: created.id, extractedText: 'Authorized derived text' }] }) }).execute()
  await database.db.updateTable('owner_streams').set({ next_cursor: 4 }).where('owner_id', '=', accountId).execute()
  const headers = { authorization: `Bearer ${token.json().secret}` }
  const response = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=2', headers })
  expect(response.statusCode).toBe(200)
  expect(response.body).not.toContain('detached secret')
  expect(response.json()).toMatchObject({ nextCursor: 3, events: [{ payload: { noteUpdates: [{ id: created.id, extractedText: '' }] } }] })
  expect((await app.inject({ url: '/api/v1/jobs?attachmentId=detached', headers })).statusCode).toBe(403)
  await database.db.insertInto('events').values({ owner_id: accountId, epoch: 1, cursor: 4, operation_id: randomUUID(), resource_type: 'processing_job', resource_id: 'fully-detached-job', kind: 'processing.completed',
    payload: JSON.stringify({ job: { resultText: 'R1 fully detached secret' }, noteUpdates: [] }) }).execute()
  await database.db.updateTable('owner_streams').set({ next_cursor: 5 }).where('owner_id', '=', accountId).execute()
  const detached = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=3&limit=1', headers })
  expect(detached.json()).toMatchObject({ events: [], nextCursor: 4, hasMore: false })
  const mediaToken = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': randomUUID() },
    payload: { name: 'Notes and media', password, scopes: ['notes:read', 'media:read'], expiresAt: null } })
  const full = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=3&limit=1', headers: { authorization: `Bearer ${mediaToken.json().secret}` } })
  expect(full.json().events[0].payload.job.resultText).toBe('R1 fully detached secret')
})

it('purges content from history, receipts and replay while retaining safe retry metadata', async () => {
  const phrase = 'R1 unique purged body 695ae'
  const operationId = randomUUID()
  const created = await note(phrase, randomUUID(), operationId)
  await createAccount(database.db, { username: 'bravo', displayName: 'Bravo', password })
  const otherCookie = await signIn('bravo')
  const other = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie: otherCookie, 'idempotency-key': operationId },
    payload: { id: created.id, type: 'text', title: 'R1 other account body' } })
  expect(other.statusCode).toBe(201)
  const purged = await app.inject({ method: 'POST', url: `/api/v1/notes/${created.id}/purge`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' } })
  expect(purged.statusCode).toBe(200)
  for (const table of ['notes', 'note_revisions', 'operation_receipts', 'events'] as const) {
    expect(JSON.stringify(await database.db.selectFrom(table).selectAll().execute())).not.toContain(phrase)
  }
  const replay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })
  expect(replay.statusCode).toBe(410)
  const otherReplay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie: otherCookie } })
  expect(otherReplay.statusCode).toBe(200)
  expect(otherReplay.json().events[0].payload.title).toBe('R1 other account body')
  expect((await app.inject({ url: `/api/v1/notes/${created.id}`, headers: { cookie: otherCookie } })).json().title).toBe('R1 other account body')
  const retry = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': operationId },
    payload: { id: created.id, type: 'text', title: phrase, content: { format: 'markdown', value: phrase } } })
  expect(retry.statusCode).toBe(409)
  expect(retry.body).not.toContain(phrase)
  const recreate = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { id: created.id, type: 'text', title: 'Old offline draft' } })
  expect(recreate.json().code).toBe('NOTE_DELETED')
})

it('bounds idle activity writes while checking revocation on every request', async () => {
  await app.inject({ url: '/api/v1/me', headers: { cookie } })
  const first = await database.db.selectFrom('sessions').select('last_used_at').executeTakeFirstOrThrow()
  await app.inject({ url: '/api/v1/me', headers: { cookie } })
  const second = await database.db.selectFrom('sessions').select('last_used_at').executeTakeFirstOrThrow()
  expect(second.last_used_at).toEqual(first.last_used_at)
  await database.db.updateTable('sessions').set({ revoked_at: new Date() }).execute()
  expect((await app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(401)
})

it('revokes an open token stream promptly without repeatedly writing token activity', async () => {
  const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': randomUUID() },
    payload: { name: 'Stream', password, scopes: ['notes:read'], expiresAt: null } })
  const authorization = `Bearer ${token.json().secret}`
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.addresses()[0]!
  if (typeof address === 'string') throw new Error('Expected TCP address')
  const controller = new AbortController()
  const response = await fetch(`http://${address.address}:${address.port}/api/v1/sync/events?epoch=1&after=0`, {
    headers: { authorization }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)])
  })
  const reader = response.body!.getReader()
  try {
    const first = await database.db.selectFrom('tokens').select('last_used_at').executeTakeFirstOrThrow()
    await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { authorization } })
    expect((await database.db.selectFrom('tokens').select('last_used_at').executeTakeFirstOrThrow()).last_used_at).toEqual(first.last_used_at)
    await app.inject({ method: 'DELETE', url: `/api/v1/tokens/${token.json().token.id}`, headers: { origin, cookie, 'idempotency-key': randomUUID() } })
    let output = ''
    while (!output.includes('AUTHENTICATION_REQUIRED')) {
      const chunk = await reader.read()
      if (chunk.done) break
      output += new TextDecoder().decode(chunk.value)
    }
    expect(output).toContain('AUTHENTICATION_REQUIRED')
  } finally { controller.abort(); await reader.cancel().catch(() => {}) }
})

it('expires stored sync payloads while keeping deduplication metadata and live notes', async () => {
  const created = await note('Still owned live note')
  const old = new Date(Date.now() - 31 * 86_400_000)
  await database.db.updateTable('operation_receipts').set({ created_at: old }).execute()
  await database.db.updateTable('events').set({ created_at: old }).execute()
  await expireSyncPayloads(database.db)
  expect((await database.db.selectFrom('operation_receipts').selectAll().execute())[0]).toMatchObject({ result: null })
  expect(await database.db.selectFrom('events').selectAll().execute()).toEqual([])
  expect((await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })).statusCode).toBe(410)
  expect((await app.inject({ url: `/api/v1/notes/${created.id}`, headers: { cookie } })).json().title).toBe('Still owned live note')
})

it('scrubs payloads left by purges performed before the retention repair', async () => {
  const created = await note('R1 legacy purge fixture')
  await database.db.insertInto('retired_ids').values({ owner_id: accountId, id: created.id }).execute()
  await database.db.deleteFrom('notes').where('owner_id', '=', accountId).where('id', '=', created.id).execute()
  await reconcileRetiredNotes(database.db)
  expect(JSON.stringify(await database.db.selectFrom('operation_receipts').selectAll().execute())).not.toContain('R1 legacy purge fixture')
  expect(await database.db.selectFrom('events').selectAll().execute()).toEqual([])
  expect((await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: { cookie } })).statusCode).toBe(410)
})

it('starts and serves unrelated work while a file deletion is deferred, then recovers', async () => {
  const storageId = randomUUID()
  const path = join(config.mediaRoot, `${storageId}.bin`)
  await mkdir(path)
  await writeFile(join(config.mediaRoot, `${storageId}.thumb.webp.tmp`), 'temporary thumbnail')
  await database.db.insertInto('pending_file_deletions').values({ owner_id: accountId, storage_id: storageId }).execute()
  await cleanupOrphanedMedia(database.db, config.mediaRoot)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.addresses()[0]!
  if (typeof address === 'string') throw new Error('Expected TCP address')
  expect((await fetch(`http://${address.address}:${address.port}/ready`)).status).toBe(200)
  await note('Unrelated save while deletion is deferred')
  expect(await database.db.selectFrom('pending_file_deletions').selectAll().execute()).toHaveLength(1)
  await rm(path, { recursive: true })
  await writeFile(path, 'retryable bytes')
  await drainFileDeletions(database.db, config.mediaRoot)
  await expect(access(path)).rejects.toThrow()
  await expect(access(join(config.mediaRoot, `${storageId}.thumb.webp.tmp`))).rejects.toThrow()
  expect(await database.db.selectFrom('pending_file_deletions').selectAll().execute()).toEqual([])
})

it('preserves live note receipts that mention a retired ID and retains purge acknowledgement metadata', async () => {
  const retired = await note('Purge this resource')
  const live = await note(`Ordinary link /notes/${retired.id}`)
  const purgeKey = randomUUID()
  const headers = { origin, cookie, 'idempotency-key': purgeKey, 'if-match': '"1"' }
  const purged = await app.inject({ method: 'POST', url: `/api/v1/notes/${retired.id}/purge`, headers })
  const operationId = randomUUID()
  const input = { title: `Text mentions ${retired.id}`, content: { format: 'markdown', value: `[A link](https://example.test/notes/${retired.id})` } }
  const edited = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${live.id}`, headers: { origin, cookie, 'idempotency-key': operationId, 'if-match': '"1"' }, payload: input })
  expect(edited.statusCode).toBe(200)
  await reconcileRetiredNotes(database.db)
  await reconcileRetiredNotes(database.db)
  const retried = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${live.id}`, headers: { origin, cookie, 'idempotency-key': operationId, 'if-match': '"1"' }, payload: input })
  expect(retried.json()).toEqual(edited.json())
  const retriedPurge = await app.inject({ method: 'POST', url: `/api/v1/notes/${retired.id}/purge`, headers })
  expect(retriedPurge.json()).toEqual(purged.json())
  expect(await database.db.selectFrom('events').select('kind').where('kind', '=', 'note.purged').execute()).toHaveLength(1)
})

it('validates merged drawing references and retires legacy sole backgrounds while preserving shared ones', async () => {
  const image = randomUUID()
  await database.db.insertInto('attachments').values({ id: image, owner_id: accountId, storage_id: image, filename: 'background.png', kind: 'image', media_type: 'image/png', size: 5, state: 'ready', content_hash: 'synthetic' }).execute()
  const created = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: {
    type: 'text', title: 'Drawing', attachmentIds: [image], drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: image, strokes: [] }
  } })
  expect(created.statusCode).toBe(201)
  const invalid = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${created.json().id}`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' }, payload: { attachmentIds: [] } })
  expect(invalid.statusCode).toBe(422)
  // Simulate a persisted shape accepted by the old merged-state validator.
  await database.db.updateTable('notes').set({ attachment_ids: [] }).where('id', '=', created.json().id).execute()
  const shared = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { type: 'text', title: 'Shared background', attachmentIds: [image] } })
  const purge = (id: string) => app.inject({ method: 'POST', url: `/api/v1/notes/${id}/purge`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' } })
  expect((await purge(created.json().id)).statusCode).toBe(200)
  expect(await database.db.selectFrom('attachments').select('id').execute()).toEqual([{ id: image }])
  await database.db.updateTable('notes').set({ attachment_ids: [], drawing: JSON.stringify({ version: 1, width: 640, height: 480, backgroundAttachmentId: image, strokes: [] }) }).where('id', '=', shared.json().id).execute()
  expect((await purge(shared.json().id)).statusCode).toBe(200)
  expect(await database.db.selectFrom('attachments').selectAll().execute()).toEqual([])
})

it('projects current derived text after detach without leaking historical text or worker identity', async () => {
  const image = randomUUID()
  await database.db.insertInto('attachments').values({ id: image, owner_id: accountId, storage_id: image, filename: 'ocr.png', kind: 'image', media_type: 'image/png', size: 5, state: 'ready', content_hash: 'synthetic' }).execute()
  const created = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { type: 'text', title: 'Derived data', attachmentIds: [image] } })
  const noteId = created.json().id
  const requested = await app.inject({ method: 'POST', url: `/api/v1/attachments/${image}/jobs`, headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { kind: 'ocr', language: 'eng' } })
  expect(requested.statusCode).toBe(201)
  const job = await claimProcessingJob(database.db, 'synthetic-worker')
  expect(job).toBeTruthy()
  expect(await completeProcessingJob(database.db, job!, job!.lease_token!, 'R1 detached derived secret')).toBe(true)
  const edit = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${noteId}`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' }, payload: { title: 'Snapshot while attached' } })
  expect(edit.json().extractedText).toBe('R1 detached derived secret')
  const token = async (scopes: string[]) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { name: 'Projection', password, scopes, expiresAt: null } })
    return { authorization: `Bearer ${response.json().secret}` }
  }
  const notesOnly = await token(['notes:read'])
  const before = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: notesOnly })
  expect(before.body).toContain('R1 detached derived secret')
  const detach = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${noteId}`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"2"' }, payload: { attachmentIds: [] } })
  expect(detach.json().extractedText).toBe('')
  const replay = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: notesOnly })
  expect(replay.body).not.toContain('R1 detached derived secret')
  expect(replay.body).not.toContain(job!.lease_token!)
  expect(replay.body).not.toContain(job!.id)
  const snapshot = await app.inject({ url: '/api/v1/sync/bootstrap', headers: notesOnly })
  expect(snapshot.json().notes[0].extractedText).toBe('')
  const full = await app.inject({ url: '/api/v1/sync/changes?epoch=1&after=0', headers: await token(['notes:read', 'media:read']) })
  expect(full.body).toContain('R1 detached derived secret')
})

it('retires exclusive media and job payloads, keeps shared media, and retries interrupted file deletion', async () => {
  const exclusive = randomUUID()
  const shared = randomUUID()
  for (const id of [exclusive, shared]) {
    await database.db.insertInto('attachments').values({ id, owner_id: accountId, storage_id: id, filename: 'synthetic.png', kind: 'image', media_type: 'image/png', size: 5, state: 'ready', content_hash: 'synthetic' }).execute()
    await writeFile(join(config.mediaRoot, `${id}.bin`), 'bytes')
  }
  const make = async (attachmentIds: string[]) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: { type: 'text', title: 'Media note', attachmentIds } })
    expect(response.statusCode).toBe(201)
    return response.json()
  }
  const first = await make([exclusive, shared])
  await make([shared])
  await database.db.insertInto('processing_jobs').values({ owner_id: accountId, id: 'exclusive-job', attachment_id: exclusive, kind: 'ocr', language: 'eng', status: 'succeeded', result_text: 'R1 purged OCR fixture' }).execute()
  const job = await database.db.selectFrom('processing_jobs').selectAll().executeTakeFirstOrThrow()
  await database.db.insertInto('events').values({ owner_id: accountId, epoch: 1, cursor: 3, operation_id: 'exclusive-result', resource_type: 'processing_job', resource_id: job.id, kind: 'processing.completed', payload: JSON.stringify({ job: { attachmentId: exclusive, resultText: job.result_text } }) }).execute()
  await database.db.updateTable('owner_streams').set({ next_cursor: 4 }).where('owner_id', '=', accountId).execute()
  const purged = await app.inject({ method: 'POST', url: `/api/v1/notes/${first.id}/purge`, headers: { origin, cookie, 'idempotency-key': randomUUID(), 'if-match': '"1"' } })
  expect(purged.statusCode).toBe(200)
  expect(await database.db.selectFrom('attachments').select('id').execute()).toEqual([{ id: shared }])
  expect(await database.db.selectFrom('processing_jobs').selectAll().execute()).toEqual([])
  expect(JSON.stringify(await database.db.selectFrom('events').selectAll().execute())).not.toContain('R1 purged OCR fixture')
  expect((await app.inject({ url: `/api/v1/attachments/${exclusive}`, headers: { cookie } })).statusCode).toBe(404)
  // A failed unlink leaves its durable work item after the database commit.
  const path = join(config.mediaRoot, `${exclusive}.bin`)
  await rm(path)
  await mkdir(path)
  expect((await drainFileDeletions(database.db, config.mediaRoot)).deferred).toEqual([exclusive])
  expect(await database.db.selectFrom('pending_file_deletions').selectAll().execute()).toHaveLength(1)
  await rm(path, { recursive: true })
  await writeFile(path, 'leftover bytes after restart')
  await drainFileDeletions(database.db, config.mediaRoot)
  await expect(access(path)).rejects.toThrow()
  await expect(access(join(config.mediaRoot, `${shared}.bin`))).resolves.toBeUndefined()
  expect(await database.db.selectFrom('pending_file_deletions').selectAll().execute()).toHaveLength(0)
  // A broken deletion in another account must not break this account's request.
  const blocked = randomUUID()
  await mkdir(join(config.mediaRoot, `${blocked}.bin`))
  await database.db.insertInto('pending_file_deletions').values({ owner_id: 'another-owner', storage_id: blocked }).execute()
  const independent = randomUUID()
  await database.db.insertInto('attachments').values({ id: independent, owner_id: accountId, storage_id: independent, filename: 'independent.png', kind: 'image', media_type: 'image/png', size: 5, state: 'ready', content_hash: 'synthetic' }).execute()
  await writeFile(join(config.mediaRoot, `${independent}.bin`), 'bytes')
  const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${independent}`, headers: { origin, cookie, 'idempotency-key': randomUUID() } })
  expect(deleted.statusCode).toBe(200)
  await expect(access(join(config.mediaRoot, `${independent}.bin`))).rejects.toThrow()
  expect(await database.db.selectFrom('pending_file_deletions').select('storage_id').execute()).toEqual([{ storage_id: blocked }])
})

it('omits query values from enabled request logs', async () => {
  await app.close()
  let logs = ''
  const stream = new Writable({ write(chunk, _encoding, callback) { logs += String(chunk); callback() } })
  app = await buildApp({ db: database.db, config, logger: { stream } })
  await app.inject({ url: '/api/v1/search?q=R1-private-search-phrase', headers: { cookie } })
  expect(logs).not.toContain('R1-private-search-phrase')
  expect(logs).toContain('/api/v1/search')
})
