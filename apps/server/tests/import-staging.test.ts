import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import sharp from 'sharp'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { startImport, processImports, retryImport, discardImportSource } from '../src/import'
import { accountStorageBytes } from '../src/media'
import { cleanupImportStorage, recoverImportSources } from '../src/import-storage'

let database: Awaited<ReturnType<typeof createTestDatabase>>
let mediaRoot: string
let ownerId: string
let otherOwnerId: string
let png: Buffer
let epoch: string

beforeAll(async () => {
  database = await createTestDatabase()
  mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-import-staging-'))
  png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 25, g: 85, b: 145, alpha: 1 } } }).png().toBuffer()
})

beforeEach(async () => {
  await rm(mediaRoot, { recursive: true, force: true })
  await mkdir(mediaRoot, { recursive: true })
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  await createAccount(database.db, { username: 'staging-owner', displayName: 'Staging owner', password: 'synthetic-password' })
  await createAccount(database.db, { username: 'staging-other', displayName: 'Staging other', password: 'synthetic-password' })
  const owners = await database.db.selectFrom('users').select(['id', 'username']).execute()
  ownerId = owners.find((user) => user.username === 'staging-owner')!.id
  otherOwnerId = owners.find((user) => user.username === 'staging-other')!.id
  epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()).sync_epoch
})

afterAll(async () => {
  await database?.stop()
  if (mediaRoot) await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function takeoutArchive(title: string) {
  return Buffer.from(zipSync({ [`Takeout/Keep/${title}.html`]: strToU8(`<html><head><title>${title}</title></head><body>Synthetic import</body></html>`) }))
}

function mediaArchive(title: string) {
  const attachmentId = randomUUID()
  const contentHash = createHash('sha256').update(png).digest('hex')
  const mediaPath = `media/${attachmentId}.bin`
  const noteId = randomUUID()
  const manifest = {
    format: 'openkeep-export', version: 2, representation: 'json', exportedAt: '2026-11-16T00:00:00.000Z',
    notes: [{
      id: noteId, type: 'text', title, document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synthetic media import' }] }] } },
      color: 'neutral', attachmentIds: [attachmentId]
    }],
    labels: [], reminders: [], revisions: [],
    attachments: [{ id: attachmentId, filename: 'synthetic.png', mediaType: 'image/png', kind: 'image', size: png.length, path: mediaPath, sha256: contentHash }]
  }
  return Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), [mediaPath]: png }))
}

async function failedAfterMediaStaging(owner: string, title: string, operationId: string) {
  const archive = mediaArchive(title)
  const started = await startImport(database.db, owner, 'openkeep', archive, mediaRoot, false, { operationId, epoch, acceptWarnings: true })
  expect(await processImports(database.db, mediaRoot, { afterMediaStaged: async () => { throw new Error('synthetic interruption after media staging') } })).toBe(1)
  const row = await database.db.selectFrom('imports').select(['status', 'archive_size', 'source_state']).where('owner_id', '=', owner).where('id', '=', started.id).executeTakeFirstOrThrow()
  expect(row).toMatchObject({ status: 'failed', source_state: 'ready' })
  expect(Number(row.archive_size)).toBe(archive.length)
  const mapping = await database.db.selectFrom('import_media').selectAll().where('owner_id', '=', owner).where('import_id', '=', started.id).executeTakeFirstOrThrow()
  const attachment = await database.db.selectFrom('attachments').selectAll().where('owner_id', '=', owner).where('id', '=', mapping.attachment_id).executeTakeFirstOrThrow()
  return { archive, started, mapping, attachment }
}

