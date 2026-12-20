import { validSignature } from './media-signature'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { FastifyReply } from 'fastify'
import sharp from 'sharp'
import { sql, type Kysely, type SqlBool } from 'kysely'
import type { Database } from '@openkeep/db'
import type { DrawingDocument } from '@openkeep/content'
import { Problem } from './problem'
import { commitWithReceipt, requireOperationLineage, withinWriteTransaction, type MutationSyncOptions } from './sync'
import { forgetResourcePayloads, type ResourceReference } from './retention'

const probe = promisify(execFile)

export async function accountStorageBytes(db: Kysely<Database>, ownerId: string) {
  const media = await db.selectFrom('attachments').select((eb) => eb.fn.sum<number>('size').as('bytes')).where('owner_id', '=', ownerId).executeTakeFirst()
  const imports = await db.selectFrom('imports').select((eb) => eb.fn.sum<string>('archive_size').as('bytes')).where('owner_id', '=', ownerId).where('source_state', '!=', 'deleted').executeTakeFirst()
  return Number(media?.bytes ?? 0) + Number(imports?.bytes ?? 0)
}

const types: Record<string, { mediaTypes: string[]; maxSize: number }> = {
  image: { mediaTypes: ['image/png', 'image/jpeg', 'image/webp'], maxSize: 10_485_760 },
  drawing: { mediaTypes: ['image/png'], maxSize: 10_485_760 },
  audio: { mediaTypes: ['audio/webm', 'audio/ogg', 'audio/mp4', 'video/webm', 'video/mp4'], maxSize: 52_428_800 }
}

function toAttachment(row: { id: string; filename: string; media_type: string; kind: 'image' | 'drawing' | 'audio'; size: number; state: 'staged' | 'uploading' | 'ready' | 'failed'; created_at: Date }) {
  return {
    id: row.id, filename: row.filename, mediaType: row.media_type, kind: row.kind,
    size: row.size, state: row.state, createdAt: row.created_at.toISOString()
  }
}

function paths(root: string, storageId: string) {
  return {
    staged: resolve(root, `${storageId}.upload`),
    content: resolve(root, `${storageId}.bin`),
    thumbnail: resolve(root, `${storageId}.thumb.webp`),
    temporaryThumbnail: resolve(root, `${storageId}.thumb.webp.tmp`)
  }
}


let fallbackFfprobePath: string | undefined

async function getFfprobeBinary(): Promise<string> {
  const configured = process.env.PINLEA_FFPROBE_PATH || process.env.OPENKEEP_FFPROBE_PATH
  if (configured) return configured
  if (!fallbackFfprobePath) {
    const mod = await import('@ffprobe-installer/ffprobe')
    fallbackFfprobePath = mod.default.path
  }
  return fallbackFfprobePath
}

async function hasAudioStream(path: string) {
  try {
    const ffprobeBinary = await getFfprobeBinary()
    const { stdout } = await probe(ffprobeBinary, [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'json', path
    ], { timeout: 10_000, maxBuffer: 1_048_576 })
    const result = JSON.parse(stdout) as { streams?: unknown[] }
    return Array.isArray(result.streams) && result.streams.length > 0
  } catch {
    return false
  }
}

export async function createUpload(db: Kysely<Database>, ownerId: string, input: { filename: string; mediaType: string; kind: 'image' | 'drawing' | 'audio'; size: number }, operationId: string, mediaRoot: string, quota = 2_147_483_648, options: MutationSyncOptions = {}) {
  const policy = types[input.kind]
  if (!policy || !policy.mediaTypes.includes(input.mediaType)) throw new Problem(415, 'UNSUPPORTED_MEDIA', 'This media type is not supported.')
  if (input.size > policy.maxSize) throw new Problem(413, 'MEDIA_TOO_LARGE', `${input.kind} uploads are limited to ${policy.maxSize} bytes.`)
  await mkdir(mediaRoot, { recursive: true })
  const id = randomUUID()
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/uploads', payload: input,
    write: async (trx) => {
      await trx.selectFrom('users').select('id').where('id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
      if (await accountStorageBytes(trx, ownerId) + input.size > quota) throw new Problem(413, 'MEDIA_QUOTA_EXCEEDED', 'The account storage quota would be exceeded. Remove unused media or retained import files and try again.')
      const storageId = randomUUID()
      await trx.insertInto('attachments').values({
        owner_id: ownerId, id, storage_id: storageId, filename: input.filename,
        media_type: input.mediaType, kind: input.kind, size: input.size, state: 'staged'
      }).returningAll().executeTakeFirstOrThrow()
      return {
        result: { uploadId: id }, resourceType: 'media', resourceId: id,
        kind: 'media.staged', eventPayload: { id, state: 'staged' }
      }
    }
  })
}

