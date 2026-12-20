import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import sharp from 'sharp'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { cleanupImportStorage, recoverImportSources } from '../src/import-storage'
import { processImports, startImport } from '../src/import'
import { accountStorageBytes, drainFileDeletions } from '../src/media'
import { purgeExpiredNotes } from '../src/notes'
import { exportAccount } from '../src/export'
import { readArchive } from '../src/archive'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-r4-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let mediaRoot: string
let app: Awaited<ReturnType<typeof buildApp>>
let ownerId: string
let cookie: string
let png: Buffer
let operation = 0
const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-r4-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-media-r4', staticRoot: null
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const key = () => `r4-operation-${++operation}`

beforeAll(async () => {
  database = await createTestDatabase()
  mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r4-files-'))
  config.mediaRoot = mediaRoot
  png = await sharp({ create: { width: 3, height: 2, channels: 4, background: { r: 27, g: 91, b: 153, alpha: 1 } } }).png().toBuffer()
})

beforeEach(async () => {
  await app?.close()
  await rm(mediaRoot, { recursive: true, force: true })
  await mkdir(mediaRoot, { recursive: true })
  await sql`DROP TRIGGER IF EXISTS r4_fail_attachment_ready ON attachments`.execute(database.db)
  await sql`DROP FUNCTION IF EXISTS r4_fail_attachment_ready_fn()`.execute(database.db)
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  await createAccount(database.db, { username: 'r4-owner', displayName: 'R4 owner', password })
  ownerId = (await database.db.selectFrom('users').select('id').executeTakeFirstOrThrow()).id
  app = await buildApp({ db: database.db, config })
  await app.ready()
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'r4-owner', password } })
  const setCookie = login.headers['set-cookie']
  cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(';')[0]!
})

afterAll(async () => {
  await app?.close()
  await database?.stop()
  if (mediaRoot) await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function upload() {
  const created = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { filename: 'synthetic-r4.png', mediaType: 'image/png', kind: 'image', size: png.length } })
  expect(created.statusCode, created.body).toBe(201)
  const id = created.json().uploadId as string
  expect((await app.inject({ method: 'PUT', url: `/api/v1/uploads/${id}/content`, headers: { origin, cookie, 'content-type': 'image/png' }, payload: png })).statusCode).toBe(200)
  return id
}

