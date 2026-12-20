import type { FastifyReply, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import type { Label, TokenScope } from '@openkeep/contracts'
import { getActor, requireActor, requireScope } from './auth'
import type { SyncLifetime } from './sync-lifetime'
import { toNote, type NoteRow } from './note-presenter'
import { listLabels } from './labels'
import { Problem } from './problem'
import { waitForSyncNotification } from './sync'
import { presentEpoch } from './lineage'

async function ownerStream(db: Kysely<Database>, ownerId: string, epoch: number | string) {
  const owner = await db.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
  if (owner.sync_epoch !== String(epoch)) {
    throw new Problem(409, 'STALE_EPOCH', 'The server epoch changed. Bootstrap again and preserve pending work.')
  }
  return owner
}

export async function bootstrapSync(db: Kysely<Database>, ownerId: string, options: { page?: string; limit?: number } = {}, scopes: TokenScope[] | null = null) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await bootstrapPage(db, ownerId, options, scopes) }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== '40001' || attempt >= 4) throw error
      await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** attempt))
    }
  }
}

async function bootstrapPage(db: Kysely<Database>, ownerId: string, options: { page?: string; limit?: number }, scopes: TokenScope[] | null) {
  let snapshotId: string | undefined
  let position = 0
  if (options.page) {
    try {
      const token = JSON.parse(Buffer.from(options.page, 'base64url').toString())
      if (typeof token.id !== 'string' || !Number.isSafeInteger(token.after) || token.after < 0) throw new Error()
      snapshotId = token.id; position = token.after
    } catch { throw new Problem(400, 'INVALID_CURSOR', 'The snapshot page is invalid.') }
  }
  const limit = options.limit ?? 250
  return db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
    const ownerQuery = trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId)
    const owner = await (snapshotId ? ownerQuery.forShare() : ownerQuery.forUpdate()).executeTakeFirstOrThrow()
    if (!snapshotId) {
      // Changing the locked row makes overlapping repeatable-read starts retry
      // with a fresh view before counting and evicting owner snapshots.
      await trx.updateTable('owner_streams').set({ next_cursor: owner.next_cursor }).where('owner_id', '=', ownerId).execute()
      snapshotId = randomUUID()
      await trx.deleteFrom('bootstrap_snapshots').where('owner_id', '=', ownerId).where('expires_at', '<', new Date()).execute()
      const retained = await trx.selectFrom('bootstrap_snapshots').select('id').where('owner_id', '=', ownerId).orderBy('server_time', 'desc').offset(2).execute()
      if (retained.length) await trx.deleteFrom('bootstrap_snapshots').where('owner_id', '=', ownerId).where('id', 'in', retained.map((row) => row.id)).execute()
      const now = new Date()
      const labels = await listLabels(trx, ownerId)
      await trx.insertInto('bootstrap_snapshots').values({ owner_id: ownerId, id: snapshotId, epoch: owner.sync_epoch, cursor: String(Number(owner.next_cursor) - 1),
        lineage_started_at: owner.lineage_started_at, server_time: now, expires_at: new Date(now.getTime() + 10 * 60_000), labels: JSON.stringify(labels) }).execute()
      await sql`INSERT INTO bootstrap_snapshot_notes (owner_id, snapshot_id, position, payload)
        SELECT owner_id, ${snapshotId}, row_number() OVER (ORDER BY id)::integer,
          (to_jsonb(notes) - 'search_terms') || jsonb_build_object('has_reminder', EXISTS (SELECT 1 FROM reminders r WHERE r.owner_id = notes.owner_id AND r.note_id = notes.id AND r.status IN ('scheduled', 'paused')))
        FROM notes WHERE owner_id = ${ownerId}`.execute(trx)
    }
    const snapshot = await trx.selectFrom('bootstrap_snapshots').selectAll().where('owner_id', '=', ownerId).where('id', '=', snapshotId).executeTakeFirst()
    if (!snapshot || snapshot.expires_at <= new Date() || snapshot.epoch !== owner.sync_epoch) throw new Problem(410, 'SNAPSHOT_EXPIRED', 'The snapshot expired or was invalidated. Bootstrap again while preserving local work.')
    const rows = await trx.selectFrom('bootstrap_snapshot_notes').selectAll().where('owner_id', '=', ownerId).where('snapshot_id', '=', snapshotId).where('position', '>', position).orderBy('position').limit(limit + 1).execute()
    const page = rows.slice(0, limit)
    const notesOnly = scopes !== null && !scopes.includes('media:read')
    const live = notesOnly && page.length ? await trx.selectFrom('notes').select(['id', 'extracted_text']).where('owner_id', '=', ownerId)
      .where('id', 'in', page.map(({ payload }) => String(payload.id))).execute() : []
    const derived = new Map(live.map((note) => [note.id, note.extracted_text]))
    const notes = page.map(({ payload }) => toNote({ ...payload, ...(notesOnly ? { extracted_text: derived.get(String(payload.id)) ?? '' } : {}), created_at: new Date(String(payload.created_at)), updated_at: new Date(String(payload.updated_at)), trashed_at: payload.trashed_at ? new Date(String(payload.trashed_at)) : null } as NoteRow))
    return { epoch: presentEpoch(snapshot.epoch), lineageStartedAt: snapshot.lineage_started_at.toISOString(), serverTime: snapshot.server_time.toISOString(), cursor: Number(snapshot.cursor), notes, labels: snapshot.labels as Label[],
      nextPage: rows.length > limit ? Buffer.from(JSON.stringify({ id: snapshotId, after: page.at(-1)!.position })).toString('base64url') : null }
  })
}

