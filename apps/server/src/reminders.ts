import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { nextRecurrence, zonedLocalToUtc, type Recurrence } from '@openkeep/reminders'
import { Problem } from './problem'
import { commitWithReceipt, notifyOwnerSync, type MutationSyncOptions } from './sync'

type ReminderInput = { noteId: string; localDateTime: string; timeZone: string; recurrence?: Recurrence; nextAt?: string }

function presentReminder(row: {
  id: string; note_id: string; local_date_time: string; time_zone: string; recurrence: unknown;
  next_occurrence_at: Date; status: string; revision: number; created_at: Date; updated_at: Date; title?: string
}) {
  return {
    id: row.id, noteId: row.note_id, ...(row.title === undefined ? {} : { noteTitle: row.title }), localDateTime: row.local_date_time,
    timeZone: row.time_zone, recurrence: row.recurrence as Recurrence | null, nextAt: row.next_occurrence_at.toISOString(),
    status: row.status as 'scheduled' | 'paused' | 'completed' | 'cancelled', revision: row.revision,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()
  }
}

async function publishReminder(trx: Kysely<Database>, ownerId: string, row: Parameters<typeof presentReminder>[0], kind: string) {
  const stream = await trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
  const cursor = Number(stream.next_cursor)
  await trx.updateTable('owner_streams').set({ next_cursor: cursor + 1 }).where('owner_id', '=', ownerId).execute()
  await trx.insertInto('events').values({ owner_id: ownerId, cursor, epoch: stream.sync_epoch, operation_id: `reminder:${row.id}:${row.revision}`,
    resource_type: 'reminder', resource_id: row.id, revision: row.revision, kind, payload: JSON.stringify(presentReminder(row)) }).execute()
}

function recurrenceError(cause: unknown): never {
  throw new Problem(422, 'INVALID_REMINDER_TIME', cause instanceof Error ? cause.message : 'The reminder time is invalid.')
}

export async function createReminder(db: Kysely<Database>, ownerId: string, input: ReminderInput, operationId: string, options: MutationSyncOptions = {}, imported?: {
  status?: 'scheduled' | 'paused' | 'completed' | 'cancelled' | undefined; createdAt?: string | undefined; updatedAt?: string | undefined; revision?: number | undefined
}) {
  let nextAt: Date
  try {
    const scheduled = zonedLocalToUtc(input.localDateTime, input.timeZone)
    nextAt = input.nextAt ? new Date(input.nextAt) : scheduled
    if (Number.isNaN(nextAt.getTime())) throw new Error('The reminder occurrence is invalid.')
  } catch (cause) { recurrenceError(cause) }
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/reminders', payload: input,
    write: async (trx) => {
      const note = await trx.selectFrom('notes').select(['id', 'trashed_at']).where('owner_id', '=', ownerId).where('id', '=', input.noteId).executeTakeFirst()
      if (!note || (note.trashed_at && !imported)) throw new Problem(404, 'NOTE_NOT_FOUND', 'An active note is required for the reminder.')
      const id = randomUUID()
      const row = await trx.insertInto('reminders').values({
        owner_id: ownerId, id, note_id: input.noteId, local_date_time: input.localDateTime,
        time_zone: input.timeZone, recurrence: input.recurrence ? JSON.stringify(input.recurrence) : undefined,
        next_occurrence_at: nextAt, ...(imported?.status ? { status: imported.status } : {}),
        ...(imported?.createdAt ? { created_at: new Date(imported.createdAt) } : {}), ...(imported?.updatedAt ? { updated_at: new Date(imported.updatedAt) } : {}),
        ...(imported?.revision ? { revision: imported.revision } : {})
      }).returningAll().executeTakeFirstOrThrow()
      return { result: presentReminder(row), resourceType: 'reminder', resourceId: id, kind: 'reminder.scheduled', eventPayload: presentReminder(row) }
    }
  })
}