describe('R4 durable file boundaries', () => {
  it.each([false, true])('retains generated-preview provenance through ordinary reuse, detach and receipt pruning (reuse first: %s)', async (reuseFirst) => {
    const preview = await upload(); const standalone = await upload()
    for (const id of [preview, standalone]) {
      expect((await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
      await database.db.updateTable('attachments').set({ kind: 'drawing' }).where('id', '=', id).execute()
    }
    const bytesBefore = new Map<string, string>()
    for (const id of [preview, standalone]) bytesBefore.set(id, hash((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).rawPayload))
    const create = async (title: string, explicit: boolean) => {
      const response = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() }, payload: {
        type: 'text', title, attachmentIds: [preview], ...(explicit ? { drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: null, previewAttachmentId: preview, strokes: [] } } : {})
      } })
      expect(response.statusCode, response.body).toBe(201); return response.json()
    }
    const earlyConsumer = reuseFirst ? await create('Ordinary reuse', false) : null
    const source = await create('Generated source', true)
    const ordinary = earlyConsumer ?? await create('Ordinary reuse', false)
    expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${source.id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })).statusCode).toBe(200)
    expect(hash((await app.inject({ url: `/api/v1/attachments/${preview}`, headers: { cookie } })).rawPayload)).toBe(bytesBefore.get(preview))
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/notes/${ordinary.id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { attachmentIds: [] } })).statusCode).toBe(200)
    await database.db.deleteFrom('events').execute(); await database.db.deleteFrom('operation_receipts').execute()
    await app.close(); app = await buildApp({ db: database.db, config }); await app.ready()
    expect(hash((await app.inject({ url: `/api/v1/attachments/${preview}`, headers: { cookie } })).rawPayload)).toBe(bytesBefore.get(preview))
    expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${ordinary.id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' } })).statusCode).toBe(200)
    await drainFileDeletions(database.db, mediaRoot)
    expect((await app.inject({ url: `/api/v1/attachments/${preview}`, headers: { cookie } })).statusCode).toBe(404)
    expect(await accountStorageBytes(database.db, ownerId)).toBe(png.length)
    const row = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', standalone).executeTakeFirstOrThrow()
    expect((await readdir(mediaRoot)).sort()).toEqual([`${row.storage_id}.bin`, `${row.storage_id}.thumb.webp`].sort())
    expect(hash((await app.inject({ url: `/api/v1/attachments/${standalone}`, headers: { cookie } })).rawPayload)).toBe(bytesBefore.get(standalone))
  })
  it('retires superseded previews after restart and receipt expiry, preserving other notes and standalone media', async () => {
    const ids: string[] = []
    for (let index = 0; index < 4; index++) {
      const id = await upload()
      expect((await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
      await database.db.updateTable('attachments').set({ kind: 'drawing' }).where('id', '=', id).execute()
      ids.push(id)
    }
    const [first, second, shared, standalone] = ids as [string, string, string, string]
    const drawing = (previewAttachmentId: string) => ({ version: 1, width: 640, height: 480, backgroundAttachmentId: null, previewAttachmentId, strokes: [] })
    const create = async (title: string, preview: string) => {
      const response = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() }, payload: { type: 'text', title, drawing: drawing(preview), attachmentIds: [preview] } })
      expect(response.statusCode, response.body).toBe(201); return response.json()
    }
    const original = await create('Replace then purge', first)
    for (const [index, id] of [second, shared].entries()) {
      const update = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${original.id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': `"${index + 1}"` }, payload: { drawing: drawing(id), attachmentIds: [id] } })
      expect(update.statusCode, update.body).toBe(200)
    }
    const other = await create('Shared retained history', second)
    const changed = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${other.id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { drawing: drawing(shared), attachmentIds: [shared] } })
    expect(changed.statusCode).toBe(200)
    const before = new Map<string, string>()
    for (const id of ids) before.set(id, hash((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).rawPayload))
    // Provenance must survive pruning every replay/receipt payload and rebuilding the app.
    await database.db.deleteFrom('events').execute()
    await database.db.deleteFrom('operation_receipts').execute()
    await app.close(); app = await buildApp({ db: database.db, config }); await app.ready()
    const purge = await app.inject({ method: 'POST', url: `/api/v1/notes/${original.id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"3"' } })
    expect(purge.statusCode, purge.body).toBe(200)
    await drainFileDeletions(database.db, mediaRoot)
    expect((await app.inject({ url: `/api/v1/attachments/${first}`, headers: { cookie } })).statusCode).toBe(404)
    for (const id of [second, shared, standalone]) {
      const response = await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })
      expect(response.statusCode).toBe(200); expect(hash(response.rawPayload)).toBe(before.get(id))
    }
    const final = await app.inject({ method: 'POST', url: `/api/v1/notes/${other.id}/trash`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"2"' } })
    expect(final.statusCode).toBe(200)
    await database.db.updateTable('notes').set({ trashed_at: new Date(Date.now() - 20 * 86_400_000) }).where('id', '=', other.id).execute()
    expect(await purgeExpiredNotes(database.db, 7)).toBe(1)
    await drainFileDeletions(database.db, mediaRoot)
    for (const id of [second, shared]) expect((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).statusCode).toBe(404)
    expect((await database.db.selectFrom('attachments').select('id').execute()).map((row) => row.id)).toEqual([standalone])
    expect(await accountStorageBytes(database.db, ownerId)).toBe(png.length)
    const row = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', standalone).executeTakeFirstOrThrow()
    expect((await readdir(mediaRoot)).sort()).toEqual([`${row.storage_id}.bin`, `${row.storage_id}.thumb.webp`].sort())
    const archive = await readArchive(await exportAccount(database.db, ownerId, mediaRoot, 'json'))
    expect(JSON.parse(archive.get('manifest.json')!.toString()).attachments.map((item: { id: string }) => item.id)).toEqual([standalone])
  })
  it('reconstructs upload completion after both renames and its ready-state transaction roll back', async () => {
    const id = await upload()
    const row = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', id).executeTakeFirstOrThrow()
    await sql`CREATE FUNCTION r4_fail_attachment_ready_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'ready' THEN RAISE EXCEPTION 'synthetic R4 failure'; END IF; RETURN NEW; END $$`.execute(database.db)
    await sql`CREATE TRIGGER r4_fail_attachment_ready BEFORE UPDATE ON attachments FOR EACH ROW EXECUTE FUNCTION r4_fail_attachment_ready_fn()`.execute(database.db)
    const failed = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(failed.statusCode).toBe(500)
    expect(await database.db.selectFrom('attachments').select('state').where('id', '=', id).executeTakeFirstOrThrow()).toMatchObject({ state: 'uploading' })
    expect(await readdir(mediaRoot)).toEqual(expect.arrayContaining([`${row.storage_id}.bin`, `${row.storage_id}.thumb.webp`]))

    await app.close()
    app = await buildApp({ db: database.db, config })
    await app.ready()
    await sql`DROP TRIGGER r4_fail_attachment_ready ON attachments`.execute(database.db)
    const retry = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(retry.statusCode, retry.body).toBe(200)
    const content = await readFile(join(mediaRoot, `${row.storage_id}.bin`))
    expect(hash(content)).toBe(hash(png))
    expect(await database.db.selectFrom('attachments').select('content_hash').where('id', '=', id).executeTakeFirstOrThrow()).toMatchObject({ content_hash: hash(png) })
    expect((await readdir(mediaRoot)).sort()).toEqual([`${row.storage_id}.bin`, `${row.storage_id}.thumb.webp`].sort())
  })

  it('retries committed media retirement after unlink failure and preserves shared live media bytes', async () => {
    const first = await upload()
    const second = await upload()
    for (const id of [first, second]) expect((await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
    const firstRow = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', first).executeTakeFirstOrThrow()
    const secondRow = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', second).executeTakeFirstOrThrow()
    const note = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() }, payload: { type: 'text', title: 'Shared R4', attachmentIds: [second] } })
    expect(note.statusCode).toBe(201)
    const liveBefore = new Map<string, string>()
    for (const suffix of ['.bin', '.thumb.webp']) liveBefore.set(suffix, hash(await readFile(join(mediaRoot, `${secondRow.storage_id}${suffix}`))))
    await rm(join(mediaRoot, `${firstRow.storage_id}.bin`))
    await mkdir(join(mediaRoot, `${firstRow.storage_id}.bin`))
    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${first}`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(removed.statusCode).toBe(200)
    expect(await database.db.selectFrom('attachments').select('id').where('id', '=', first).execute()).toEqual([])
    expect(await database.db.selectFrom('pending_file_deletions').select('storage_id').where('storage_id', '=', firstRow.storage_id).execute()).toEqual([{ storage_id: firstRow.storage_id }])
    await expect(access(join(mediaRoot, `${firstRow.storage_id}.bin`))).resolves.toBeUndefined()

    await app.close()
    app = await buildApp({ db: database.db, config })
    await app.ready()
    await rm(join(mediaRoot, `${firstRow.storage_id}.bin`), { recursive: true, force: true })
    for (const suffix of ['.bin', '.thumb.webp']) await writeFile(join(mediaRoot, `${firstRow.storage_id}${suffix}`), `synthetic leftover${suffix}`)
    await drainFileDeletions(database.db, mediaRoot)
    expect(await database.db.selectFrom('pending_file_deletions').select('storage_id').where('storage_id', '=', firstRow.storage_id).execute()).toEqual([])
    expect(await database.db.selectFrom('attachments').select('id').where('id', '=', second).execute()).toEqual([{ id: second }])
    for (const suffix of ['.bin', '.thumb.webp']) {
      await expect(access(join(mediaRoot, `${firstRow.storage_id}${suffix}`))).rejects.toThrow()
      expect(hash(await readFile(join(mediaRoot, `${secondRow.storage_id}${suffix}`)))).toBe(liveBefore.get(suffix))
    }
    expect(await readdir(mediaRoot)).toEqual(expect.arrayContaining([`${secondRow.storage_id}.bin`, `${secondRow.storage_id}.thumb.webp`]))
  })

  it('recovers staged import source, reuses mapped media across retry, and expires into durable deletion', async () => {
    const attachmentId = randomUUID()
    const archive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({
      format: 'openkeep-export', version: 2,
      notes: [{ id: randomUUID(), type: 'text', title: 'R4 import', document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } }, attachmentIds: [attachmentId] }],
      attachments: [{ id: attachmentId, filename: 'r4.png', mediaType: 'image/png', kind: 'image', size: png.length, path: 'media/r4.png', sha256: hash(png) }]
    })), 'media/r4.png': png }))
    const epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()).sync_epoch
    const started = await startImport(database.db, ownerId, 'openkeep', archive, mediaRoot, false, { operationId: 'r4-import', epoch })
    expect(await processImports(database.db, mediaRoot, { afterMediaStaged: async () => { throw new Error('synthetic interruption after staging') } })).toBe(1)
    const mapping = await database.db.selectFrom('import_media').selectAll().where('import_id', '=', started.id).executeTakeFirstOrThrow()
    const stagedAttachment = await database.db.selectFrom('attachments').selectAll().where('id', '=', mapping.attachment_id).executeTakeFirstOrThrow()
    const mediaPath = join(mediaRoot, `${stagedAttachment.storage_id}.bin`)
    expect(hash(await readFile(mediaPath))).toBe(hash(png))
    expect(await accountStorageBytes(database.db, ownerId)).toBe(archive.length + png.length)
    expect(Number((await database.db.selectFrom('imports').select('archive_size').where('id', '=', started.id).executeTakeFirstOrThrow()).archive_size)).toBe(archive.length)

    await database.db.updateTable('imports').set({ source_state: 'staging' }).where('id', '=', started.id).execute()
    await rm(join(mediaRoot, `${started.id}.import`))
    await writeFile(join(mediaRoot, `${started.id}.import.upload`), archive)
    await app.close()
    app = await buildApp({ db: database.db, config })
    await app.ready()
    await recoverImportSources(database.db, mediaRoot)
    expect(hash(await readFile(join(mediaRoot, `${started.id}.import`)))).toBe(hash(archive))
    expect(await database.db.selectFrom('import_media').select('attachment_id').where('import_id', '=', started.id).execute()).toEqual([{ attachment_id: mapping.attachment_id }])
    expect(await database.db.selectFrom('attachments').select('id').where('id', '=', mapping.attachment_id).execute()).toHaveLength(1)

    await database.db.updateTable('imports').set({ status: 'failed', lease_token: null, lease_until: null, source_delete_after: new Date(0) }).where('id', '=', started.id).execute()
    await cleanupImportStorage(database.db, new Date(), { ownerId, id: started.id })
    const pending = await database.db.selectFrom('pending_file_deletions').select(['storage_id', 'kind']).execute()
    expect(pending).toEqual(expect.arrayContaining([{ storage_id: started.id, kind: 'import' }, { storage_id: stagedAttachment.storage_id, kind: 'media' }]))
    await app.close()
    app = await buildApp({ db: database.db, config })
    await app.ready()
    await drainFileDeletions(database.db, mediaRoot)
    expect(await database.db.selectFrom('pending_file_deletions').selectAll().execute()).toEqual([])
    expect(await readdir(mediaRoot)).toEqual([])
    expect(await database.db.selectFrom('import_media').selectAll().where('import_id', '=', started.id).execute()).toEqual([])
    expect(Number((await database.db.selectFrom('imports').select('archive_size').where('id', '=', started.id).executeTakeFirstOrThrow()).archive_size)).toBe(archive.length)
    expect(await accountStorageBytes(database.db, ownerId)).toBe(0)
  })
})
