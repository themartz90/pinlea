import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'

export type ProcessingJobRow = {
  lease_epoch?: string
  owner_id: string
  id: string
  attachment_id: string
  kind: 'ocr' | 'transcription'
  language: 'eng' | 'ces'
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  progress: number
  attempts: number
  cancel_requested: boolean
  available_at: Date
  lease_token: string | null
  lease_until: Date | null
  result_text: string | null
  error: string | null
  created_at: Date
  updated_at: Date
}

const maxAttempts = 3

export function presentJob(job: ProcessingJobRow) {
  return {
    id: job.id,
    attachmentId: job.attachment_id,
    kind: job.kind,
    language: job.language,
    status: job.status,
    progress: job.progress,
    attempts: job.attempts,
    cancelRequested: job.cancel_requested,
    resultText: job.result_text,
    error: job.error,
    createdAt: job.created_at.toISOString(),
    updatedAt: job.updated_at.toISOString()
  }
}

async function publishJob(db: Kysely<Database>, job: ProcessingJobRow, kind: string, noteUpdates: { id: string; extractedText: string }[] = []) {
  const stream = await db.selectFrom('owner_streams').selectAll().where('owner_id', '=', job.owner_id).executeTakeFirstOrThrow()
  const cursor = Number(stream.next_cursor)
  await db.updateTable('owner_streams').set({ next_cursor: cursor + 1 }).where('owner_id', '=', job.owner_id).execute()
  await db.insertInto('events').values({ owner_id: job.owner_id, cursor, epoch: stream.sync_epoch,
    operation_id: `processing:${job.id}:${randomUUID()}`, resource_type: 'processing_job', resource_id: job.id,
    kind, payload: JSON.stringify({ job: presentJob(job), noteUpdates }) }).execute()
}

export async function recoverCancelledProcessingJobs(db: Kysely<Database>, now = new Date()) {
  let recovered = 0
  for (let index = 0; index < 100; index++) {
    const outcome = await db.transaction().execute(async (trx) => {
      const owner = (await sql<{ owner_id: string }>`SELECT owner_id FROM owner_streams AS owners
        WHERE EXISTS (SELECT 1 FROM processing_jobs AS jobs WHERE jobs.owner_id = owners.owner_id
          AND cancel_requested AND status = 'running' AND lease_until <= ${now})
        ORDER BY (SELECT min(lease_until) FROM processing_jobs AS jobs WHERE jobs.owner_id = owners.owner_id
          AND cancel_requested AND status = 'running' AND lease_until <= ${now}), owner_id
        FOR UPDATE OF owners SKIP LOCKED LIMIT 1`.execute(trx)).rows[0]
      if (!owner) return 'exhausted' as const
      const row = await trx.selectFrom('processing_jobs').select('id').where('owner_id', '=', owner.owner_id)
        .where('cancel_requested', '=', true).where('status', '=', 'running').where('lease_until', '<=', now)
        .orderBy('lease_until').orderBy('id').limit(1).forUpdate().executeTakeFirst()
      if (!row) return 'stale' as const
      const updated = await trx.updateTable('processing_jobs').set({ status: 'cancelled', lease_token: null, lease_until: null, updated_at: now })
        .where('owner_id', '=', owner.owner_id).where('id', '=', row.id).where('status', '=', 'running').where('cancel_requested', '=', true)
        .where('lease_until', '<=', now).returningAll().executeTakeFirst()
      if (!updated) return 'stale' as const
      await publishJob(trx, updated, 'processing.cancelled')
      return 'recovered' as const
    })
    if (outcome === 'exhausted') break
    if (outcome === 'recovered') recovered += 1
  }
  return recovered
}

export async function claimProcessingJob(db: Kysely<Database>, workerId: string, leaseMs = 30_000) {
  await recoverCancelledProcessingJobs(db)
  const now = new Date()
  for (let index = 0; index < 25; index++) {
    const claimed = await db.transaction().execute(async (trx) => {
      const eligible = sql<boolean>`((status = 'queued' AND available_at <= ${now}) OR (status = 'running' AND lease_until <= ${now}))`
      const owner = (await sql<{ owner_id: string; sync_epoch: string }>`SELECT owner_id, sync_epoch FROM owner_streams AS owners
        WHERE EXISTS (SELECT 1 FROM processing_jobs AS jobs WHERE jobs.owner_id = owners.owner_id AND ${eligible})
        ORDER BY (SELECT min(available_at) FROM processing_jobs AS jobs WHERE jobs.owner_id = owners.owner_id AND ${eligible}), owner_id
        FOR UPDATE OF owners SKIP LOCKED LIMIT 1`.execute(trx)).rows[0]
      if (!owner) return undefined
      const current = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', owner.owner_id).where(eligible)
        .orderBy('available_at').orderBy('created_at').orderBy('id').limit(1).forUpdate().executeTakeFirst()
      if (!current || !(current.status === 'queued' && current.available_at <= now || current.status === 'running' && current.lease_until && current.lease_until <= now)) return null
      if (current.cancel_requested) {
        const cancelled = await trx.updateTable('processing_jobs').set({ status: 'cancelled', lease_token: null, lease_until: null, updated_at: now })
          .where('owner_id', '=', current.owner_id).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow()
        await publishJob(trx, cancelled, 'processing.cancelled')
        return null
      }
      if (current.attempts >= maxAttempts) {
        const failed = await trx.updateTable('processing_jobs').set({
          status: 'failed', lease_token: null, lease_until: null, updated_at: now,
          error: 'Processing stopped before the final attempt finished.'
        }).where('owner_id', '=', owner.owner_id).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow()
        await publishJob(trx, failed, 'processing.failed')
        return null
      }
      const leaseToken = randomUUID()
      const row = await trx.updateTable('processing_jobs').set({ status: 'running', attempts: current.attempts + 1, lease_token: leaseToken,
        lease_until: new Date(Date.now() + leaseMs), progress: 0, error: null, updated_at: now })
        .where('owner_id', '=', current.owner_id).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow()
      const attachment = await trx.selectFrom('attachments').select('storage_id').where('owner_id', '=', current.owner_id).where('id', '=', current.attachment_id).executeTakeFirstOrThrow()
      return { ...row, lease_token: leaseToken, storage_id: attachment.storage_id, lease_epoch: owner.sync_epoch }
    })
    if (claimed) return claimed
    if (claimed === undefined) break
  }
  return null
}