export async function replayChanges(db: Kysely<Database>, ownerId: string, epoch: number | string, after: number, limit = 1000, scopes: TokenScope[] | null = null) {
  return db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
    const owner = await ownerStream(trx, ownerId, epoch)
    const oldest = await trx.selectFrom('events').select((eb) => eb.fn.min<string>('cursor').as('oldest'))
      .where('owner_id', '=', ownerId).where('epoch', '=', String(epoch)).executeTakeFirst()
    const oldestCursor = oldest?.oldest ? Number(oldest.oldest) : null
    const currentCursor = Number(owner.next_cursor) - 1
    if (after > currentCursor || after < Number(owner.replay_floor) || (oldestCursor !== null && after + 1 < oldestCursor) || (oldestCursor === null && after < currentCursor)) {
      throw new Problem(410, 'RESYNC_REQUIRED', 'The replay cursor has expired. Bootstrap while preserving local pending work.')
    }
    const rows = await trx.selectFrom('events').selectAll()
      .where('owner_id', '=', ownerId).where('epoch', '=', String(epoch)).where('cursor', '>', String(after))
      .orderBy('cursor').limit(limit + 1).execute()
    const page = rows.slice(0, limit)
    const notesOnly = scopes !== null && !scopes.includes('media:read')
    const referencedNotes = new Set<string>()
    if (notesOnly) for (const event of page) {
      if (event.resource_type === 'note') referencedNotes.add(event.resource_id)
      const updates = (event.payload as { noteUpdates?: Array<{ id: string }> } | null)?.noteUpdates
      for (const update of updates ?? []) referencedNotes.add(update.id)
    }
    const current = notesOnly && referencedNotes.size ? await trx.selectFrom('notes').select(['id', 'extracted_text'])
      .where('owner_id', '=', ownerId).where(sql<boolean>`id = ANY(${[...referencedNotes]}::text[])`).execute() : []
    const derived = new Map(current.map((note) => [note.id, note.extracted_text]))
    const reminderNoteIds = [...new Set(page.filter((event) => event.resource_type === 'reminder').map((event) => (event.payload as { noteId: string }).noteId))]
    const activeReminders = reminderNoteIds.length ? await trx.selectFrom('reminders').select('note_id').where('owner_id', '=', ownerId).where('note_id', 'in', reminderNoteIds).where('status', 'in', ['scheduled', 'paused']).execute() : []
    const reminderNotes = new Set(activeReminders.map((reminder) => reminder.note_id))
    const events = page.filter((event) => ['note', 'label', 'processing_job', 'reminder'].includes(event.resource_type)).flatMap((event) => {
      let payload = event.payload
      let operationId = event.operation_id
      let resourceId = event.resource_id
      let resourceType = event.resource_type
      let kind = event.kind
      let revision = event.revision
      if (event.resource_type === 'reminder') {
        const reminder = payload as { noteId: string; id: string; status: string }
        if (scopes !== null && !scopes.includes('reminders:read')) {
          payload = { noteId: reminder.noteId, hasReminder: reminderNotes.has(reminder.noteId) }
          operationId = `note-reminder:${event.epoch}:${event.cursor}`
          resourceId = reminder.noteId
          resourceType = 'note'; kind = 'note.reminder-filter'; revision = null
        } else payload = { ...reminder, hasReminder: reminderNotes.has(reminder.noteId) }
      }
      if (notesOnly && event.resource_type === 'processing_job') {
        const noteUpdates = ((payload as { noteUpdates?: Array<{ id: string }> } | null)?.noteUpdates ?? [])
          .filter((update) => derived.has(update.id)).map(({ id }) => ({ id, extractedText: derived.get(id)! }))
        if (!noteUpdates.length) return []
        payload = { noteUpdates }
        operationId = `note-derived:${event.epoch}:${event.cursor}`
        resourceId = noteUpdates[0]!.id
      } else if (notesOnly && event.resource_type === 'note' && payload && typeof payload === 'object' && 'extractedText' in payload) {
        payload = { ...payload, extractedText: derived.get(event.resource_id) ?? '' }
      }
      return [{
        epoch: presentEpoch(event.epoch), cursor: Number(event.cursor), operationId,
        resourceType, resourceId, revision,
        kind, payload
      }]
    })
    return {
      events,
      serverTime: new Date().toISOString(),
      nextCursor: page.length ? Number(page[page.length - 1]!.cursor) : after,
      hasMore: rows.length > limit
    }
  })
}