export async function listReminders(db: Kysely<Database>, ownerId: string, includeInactive = false, noteId?: string) {
  let query = db.selectFrom('reminders').innerJoin('notes', (join) => join.onRef('notes.owner_id', '=', 'reminders.owner_id').onRef('notes.id', '=', 'reminders.note_id'))
    .select(['reminders.id', 'reminders.note_id', 'reminders.local_date_time', 'reminders.time_zone', 'reminders.recurrence', 'reminders.next_occurrence_at', 'reminders.status', 'reminders.revision', 'reminders.created_at', 'reminders.updated_at', 'notes.title'])
    .where('reminders.owner_id', '=', ownerId).where('notes.trashed_at', 'is', null).orderBy('reminders.next_occurrence_at', 'asc').limit(200)
  if (noteId !== undefined) query = query.where('reminders.note_id', '=', noteId)
  if (!includeInactive) query = query.where('reminders.status', '=', 'scheduled')
  return (await query.execute()).map(presentReminder)
}

async function mutableReminder(trx: Kysely<Database>, ownerId: string, id: string, revision: number) {
  const row = await trx.selectFrom('reminders').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
  if (!row) throw new Problem(404, 'REMINDER_NOT_FOUND', 'The reminder was not found.')
  if (row.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The reminder changed since it was read.')
  return row
}

export async function updateReminder(db: Kysely<Database>, ownerId: string, id: string, input: Omit<ReminderInput, 'noteId'>, revision: number, operationId: string, options: MutationSyncOptions = {}) {
  let nextAt: Date
  try { nextAt = zonedLocalToUtc(input.localDateTime, input.timeZone) } catch (cause) { recurrenceError(cause) }
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/reminders/update', payload: { id, revision, input },
    write: async (trx) => {
      await mutableReminder(trx, ownerId, id, revision)
      const row = await trx.updateTable('reminders').set({
        local_date_time: input.localDateTime, time_zone: input.timeZone,
        recurrence: input.recurrence ? JSON.stringify(input.recurrence) : null,
        next_occurrence_at: nextAt, status: 'scheduled', revision: revision + 1, lease_token: null, lease_until: null, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: presentReminder(row), resourceType: 'reminder', resourceId: id, kind: 'reminder.updated', eventPayload: presentReminder(row) }
    }
  })
}

export async function snoozeReminder(db: Kysely<Database>, ownerId: string, id: string, revision: number, minutes: number, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/reminders/snooze', payload: { id, revision, minutes },
    write: async (trx) => {
      const current = await mutableReminder(trx, ownerId, id, revision)
      if (!['scheduled', 'paused'].includes(current.status)) throw new Problem(409, 'REMINDER_CLOSED', 'A completed or cancelled reminder cannot be snoozed.')
      const row = await trx.updateTable('reminders').set({
        next_occurrence_at: new Date(Date.now() + minutes * 60_000), status: 'scheduled', revision: revision + 1, lease_token: null, lease_until: null, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: presentReminder(row), resourceType: 'reminder', resourceId: id, kind: 'reminder.snoozed', eventPayload: presentReminder(row) }
    }
  })
}

export async function closeReminder(db: Kysely<Database>, ownerId: string, id: string, revision: number, operationId: string, status: 'completed' | 'cancelled', options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: `/reminders/${status}`, payload: { id, revision },
    write: async (trx) => {
      await mutableReminder(trx, ownerId, id, revision)
      const row = await trx.updateTable('reminders').set({ status, revision: revision + 1, lease_token: null, lease_until: null, updated_at: new Date() })
        .where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: presentReminder(row), resourceType: 'reminder', resourceId: id, kind: `reminder.${status}`, eventPayload: presentReminder(row) }
    }
  })
}