export async function updateProcessingProgress(db: Kysely<Database>, job: ProcessingJobRow, leaseToken: string, progress: number) {
  return db.transaction().execute(async (trx) => {
    const owner = await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', job.owner_id).forUpdate().executeTakeFirst()
    if (!owner || owner.sync_epoch !== job.lease_epoch) return false
    const updated = await trx.updateTable('processing_jobs').set({ progress: Math.max(0, Math.min(95, Math.round(progress))), updated_at: new Date(), lease_until: new Date(Date.now() + 30_000) })
      .where('owner_id', '=', job.owner_id).where('id', '=', job.id).where('lease_token', '=', leaseToken)
      .where('status', '=', 'running').where('cancel_requested', '=', false).where('lease_until', '>', new Date()).executeTakeFirst()
    return updated.numUpdatedRows === 1n
  })
}

export async function completeProcessingJob(db: Kysely<Database>, job: ProcessingJobRow, leaseToken: string, text: string) {
  return db.transaction().execute(async (trx) => {
    const owner = await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', job.owner_id).forUpdate().executeTakeFirst()
    if (!owner || owner.sync_epoch !== job.lease_epoch) return false
    const current = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', job.owner_id)
      .where('id', '=', job.id).forUpdate().executeTakeFirst()
    if (!current || current.lease_token !== leaseToken || current.status !== 'running' || !current.lease_until || current.lease_until <= new Date()) return false
    if (current.cancel_requested) {
      const cancelled = await trx.updateTable('processing_jobs').set({ status: 'cancelled', lease_token: null, lease_until: null, updated_at: new Date() })
        .where('owner_id', '=', job.owner_id).where('id', '=', job.id).returningAll().executeTakeFirstOrThrow()
      await publishJob(trx, cancelled, 'processing.cancelled')
      return false
    }
    const completed = await trx.updateTable('processing_jobs').set({
      status: 'succeeded', progress: 100, result_text: text.trim(), error: null,
      lease_token: null, lease_until: null, updated_at: new Date()
    }).where('owner_id', '=', job.owner_id).where('id', '=', job.id).returningAll().executeTakeFirstOrThrow()
    const affected = await sql<{ id: string }>`
      UPDATE notes SET extracted_text = COALESCE((
        SELECT string_agg(result_text, ' ' ORDER BY attachment_id, kind)
        FROM processing_jobs AS results
        WHERE results.owner_id = notes.owner_id AND results.status = 'succeeded'
          AND (results.attachment_id = ANY(notes.attachment_ids) OR results.attachment_id = notes.audio_attachment_id)
      ), '')
      WHERE notes.owner_id = ${job.owner_id}
        AND (${job.attachment_id} = ANY(notes.attachment_ids) OR notes.audio_attachment_id = ${job.attachment_id})
      RETURNING id
    `.execute(trx)
    const derivedNotes = affected.rows.length ? await trx.selectFrom('notes').select(['id', 'extracted_text'])
      .where('owner_id', '=', job.owner_id).where('id', 'in', affected.rows.map((row) => row.id)).execute() : []
    await publishJob(trx, completed, 'processing.completed', derivedNotes.map((note) => ({ id: note.id, extractedText: note.extracted_text })))
    return true
  })
}

export async function refreshDerivedText(db: Kysely<Database>, ownerId: string, noteId: string) {
  await sql`
    UPDATE notes SET extracted_text = COALESCE((
      SELECT string_agg(result_text, ' ' ORDER BY attachment_id, kind)
      FROM processing_jobs AS results
      WHERE results.owner_id = notes.owner_id AND results.status = 'succeeded'
        AND (results.attachment_id = ANY(notes.attachment_ids) OR results.attachment_id = notes.audio_attachment_id)
    ), '')
    WHERE notes.owner_id = ${ownerId} AND notes.id = ${noteId}
  `.execute(db)
}

export async function failProcessingJob(db: Kysely<Database>, job: ProcessingJobRow, leaseToken: string, message: string) {
  return db.transaction().execute(async (trx) => {
    const owner = await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', job.owner_id).forUpdate().executeTakeFirst()
    if (!owner || owner.sync_epoch !== job.lease_epoch) return false
    const current = await trx.selectFrom('processing_jobs').selectAll().where('owner_id', '=', job.owner_id).where('id', '=', job.id).forUpdate().executeTakeFirst()
    if (!current || current.lease_token !== leaseToken || current.status !== 'running' || !current.lease_until || current.lease_until <= new Date()) return false
    const failedPermanently = current.attempts >= maxAttempts
    const updated = await trx.updateTable('processing_jobs').set({
      status: current.cancel_requested ? 'cancelled' : failedPermanently ? 'failed' : 'queued',
      available_at: new Date(Date.now() + Math.min(60_000, 2 ** current.attempts * 1000)),
      lease_token: null, lease_until: null, error: message.slice(0, 500), updated_at: new Date()
    }).where('owner_id', '=', job.owner_id).where('id', '=', job.id).returningAll().executeTakeFirstOrThrow()
    await publishJob(trx, updated, `processing.${updated.status}`)
    return true
  })
}