export async function streamSync(db: Kysely<Database>, request: FastifyRequest, reply: FastifyReply, epoch: number | string, after: number, lifetime: SyncLifetime) {
  const actor = await requireActor(db, request)
  requireScope(actor, 'notes:read')
  await ownerStream(db, actor.user.id, epoch)

  reply.hijack()
  reply.raw.writeHead(200, {
    'openkeep-account-id': actor.user.id,
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  })
  reply.raw.write('retry: 2000\n\n')
  let cursor = after
  let closed = false
  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(': heartbeat\n\n')
  }, 15_000)
  const close = () => {
    closed = true
    clearInterval(heartbeat)
  }
  reply.raw.once('close', close)

  async function pump() {
    while (!closed) {
      try {
        const currentActor = await getActor(db, request)
        if (closed) return
        if (!currentActor) throw new Problem(401, 'AUTHENTICATION_REQUIRED', 'Authentication expired.')
        if (currentActor.user.id !== actor.user.id) throw new Problem(409, 'ACCOUNT_CHANGED', 'The authenticated account changed.')
        requireScope(currentActor, 'notes:read')
        const result = await replayChanges(db, actor.user.id, epoch, cursor, 1000, currentActor.scopes)
        if (closed) return
        for (const event of result.events) {
          reply.raw.write(`event: change\ndata: ${JSON.stringify({ cursor: event.cursor })}\n\n`)
        }
        cursor = result.nextCursor
        if (!result.hasMore) await waitForSyncNotification(actor.user.id, 1000)
      } catch (error) {
        const code = error instanceof Problem ? error.code : 'SYNC_FAILED'
        if (!closed) {
          reply.raw.write(`event: sync-error\ndata: ${JSON.stringify({ code })}\n\n`)
          reply.raw.end()
        }
        closed = true
        clearInterval(heartbeat)
      }
    }
  }
  let pumping = Promise.resolve()
  const remove = lifetime.add(async () => { close(); reply.raw.end(); await pumping })
  pumping = pump()
  void pumping.finally(remove)
}