export async function pauseRemindersForNote(trx: Kysely<Database>, ownerId: string, noteId: string) {
  const rows = await trx.updateTable('reminders').set({ status: 'paused', revision: sql`revision + 1`, lease_token: null, lease_until: null, updated_at: new Date() })
    .where('owner_id', '=', ownerId).where('note_id', '=', noteId).where('status', '=', 'scheduled').returningAll().execute()
  for (const row of rows) await publishReminder(trx, ownerId, row, 'reminder.paused')
}

export async function resumeRemindersForNote(trx: Kysely<Database>, ownerId: string, noteId: string, now = new Date()) {
  const paused = await trx.selectFrom('reminders').selectAll().where('owner_id', '=', ownerId).where('note_id', '=', noteId).where('status', '=', 'paused').execute()
  for (const reminder of paused) {
    let local = reminder.local_date_time
    let next = reminder.next_occurrence_at
    if (reminder.recurrence && next < now) {
      let advanced
      try { advanced = nextRecurrence(local, reminder.recurrence as Recurrence, reminder.time_zone, now) }
      catch { continue }
      local = advanced.localDateTime
      next = advanced.nextAt
    }
    const updated = await trx.updateTable('reminders').set({ status: 'scheduled', revision: reminder.revision + 1, local_date_time: local, next_occurrence_at: next, lease_token: null, lease_until: null, updated_at: new Date() })
      .where('owner_id', '=', ownerId).where('id', '=', reminder.id).returningAll().executeTakeFirstOrThrow()
    await publishReminder(trx, ownerId, updated, 'reminder.resumed')
  }
}

export async function processDueReminders(db: Kysely<Database>, clock: Date | (() => Date) = () => new Date(), hooks?: { beforeCompletion?: () => Promise<void>; onError?: (id: string) => void }) {
  const currentTime = typeof clock === 'function' ? clock : () => clock
  let processed = 0
  for (let index = 0; index < 50; index++) {
    const now = currentTime()
    const claimed = await db.transaction().execute(async (trx) => {
      const due = sql<boolean>`status = 'scheduled' AND next_occurrence_at <= ${now}
        AND (lease_token IS NULL OR lease_until <= ${now}) AND notes.trashed_at IS NULL`
      const owner = (await sql<{ owner_id: string }>`SELECT owner_id FROM owner_streams AS owners
        WHERE EXISTS (SELECT 1 FROM reminders JOIN notes ON notes.owner_id = reminders.owner_id AND notes.id = reminders.note_id
          WHERE reminders.owner_id = owners.owner_id AND ${due})
        ORDER BY (SELECT min(next_occurrence_at) FROM reminders JOIN notes ON notes.owner_id = reminders.owner_id AND notes.id = reminders.note_id
          WHERE reminders.owner_id = owners.owner_id AND ${due}), owner_id
        FOR UPDATE OF owners SKIP LOCKED LIMIT 1`.execute(trx)).rows[0]
      if (!owner) return null
      const row = await trx.selectFrom('reminders').selectAll('reminders')
        .innerJoin('notes', (join) => join.onRef('notes.owner_id', '=', 'reminders.owner_id').onRef('notes.id', '=', 'reminders.note_id'))
        .where('reminders.owner_id', '=', owner.owner_id).where(due).orderBy('reminders.next_occurrence_at').orderBy('reminders.id')
        .limit(1).forUpdate('reminders').executeTakeFirst()
      if (!row) return null
      const token = randomUUID()
      await trx.updateTable('reminders').set({ lease_token: token, lease_until: new Date(now.getTime() + 30_000) }).where('owner_id', '=', row.owner_id).where('id', '=', row.id).execute()
      return { ...row, lease_token: token }
    })
    if (!claimed) break
    try {
      await hooks?.beforeCompletion?.()
      const delivered = await db.transaction().execute(async (trx) => {
        const owner = await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', claimed.owner_id).forUpdate().skipLocked().executeTakeFirst()
        if (!owner) return false
        const current = await trx.selectFrom('reminders').selectAll().where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.id).forUpdate().executeTakeFirst()
        if (!current || !current.lease_until || current.lease_until <= currentTime() || current.lease_token !== claimed.lease_token || current.status !== 'scheduled'
          || current.revision !== claimed.revision || current.next_occurrence_at.getTime() !== claimed.next_occurrence_at.getTime()) return false
        const note = await trx.selectFrom('notes').select(['title', 'trashed_at']).where('owner_id', '=', current.owner_id).where('id', '=', current.note_id).executeTakeFirst()
        if (!note || note.trashed_at) return false
        const next = current.recurrence ? nextRecurrence(current.local_date_time, current.recurrence as Recurrence, current.time_zone, now) : null
        await trx.insertInto('notifications').values({ owner_id: current.owner_id, id: randomUUID(), reminder_id: current.id, note_id: current.note_id,
          occurrence_at: current.next_occurrence_at, title: note.title }).onConflict((oc) => oc.doNothing()).execute()
        const subscriptions = await trx.selectFrom('push_subscriptions').select('id').where('owner_id', '=', current.owner_id).where('revoked_at', 'is', null).execute()
        for (const subscription of subscriptions) await trx.insertInto('push_deliveries').values({ owner_id: current.owner_id, id: randomUUID(), reminder_id: current.id,
          subscription_id: subscription.id, occurrence_at: current.next_occurrence_at }).onConflict((oc) => oc.doNothing()).execute()
        const updated = await trx.updateTable('reminders').set({ revision: current.revision + 1,
          ...(next ? { local_date_time: next.localDateTime, next_occurrence_at: next.nextAt } : { status: 'completed' as const }),
          lease_token: null, lease_until: null, updated_at: new Date() }).where('owner_id', '=', current.owner_id).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow()
        await publishReminder(trx, current.owner_id, updated, next ? 'reminder.advanced' : 'reminder.completed')
        return true
      })
      if (delivered) {
        notifyOwnerSync(claimed.owner_id)
        processed++
      }
    } catch {
      // Leave the occurrence intact and defer this row, allowing later rows to run.
      const failedAt = currentTime()
      await db.updateTable('reminders').set({ lease_until: new Date(failedAt.getTime() + 300_000) })
        .where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.id).where('lease_token', '=', claimed.lease_token)
        .where('lease_until', '>', failedAt).execute()
      hooks?.onError?.(claimed.id)
    }
  }
  return processed
}