export async function writeUploadContent(db: Kysely<Database>, ownerId: string, id: string, content: Buffer, mediaRoot: string, options: MutationSyncOptions = {}) {
  return withinWriteTransaction(db, async (trx) => {
    const owner = await trx.selectFrom('owner_streams').select(['sync_epoch', 'lineage_started_at']).where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
    requireOperationLineage(owner, options)
    const attachment = await trx.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
    if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The upload was not found.')
    if (attachment.size !== content.length) throw new Problem(400, 'MEDIA_SIZE_MISMATCH', 'The uploaded byte count does not match the staged upload.')
    if (attachment.state === 'ready') return { id, state: 'uploading' as const }
    if (!['staged', 'uploading', 'failed'].includes(attachment.state)) throw new Problem(409, 'UPLOAD_NOT_WRITABLE', 'The upload cannot accept content.')
    await mkdir(mediaRoot, { recursive: true })
    await writeFile(paths(mediaRoot, attachment.storage_id).staged, content)
    const updated = await trx.updateTable('attachments').set({ state: 'uploading', updated_at: new Date() }).where('id', '=', id).where('owner_id', '=', ownerId).executeTakeFirst()
    if (updated.numUpdatedRows !== 1n) throw new Problem(409, 'UPLOAD_NOT_WRITABLE', 'The upload changed while content was being written. Retry the upload.')
    return { id, state: 'uploading' as const }
  })
}

export async function completeUpload(db: Kysely<Database>, ownerId: string, id: string, operationId: string, mediaRoot: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/uploads/complete', payload: { id },
    write: async (trx) => {
      const attachment = await trx.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The upload was not found.')
      if (attachment.state === 'ready') {
        return { result: toAttachment(attachment), resourceType: 'media', resourceId: id, kind: 'media.ready', eventPayload: toAttachment(attachment) }
      }
      if (!['uploading', 'failed'].includes(attachment.state)) throw new Problem(409, 'UPLOAD_NOT_READY', 'Upload content before completing the upload.')
      const file = paths(mediaRoot, attachment.storage_id)
      let hasStagedContent = true
      const content = await readFile(file.staged).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        hasStagedContent = false
        return readFile(file.content).catch(() => { throw new Problem(409, 'UPLOAD_CONTENT_MISSING', 'The staged file is missing. Retry the content upload.') })
      })
      if (content.length !== attachment.size || !validSignature(attachment.kind, attachment.media_type, content)) {
        throw new Problem(422, 'INVALID_MEDIA_CONTENT', 'The file content does not match its declared type.')
      }
      if (attachment.kind === 'audio' && !await hasAudioStream(hasStagedContent ? file.staged : file.content)) {
        throw new Problem(422, 'INVALID_MEDIA_CONTENT', 'The file does not contain a valid audio stream.')
      }
      if (['image', 'drawing'].includes(attachment.kind)) {
        try {
          await sharp(content, { limitInputPixels: 40_000_000 }).resize({ width: 640, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(`${file.thumbnail}.tmp`)
        } catch {
          await unlink(`${file.thumbnail}.tmp`).catch(() => {})
          throw new Problem(422, 'INVALID_MEDIA_CONTENT', 'The image file is corrupted or cannot be decoded.')
        }
        await rename(`${file.thumbnail}.tmp`, file.thumbnail)
      }
      if (hasStagedContent) await rename(file.staged, file.content)
      const hash = createHash('sha256').update(content).digest('hex')
      const updated = await trx.updateTable('attachments').set({
        state: 'ready', content_hash: hash, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return {
        result: toAttachment(updated), resourceType: 'media', resourceId: id,
        kind: 'media.ready', eventPayload: toAttachment(updated)
      }
    }
  })
}