describe('durable import staging', () => {
  it('reuses an import operation for the same bytes, conflicts on changed bytes, and isolates owners', async () => {
    const archive = takeoutArchive('Idempotent source')
    const options = { operationId: 'same-import-operation', epoch }
    const first = await startImport(database.db, ownerId, 'takeout', archive, mediaRoot, false, options)
    const retry = await startImport(database.db, ownerId, 'takeout', archive, mediaRoot, false, options)
    expect(retry.id).toBe(first.id)
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', ownerId).execute()).toHaveLength(1)
    await expect(startImport(database.db, ownerId, 'takeout', takeoutArchive('Changed source'), mediaRoot, false, options))
      .rejects.toMatchObject({ code: 'OPERATION_CONFLICT' })

    const other = await startImport(database.db, otherOwnerId, 'takeout', archive, mediaRoot, false, options)
    expect(other.id).not.toBe(first.id)
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', otherOwnerId).execute()).toHaveLength(1)
  })

  it('rejects a stale sync epoch before staging the archive', async () => {
    await expect(startImport(database.db, ownerId, 'takeout', takeoutArchive('Stale source'), mediaRoot, false, {
      operationId: 'stale-epoch-import', epoch: `${epoch}-stale`
    })).rejects.toMatchObject({ code: 'STALE_EPOCH' })
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', ownerId).execute()).toHaveLength(0)
  })

  it('recovers an upload file left before the final source rename', async () => {
    const archive = takeoutArchive('Recover staged source')
    const started = await startImport(database.db, ownerId, 'takeout', archive, mediaRoot, false, {
      operationId: 'recover-source-upload', epoch
    })
    await database.db.updateTable('imports').set({ source_state: 'staging' }).where('owner_id', '=', ownerId).where('id', '=', started.id).execute()
    await rename(join(mediaRoot, `${started.id}.import`), join(mediaRoot, `${started.id}.import.upload`))

    expect(await recoverImportSources(database.db, mediaRoot)).toBeUndefined()
    const row = await database.db.selectFrom('imports').select(['source_state', 'archive_digest', 'archive_size']).where('owner_id', '=', ownerId).where('id', '=', started.id).executeTakeFirstOrThrow()
    expect(row).toMatchObject({ source_state: 'ready', archive_digest: createHash('sha256').update(archive).digest('hex') })
    expect(Number(row.archive_size)).toBe(archive.length)
    expect(await readFile(join(mediaRoot, `${started.id}.import`))).toEqual(archive)
  })

  it('retries staged media with the same attachment and accounts for archive plus media quota', async () => {
    const { archive, started, mapping } = await failedAfterMediaStaging(ownerId, 'Retry same media', 'retry-same-media')
    const stagedBytes = await accountStorageBytes(database.db, ownerId)
    expect(stagedBytes).toBe(archive.length + png.length)
    await retryImport(database.db, ownerId, started.id, 'retry-same-media-operation', mediaRoot, { epoch })
    await expect.poll(() => database.db.selectFrom('imports').select(['status', 'source_state'])
      .where('owner_id', '=', ownerId).where('id', '=', started.id).executeTakeFirstOrThrow()
    ).toEqual({ status: 'succeeded', source_state: 'deleted' })
    const note = await database.db.selectFrom('notes').select('attachment_ids').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
    expect(note.attachment_ids).toContain(mapping.attachment_id)
    expect(await database.db.selectFrom('attachments').select('id').where('owner_id', '=', ownerId).execute()).toHaveLength(1)
    expect(await database.db.selectFrom('import_media').select('attachment_id').where('owner_id', '=', ownerId).where('import_id', '=', started.id).execute()).toHaveLength(0)
  })

  it('queues source and unused media deletion on discard and source expiry', async () => {
    const discarded = await failedAfterMediaStaging(ownerId, 'Discard staged media', 'discard-staged-media')
    await discardImportSource(database.db, ownerId, discarded.started.id, 'discard-source-operation', { epoch })
    const discardDeletions = await database.db.selectFrom('pending_file_deletions').select(['storage_id', 'kind']).execute()
    expect(discardDeletions).toContainEqual({ storage_id: discarded.started.id, kind: 'import' })
    expect(discardDeletions).toContainEqual({ storage_id: discarded.attachment.storage_id, kind: 'media' })
    expect(await database.db.selectFrom('import_media').select('attachment_id').where('owner_id', '=', ownerId).where('import_id', '=', discarded.started.id).execute()).toHaveLength(0)

    const expired = await failedAfterMediaStaging(ownerId, 'Expire staged media', 'expire-staged-media')
    await database.db.updateTable('imports').set({ source_delete_after: new Date(0) }).where('owner_id', '=', ownerId).where('id', '=', expired.started.id).execute()
    await cleanupImportStorage(database.db, new Date(), { ownerId, id: expired.started.id })
    const expiryDeletions = await database.db.selectFrom('pending_file_deletions').select(['storage_id', 'kind']).execute()
    expect(expiryDeletions).toContainEqual({ storage_id: expired.started.id, kind: 'import' })
    expect(expiryDeletions).toContainEqual({ storage_id: expired.attachment.storage_id, kind: 'media' })
    expect(await database.db.selectFrom('attachments').select('id').where('owner_id', '=', ownerId).where('id', '=', expired.attachment.id).execute()).toHaveLength(0)
  })
})