function presentNotification(row: { id: string; reminder_id: string; note_id: string; occurrence_at: Date; title: string; created_at: Date; read_at: Date | null; dismissed_at: Date | null }) {
  return {
    id: row.id, reminderId: row.reminder_id, noteId: row.note_id, occurrenceAt: row.occurrence_at.toISOString(),
    title: row.title, createdAt: row.created_at.toISOString(), readAt: row.read_at?.toISOString() ?? null,
    dismissedAt: row.dismissed_at?.toISOString() ?? null
  }
}

export async function listNotifications(db: Kysely<Database>, ownerId: string) {
  const rows = await db.selectFrom('notifications').selectAll().where('owner_id', '=', ownerId).where('dismissed_at', 'is', null)
    .orderBy('created_at', 'desc').limit(100).execute()
  return rows.map(presentNotification)
}

export async function updateNotification(db: Kysely<Database>, ownerId: string, id: string, operationId: string, action: 'read' | 'dismiss', options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: `/notifications/${action}`, payload: { id },
    write: async (trx) => {
      const current = await trx.selectFrom('notifications').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!current) throw new Problem(404, 'NOTIFICATION_NOT_FOUND', 'The notification was not found.')
      const row = await trx.updateTable('notifications').set(action === 'read' ? { read_at: new Date() } : { dismissed_at: new Date() })
        .where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: presentNotification(row), resourceType: 'notification', resourceId: id, kind: `notification.${action}`, eventPayload: presentNotification(row) }
    }
  })
}