export async function validateAttachments(db: Kysely<Database>, ownerId: string, ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new Problem(422, 'INVALID_ATTACHMENTS', 'Attachment IDs must be unique.')
  if (!ids.length) return
  const count = await db.selectFrom('attachments').select((eb) => eb.fn.countAll<number>().as('count'))
    .where('owner_id', '=', ownerId).where('id', 'in', ids).where('state', '=', 'ready').executeTakeFirstOrThrow()
  if (Number(count.count) !== ids.length) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'One or more attachments are unavailable.')
}

export async function validateDrawingBackground(db: Kysely<Database>, ownerId: string, attachmentId: string, attachmentIds: string[]) {
  if (!attachmentIds.includes(attachmentId)) throw new Problem(422, 'INVALID_DRAWING_BACKGROUND', 'The drawing background must be attached to the note.')
  const attachment = await db.selectFrom('attachments').select('id').where('owner_id', '=', ownerId)
    .where('id', '=', attachmentId).where('kind', '=', 'image').where('state', '=', 'ready').executeTakeFirst()
  if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The drawing background image was not found.')
}

export async function validateDrawingAttachments(db: Kysely<Database>, ownerId: string, drawing: DrawingDocument, attachmentIds: string[]) {
  if (drawing.backgroundAttachmentId) await validateDrawingBackground(db, ownerId, drawing.backgroundAttachmentId, attachmentIds)
  if (!drawing.previewAttachmentId) return
  if (!attachmentIds.includes(drawing.previewAttachmentId)) throw new Problem(422, 'INVALID_DRAWING_PREVIEW', 'The drawing preview must be attached to the note.')
  const preview = await db.selectFrom('attachments').select('id').where('owner_id', '=', ownerId).where('id', '=', drawing.previewAttachmentId)
    .where('kind', '=', 'drawing').where('state', '=', 'ready').executeTakeFirst()
  if (!preview) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The drawing preview was not found.')
}

export async function validateAudioAttachment(db: Kysely<Database>, ownerId: string, attachmentId: string) {
  const attachment = await db.selectFrom('attachments').select('id').where('owner_id', '=', ownerId)
    .where('id', '=', attachmentId).where('kind', '=', 'audio').where('state', '=', 'ready').executeTakeFirst()
  if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The audio attachment was not found.')
}

export async function attachmentForDownload(db: Kysely<Database>, ownerId: string, id: string, mediaRoot: string, thumbnail = false) {
  const attachment = await db.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).where('state', '=', 'ready').executeTakeFirst()
  if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The attachment was not found.')
  if (thumbnail && attachment.kind === 'audio') throw new Problem(404, 'THUMBNAIL_NOT_FOUND', 'Audio has no thumbnail.')
  return { attachment, path: paths(mediaRoot, attachment.storage_id)[thumbnail ? 'thumbnail' : 'content'] }
}

export async function attachmentMetadata(db: Kysely<Database>, ownerId: string, id: string) {
  const attachment = await db.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).where('state', '=', 'ready').executeTakeFirst()
  if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The attachment was not found.')
  return toAttachment(attachment)
}

export function parseRange(header: string | undefined, size: number) {
  if (!header) return null
  const match = /^bytes=(\d+)-(\d*)$/.exec(header)
  if (!match) throw new Problem(416, 'INVALID_RANGE', 'The requested byte range is invalid.')
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (start > end || start >= size) throw new Problem(416, 'INVALID_RANGE', 'The requested byte range is outside the file.')
  return { start, end }
}

async function attachmentInUse(db: Kysely<Database>, ownerId: string, id: string) {
  const retained = await db.selectFrom('drawing_previews').select('attachment_id').where('owner_id', '=', ownerId).where('attachment_id', '=', id).executeTakeFirst()
  if (retained) return retained
  return db.selectFrom('notes').select('id').where('owner_id', '=', ownerId).where((eb) => eb.or([
    sql<SqlBool>`attachment_ids @> ARRAY[${id}]::text[]`,
    eb('audio_attachment_id', '=', id),
    sql<SqlBool>`drawing->>'backgroundAttachmentId' = ${id}`,
    sql<SqlBool>`drawing->>'previewAttachmentId' = ${id}`
  ])).executeTakeFirst()
}

