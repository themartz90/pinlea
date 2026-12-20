import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { presentJob } from '@openkeep/processing'
import { Problem } from './problem'
import { commitWithReceipt, type MutationSyncOptions } from './sync'

export async function createProcessingJob(db: Kysely<Database>, ownerId: string, attachmentId: string, input: { kind: 'ocr' | 'transcription'; language: 'eng' | 'ces' }, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/attachments/jobs', payload: { attachmentId, ...input },
    write: async (trx) => {
      const media = await trx.selectFrom('attachments').select(['id', 'kind', 'state']).where('owner_id', '=', ownerId).where('id', '=', attachmentId).executeTakeFirst()
      if (!media || media.state !== 'ready') throw new Problem(404, 'ATTACHMENT_NOT_FOUND', 'The attachment was not found.')
      if (input.kind === 'ocr' && !['image', 'drawing'].includes(media.kind)) throw new Problem(422, 'INVALID_PROCESSING_MEDIA', 'OCR requires an image or drawing.')
      if (input.kind === 'transcription' && media.kind !== 'audio') throw new Problem(422, 'INVALID_PROCESSING_MEDIA', 'Transcription requires audio.')
      const existing = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId)
        .where('attachment_id', '=', attachmentId).where('kind', '=', input.kind).where('language', '=', input.language).executeTakeFirst()
      const id = existing?.id ?? randomUUID()
      if (!existing) await trx.insertInto('processing_jobs').values({ owner_id: ownerId, id, attachment_id: attachmentId, kind: input.kind, language: input.language }).execute()
      const job = existing ?? await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
      return { result: presentJob(job), resourceType: 'processing_job', resourceId: id, kind: 'processing.queued', eventPayload: presentJob(job) }
    }
  })
}

export async function listProcessingJobs(db: Kysely<Database>, ownerId: string, attachmentId?: string) {
  let query = db.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId).orderBy('created_at', 'desc').limit(100)
  if (attachmentId) query = query.where('attachment_id', '=', attachmentId)
  return (await query.execute()).map(presentJob)
}

export async function cancelProcessingJob(db: Kysely<Database>, ownerId: string, id: string, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/jobs/cancel', payload: { id },
    write: async (trx) => {
      const job = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!job) throw new Problem(404, 'JOB_NOT_FOUND', 'The processing job was not found.')
      if (['queued', 'running'].includes(job.status)) {
        await trx.updateTable('processing_jobs').set({
          status: job.status === 'queued' ? 'cancelled' : 'running', cancel_requested: true,
          lease_token: job.status === 'queued' ? null : job.lease_token, updated_at: new Date()
        }).where('owner_id', '=', ownerId).where('id', '=', id).execute()
      }
      const updated = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
      return { result: presentJob(updated), resourceType: 'processing_job', resourceId: id, kind: 'processing.cancelled', eventPayload: presentJob(updated) }
    }
  })
}

export async function retryProcessingJob(db: Kysely<Database>, ownerId: string, id: string, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/jobs/retry', payload: { id },
    write: async (trx) => {
      const job = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!job) throw new Problem(404, 'JOB_NOT_FOUND', 'The processing job was not found.')
      if (!['failed', 'cancelled'].includes(job.status)) throw new Problem(409, 'JOB_NOT_RETRYABLE', 'Only failed or cancelled jobs can be retried.')
      const updated = await trx.updateTable('processing_jobs').set({
        status: 'queued', progress: 0, attempts: 0, cancel_requested: false, available_at: new Date(),
        lease_token: null, lease_until: null, result_text: null, error: null, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: presentJob(updated), resourceType: 'processing_job', resourceId: id, kind: 'processing.queued', eventPayload: presentJob(updated) }
    }
  })
}
