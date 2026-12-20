import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { createUpload, completeUpload, writeUploadContent, accountStorageBytes, retireUnusedAttachments } from './media'
import { importSourceKey } from './import-retention'
import { forgetResourcePayloads } from './retention'
import { Problem } from './problem'

export const importRetentionMs = 7 * 86_400_000

export async function fileDigest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function durableSource(path: string, destination: string, input?: Buffer) {
  const handle = await open(path, input ? 'w' : 'r+', 0o600)
  try {
    if (input) await handle.writeFile(input)
    await handle.sync()
  } finally { await handle.close() }
  if (path !== destination) await rename(path, destination)
  if (process.platform !== 'win32') {
    const directory = await open(dirname(destination), 'r')
    try { await directory.sync() } finally { await directory.close() }
  }
}

export async function stageImportSource(db: Kysely<Database>, ownerId: string, id: string, input: Buffer, mediaRoot: string, leaseToken?: string) {
  await mkdir(mediaRoot, { recursive: true })
  await db.transaction().execute(async (trx) => {
    const owner = await trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
    const job = await trx.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirstOrThrow()
    if (leaseToken) checkImportLease(job, leaseToken)
    if (job.source_state === 'deleted' || job.status === 'succeeded' || job.status === 'cancelled') return
    if (job.origin_epoch !== owner.sync_epoch) throw new Problem(409, 'STALE_EPOCH', 'The import belongs to another restore lineage.')
    const digest = createHash('sha256').update(input).digest('hex')
    if (job.archive_digest && job.archive_digest !== digest) throw new Problem(409, 'IMPORT_DIGEST_MISMATCH', 'The archive differs from the original import.')
    if (job.source_state === 'ready' && await fileDigest(join(mediaRoot, `${id}.import`)).catch(() => '') === digest) return
    const staged = join(mediaRoot, `${id}.import.upload`)
    await durableSource(staged, join(mediaRoot, `${id}.import`), input)
    await trx.updateTable('imports').set({ source_state: 'ready', archive_digest: digest, archive_size: input.length })
      .where('owner_id', '=', ownerId).where('id', '=', id).execute()
  })
}

function checkImportLease(job: { status: string; lease_token: string | null; lease_until: Date | null }, token: string) {
  if (job.status !== 'running' || job.lease_token !== token || !job.lease_until || job.lease_until <= new Date()) {
    throw new Problem(409, 'IMPORT_LEASE_LOST', 'The import is no longer owned by this processor.')
  }
}

export async function requireImportLease(db: Kysely<Database>, ownerId: string, id: string, token: string) {
  const owner = await db.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
  const job = await db.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirstOrThrow()
  checkImportLease(job, token)
  if (job.source_state !== 'ready') throw new Problem(409, 'IMPORT_LEASE_LOST', 'The import source is no longer available.')
  if (job.origin_epoch !== owner.sync_epoch) throw new Problem(409, 'IMPORT_LINEAGE_CHANGED', 'Review this retained import before retrying it in the restored server.')
  return job
}

export async function stageImportMedia(db: Kysely<Database>, ownerId: string, importId: string, token: string, epoch: string, key: string,
  content: Buffer, input: { filename: string; mediaType: string; kind: 'image' | 'drawing' | 'audio' }, mediaRoot: string,
  quota: number, operation: (value: string) => string) {
  const digest = createHash('sha256').update(content).digest('hex')
  const mediaKey = importSourceKey('media', key)
  const id = await db.transaction().execute(async (trx) => {
    await requireImportLease(trx, ownerId, importId, token)
    const existing = await trx.selectFrom('import_media').selectAll().where('owner_id', '=', ownerId).where('import_id', '=', importId).where('media_key', '=', mediaKey).executeTakeFirst()
    if (existing) {
      if (existing.content_hash !== digest) throw new Problem(409, 'IMPORT_DIGEST_MISMATCH', 'The staged media differs from the source.')
      return existing.attachment_id
    }
    // The mapping and reservation commit together. A missing mapping needs a new
    // reservation even when an older receipt has expired or was retained by purge.
    const staged = await createUpload(trx, ownerId, { ...input, size: content.length }, randomUUID(), mediaRoot, quota, { epoch })
    await trx.insertInto('import_media').values({ owner_id: ownerId, import_id: importId, media_key: mediaKey, attachment_id: staged.uploadId, content_hash: digest }).execute()
    await trx.updateTable('imports').set({ lease_until: new Date(Date.now() + 60_000) }).where('owner_id', '=', ownerId).where('id', '=', importId).execute()
    return staged.uploadId
  })
  const attachment = await db.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
  const ready = attachment.state === 'ready' && attachment.content_hash === digest && await fileDigest(join(mediaRoot, `${attachment.storage_id}.bin`)).catch(() => '') === digest
    && (attachment.kind === 'audio' || Boolean(await stat(join(mediaRoot, `${attachment.storage_id}.thumb.webp`)).catch(() => null)))
  if (!ready) {
    await db.transaction().execute(async (trx) => {
      await requireImportLease(trx, ownerId, importId, token)
      await trx.updateTable('attachments').set({ state: 'uploading', updated_at: new Date() }).where('owner_id', '=', ownerId).where('id', '=', id).execute()
      await writeUploadContent(trx, ownerId, id, content, mediaRoot, { epoch })
      await completeUpload(trx, ownerId, id, operation(`complete-${key}-${id}-${randomUUID()}`), mediaRoot, { epoch })
    })
  }
  // Finish the import's media barrier before any note can reference these files.
  for (const suffix of ['.bin', ...input.kind === 'audio' ? [] : ['.thumb.webp']]) {
    const handle = await open(join(mediaRoot, `${attachment.storage_id}${suffix}`), 'r+')
    try { await handle.sync() } finally { await handle.close() }
  }
  if (process.platform !== 'win32') {
    const directory = await open(mediaRoot, 'r')
    try { await directory.sync() } finally { await directory.close() }
  }
  return id
}