export async function retireUnusedAttachments(db: Kysely<Database>, ownerId: string, ids: string[]) {
  const retired: ResourceReference[] = []
  for (const id of ids) {
    if (await attachmentInUse(db, ownerId, id)) continue
    const attachment = await db.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
    if (!attachment) continue
    const jobs = await db.selectFrom('processing_jobs').select('id').where('owner_id', '=', ownerId).where('attachment_id', '=', id).execute()
    await db.insertInto('pending_file_deletions').values({ owner_id: ownerId, storage_id: attachment.storage_id }).onConflict((oc) => oc.doNothing()).execute()
    await db.deleteFrom('attachments').where('owner_id', '=', ownerId).where('id', '=', id).execute()
    retired.push({ type: 'media', id }, ...jobs.map((job) => ({ type: 'processing_job' as const, id: job.id })))
  }
  return retired
}

export async function drainFileDeletions(db: Kysely<Database>, mediaRoot: string, storageId?: string) {
  let query = db.selectFrom('pending_file_deletions').selectAll()
  if (storageId) query = query.where('storage_id', '=', storageId)
  const pending = await query.execute()
  const deferred: string[] = []
  for (const item of pending) {
    try {
      const files = item.kind === 'import' ? [resolve(mediaRoot, `${item.storage_id}.import`), resolve(mediaRoot, `${item.storage_id}.import.upload`)] : Object.values(paths(mediaRoot, item.storage_id))
      for (const path of files) {
        await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      }
    } catch {
      deferred.push(item.storage_id)
      continue
    }
    await db.deleteFrom('pending_file_deletions').where('storage_id', '=', item.storage_id).execute()
  }
  return { deferred }
}

export async function cleanupOrphanedMedia(db: Kysely<Database>, mediaRoot: string, olderThan = new Date(Date.now() - 24 * 60 * 60 * 1000)) {
  const candidates = await db.selectFrom('attachments').select(['id', 'owner_id']).where('state', '!=', 'ready').where('updated_at', '<', olderThan).execute()
  let removed = 0
  for (const candidate of candidates) {
    const storageId = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', candidate.owner_id).forUpdate().executeTakeFirstOrThrow()
      const attachment = await trx.selectFrom('attachments').selectAll().where('owner_id', '=', candidate.owner_id).where('id', '=', candidate.id).forUpdate().executeTakeFirst()
      if (!attachment || attachment.updated_at >= olderThan || await attachmentInUse(trx, candidate.owner_id, candidate.id)) return null
      const retired = await retireUnusedAttachments(trx, candidate.owner_id, [candidate.id])
      await forgetResourcePayloads(trx, candidate.owner_id, retired)
      return attachment.storage_id
    })
    if (!storageId) continue
    removed += 1
  }
  await drainFileDeletions(db, mediaRoot)
  return removed
}

export async function deleteAttachment(db: Kysely<Database>, ownerId: string, id: string, operationId: string, mediaRoot: string, options: MutationSyncOptions = {}) {
  let storageId: string | undefined
  const result = await commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/attachments/delete', payload: { id },
    write: async (trx) => {
      const attachment = await trx.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!attachment) throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The attachment was not found.')
      storageId = attachment.storage_id
      const used = await attachmentInUse(trx, ownerId, id)
      if (used) throw new Problem(409, 'ATTACHMENT_IN_USE', 'Remove the attachment from notes before deleting it.')
      const retired = await retireUnusedAttachments(trx, ownerId, [id])
      await forgetResourcePayloads(trx, ownerId, retired)
      return { result: { id, deleted: true as const }, resourceType: 'media', resourceId: id, kind: 'media.deleted', eventPayload: { id, deleted: true } }
    }
  })
  if (storageId) await drainFileDeletions(db, mediaRoot, storageId)
  return result
}

export function streamAttachment(reply: FastifyReply, mediaType: string, filename: string, path: string, size: number, range?: { start: number; end: number } | null) {
  reply.header('content-type', mediaType)
  reply.header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`)
  reply.header('accept-ranges', 'bytes')
  if (range) {
    reply.code(206)
    reply.header('content-range', `bytes ${range.start}-${range.end}/${size}`)
    reply.header('content-length', range.end - range.start + 1)
    return reply.send(createReadStream(path, { start: range.start, end: range.end }))
  }
  reply.header('content-length', size)
  return reply.send(createReadStream(path))
}