export async function cleanupImportStorage(db: Kysely<Database>, now = new Date(), only?: { ownerId: string; id: string }) {
  let query = db.selectFrom('imports').select(['owner_id', 'id'])
  if (only) query = query.where('owner_id', '=', only.ownerId).where('id', '=', only.id)
  const jobs = await query.execute()
  for (const job of jobs) await db.transaction().execute(async (trx) => {
    await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', job.owner_id).forUpdate().executeTakeFirstOrThrow()
    const row = await trx.selectFrom('imports').selectAll().where('owner_id', '=', job.owner_id).where('id', '=', job.id).forUpdate().executeTakeFirstOrThrow()
    if (row.source_state === 'deleted') return
    if (row.status === 'running' && row.lease_until && row.lease_until > now) return
    if (row.status !== 'succeeded' && row.source_delete_after > now) return
    const mapped = await trx.selectFrom('import_media').select('attachment_id').where('owner_id', '=', job.owner_id).where('import_id', '=', job.id).execute()
    await trx.deleteFrom('import_media').where('owner_id', '=', job.owner_id).where('import_id', '=', job.id).execute()
    const retired = await retireUnusedAttachments(trx, job.owner_id, mapped.map((item) => item.attachment_id))
    await forgetResourcePayloads(trx, job.owner_id, retired)
    await trx.insertInto('pending_file_deletions').values({ storage_id: job.id, owner_id: job.owner_id, kind: 'import' }).onConflict((oc) => oc.doNothing()).execute()
    await trx.updateTable('imports').set({ source_state: 'deleted', ...(row.status === 'succeeded' ? {} : { status: 'failed' as const, error: 'IMPORT_SOURCE_EXPIRED' }), lease_token: null, lease_until: null })
      .where('owner_id', '=', job.owner_id).where('id', '=', job.id).execute()
  })
}

export async function reserveImportQuota(db: Kysely<Database>, ownerId: string, bytes: number, quota: number) {
  if (await accountStorageBytes(db, ownerId) + bytes > quota) throw new Problem(413, 'MEDIA_QUOTA_EXCEEDED', 'The archive and retained media exceed the account storage quota.')
}

export async function recoverImportSources(db: Kysely<Database>, mediaRoot: string) {
  const jobs = await db.selectFrom('imports').select(['owner_id', 'id']).where('source_state', 'in', ['staging', 'legacy']).execute()
  for (const job of jobs) await db.transaction().execute(async (trx) => {
    const owner = await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', job.owner_id).forUpdate().executeTakeFirstOrThrow()
    const row = await trx.selectFrom('imports').selectAll().where('owner_id', '=', job.owner_id).where('id', '=', job.id).forUpdate().executeTakeFirstOrThrow()
    if (!['staging', 'legacy'].includes(row.source_state)) return
    for (const suffix of ['.import', '.import.upload']) {
      const path = join(mediaRoot, `${row.id}${suffix}`)
      const info = await stat(path).catch(() => null)
      if (!info?.isFile()) continue
      const digest = await fileDigest(path)
      if (row.archive_digest && (digest !== row.archive_digest || info.size !== Number(row.archive_size))) continue
      // These bytes already exist. Inventory them even above quota, so startup
      // and source deletion remain available. Only new reservations use quota.
      await durableSource(path, join(mediaRoot, `${row.id}.import`))
      await trx.updateTable('imports').set({ source_state: 'ready', archive_digest: digest, archive_size: info.size,
        origin_epoch: row.origin_epoch ?? owner.sync_epoch }).where('owner_id', '=', row.owner_id).where('id', '=', row.id).execute()
      return
    }
  })
}
