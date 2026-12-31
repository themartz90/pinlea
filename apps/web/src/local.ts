import { Dexie, type Table } from 'dexie'
import type { Label, Note } from '@openkeep/contracts'
import type { CreateNoteInput } from './api'
import { summarize, summaryAfterChanges, type LocalSummary } from './summaries'
import { singlePreviewUrl } from '@openkeep/contracts'
import { queueRecoveryDraft, recoveryNote } from './queueRecovery'

export type OutboxOperation = {
  authoredBase?: Note | undefined
  predecessorId?: string | undefined
  rankSection?: { pinned: boolean; archived: boolean; trashed: boolean } | undefined
  epoch?: number | string | undefined
  accountId: string
  operationId: string
  noteId: string
  kind: 'create' | 'update' | 'trash' | 'restore' | 'purge' | 'reorder' | 'convert' | 'convert-to-text'
  payload: CreateNoteInput | Record<string, unknown> | { source: string }
  baseRevision: number
  queuedAt: string
  queueOrder: number
  automaticUntil?: number | undefined
  status: 'pending' | 'sending' | 'rejected'
  rejection?: string | undefined
  dispatched?: boolean
  conflictSourceId?: string
}

export type SyncMeta = {
  key: 'sync'
  accountId: string
  cursor: number
  epoch: number | string
  initialized: boolean
  labelReceipts?: Record<string, { cursor: number; label: Label | null }>
}

export type Conflict = {
  copyNoteId?: string | undefined
  unavailableAttachmentIds?: string[] | undefined
  copyError?: string | undefined
  noteId: string
  local: Note
  remote: Note | null
  createdAt: string
}

export type DraftReceipt = { key: string; token: string; epoch?: number | string | undefined; queuedAt?: string | undefined; replacesOperationId?: string | undefined }
export type LocalNote = Note & { localEpoch?: number | string | undefined; localWriteId?: string | undefined }
export type LocalDraft = DraftReceipt & {
  automatic?: { kind: 'capture' | 'editor'; session: string; operationId: string; error?: string | undefined } | undefined
  recoveryOperation?: OutboxOperation | undefined
  recoveryReason?: string | undefined
  accountId: string
  noteId: string
  baseNote: Note | null
  values: Record<string, unknown>
  updatedAt: string
}

export class AccountDatabase extends Dexie {
  notes!: Table<LocalNote, string>
  remoteNotes!: Table<Note, string>
  outbox!: Table<OutboxOperation, string>
  meta!: Table<SyncMeta, string>
  conflicts!: Table<Conflict, string>
  labels!: Table<Label, string>
  drafts!: Table<LocalDraft, string>
  summaries!: Table<LocalSummary, string>
  remoteTombstones!: Table<{ id: string; epoch: number | string; cursor: number }, string>

  constructor(public readonly accountId: string) {
    super(`openkeep-account-${accountId}`)
    this.version(1).stores({
      notes: 'id, updatedAt, archived, trashed',
      remoteNotes: 'id',
      outbox: 'operationId, noteId, queuedAt, status',
      meta: 'key',
      conflicts: 'noteId'
    })
    this.version(2).stores({
      notes: 'id, updatedAt, archived, trashed',
      remoteNotes: 'id',
      outbox: 'operationId, noteId, queuedAt, status',
      meta: 'key',
      conflicts: 'noteId',
      labels: 'id, name'
    })
    this.version(3).stores({
      notes: 'id, updatedAt, archived, trashed',
      remoteNotes: 'id',
      outbox: 'operationId, noteId, queuedAt, queueOrder, status',
      meta: 'key',
      conflicts: 'noteId',
      labels: 'id, name'
    }).upgrade(async (transaction) => {
      const operations = await transaction.table('outbox').toArray() as OutboxOperation[]
      operations.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.operationId.localeCompare(b.operationId))
      for (const [index, operation] of operations.entries()) {
        await transaction.table('outbox').update(operation.operationId, { queueOrder: index + 1 })
      }
    })
    this.version(4).stores({}).upgrade(async (transaction) => {
      // Earlier clients did not retain dispatch history. Preserve those keys conservatively.
      await transaction.table('outbox').toCollection().modify((operation: OutboxOperation) => {
        operation.dispatched = operation.kind === 'create' || operation.baseRevision > 0
      })
    })
    this.version(5).stores({ drafts: 'key, noteId, updatedAt' })
    this.version(6).stores({ summaries: 'id, section, *tokens, [section+rank+createdAt+id], [section+createdOrder+id], [section+modifiedOrder+id]' }).upgrade(async (transaction) => {
      const notes = await transaction.table('notes').toArray() as Note[]
      await transaction.table('summaries').bulkPut(notes.map((note) => summarize(note)))
    })
    this.version(7).stores({ remoteTombstones: 'id' }).upgrade(async (transaction) => {
      // Refresh reminder projections even when an old cursor has already passed them.
      await transaction.table('meta').toCollection().modify({ initialized: false })
    })
    this.version(8).stores({}).upgrade(async (transaction) => {
      await transaction.table('meta').toCollection().modify({ initialized: false })
    })
    this.version(9).stores({}).upgrade(async (transaction) => {
      const operations = await transaction.table('outbox').orderBy('queueOrder').toArray() as OutboxOperation[]
      const groups = new Map<string, OutboxOperation[]>()
      for (const operation of operations) groups.set(operation.noteId, [...groups.get(operation.noteId) ?? [], operation])
      for (const [id, queue] of groups) {
        if (!queue.slice(1).some((item) => !item.predecessorId && !item.authoredBase)) continue
        const head = queue[0]!
        const next = queue[1]!
        // Revision zero can only refer to this not-yet-acknowledged creation.
        if (queue.length === 2 && head.kind === 'create' && head.baseRevision === 0 && head.status !== 'rejected'
          && next.kind === 'update' && next.baseRevision === 0 && !next.dispatched && String(next.epoch) === String(head.epoch)) {
          await transaction.table('outbox').update(next.operationId, { predecessorId: head.operationId })
          continue
        }
        const visible = await transaction.table('notes').get(id) as Note | undefined
        const remote = await transaction.table('remoteNotes').get(id) as Note | undefined
        const base = remote ?? visible
        if (!base) continue
        const reason = 'This older queue did not record which edit it followed. Review this draft and save it as a copy, or save against its original revision. The original request is retained in the local data export.'
        for (const operation of queue) {
          await transaction.table('drafts').put(queueRecoveryDraft(operation, operation.authoredBase ?? base, reason))
          if (operation.status === 'rejected' || !operation.dispatched) await transaction.table('outbox').delete(operation.operationId)
        }
        if (visible) await transaction.table('drafts').put(queueRecoveryDraft(queue.at(-1)!, base, 'This is the complete device version before queue recovery. Review it and save it as a copy.', visible))
        const retained = queue.filter((item) => item.dispatched && item.status !== 'rejected')
        const last = retained.at(-1)
        if (last) await transaction.table('notes').put({ ...recoveryNote(last.authoredBase ?? base, last), localEpoch: last.epoch, localWriteId: last.operationId })
        else if (remote) await transaction.table('notes').put(remote)
        else await transaction.table('notes').delete(id)
        await transaction.table('meta').toCollection().modify({ initialized: false })
      }
    })
    this.version(10).stores({}).upgrade(async (transaction) => {
      let after = ''
      while (true) {
        const notes = await transaction.table('notes').where('id').above(after).limit(100).toArray() as Note[]
        if (!notes.length) break
        await Promise.all(notes.map((note) => transaction.table('summaries').update(note.id, { drawingPreviewId: note.drawing?.previewAttachmentId ?? null })))
        after = notes.at(-1)!.id
      }
    })
    this.version(11).stores({}).upgrade(async (transaction) => {
      let after = ''
      while (true) {
        const notes = await transaction.table('notes').where('id').above(after).limit(100).toArray() as Note[]
        if (!notes.length) break
        await Promise.all(notes.map((note) => transaction.table('summaries').update(note.id, { previewUrl: note.type === 'text' ? singlePreviewUrl(note.plainText, true) : null })))
        after = notes.at(-1)!.id
      }
    })
    this.version(12).stores({}).upgrade(async transaction => {
      let after = ''
      while (true) {
        const notes = await transaction.table('notes').where('id').above(after).limit(100).toArray() as Note[]
        if (!notes.length) break
        await Promise.all(notes.map(note => transaction.table('summaries').update(note.id, { plainText: note.plainText.slice(0, 1200), previewTruncated: note.plainText.length > 1200 })))
        after = notes.at(-1)!.id
      }
    })
    this.notes.hook('creating', (_key, note, transaction) => {
      void transaction.table('summaries').put(summarize(note)).catch(() => transaction.abort())
    })
    this.notes.hook('updating', (changes, _key, note, transaction) => {
      void transaction.table('summaries').get(note.id).then((previous) => transaction.table('summaries').put(summaryAfterChanges(note, changes, previous?.hasReminder))).catch(() => transaction.abort())
    })
    this.notes.hook('deleting', (key, _note, transaction) => {
      void transaction.table('summaries').delete(key).catch(() => transaction.abort())
    })
  }
}

export function openAccountDatabase(accountId: string) {
  return new AccountDatabase(accountId)
}

async function pendingWork(db: AccountDatabase) {
  const [operations, conflicts, drafts] = await Promise.all([
    db.outbox.toCollection().primaryKeys(), db.conflicts.toArray(), db.drafts.toArray()
  ])
  return new Set([
    ...operations.map(id => 'operation:' + id),
    ...conflicts.map(item => JSON.stringify(['conflict', item.noteId, item.createdAt, item.local.updatedAt])),
    ...drafts.map(item => JSON.stringify(['draft', item.key, item.token]))
  ])
}

export function pendingWorkBeforeLogout(db: AccountDatabase) {
  return db.transaction('r', db.outbox, db.conflicts, db.drafts, () => pendingWork(db))
}

export function clearAccountAfterLogout(db: AccountDatabase, confirmed: ReadonlySet<string>) {
  // Another tab can still save while the logout request is in flight. Check and
  // clear in a single transaction so no edit can land between the two steps.
  return db.transaction('rw', db.tables, async () => {
    for (const id of await pendingWork(db)) if (!confirmed.has(id)) return false
    await Promise.all(db.tables.map(table => table.clear()))
    return true
  })
}

export async function exportAccountDatabase(db: AccountDatabase) {
  const [notes, outbox, conflicts, meta, labels, drafts] = await Promise.all([
    db.notes.toArray(), db.outbox.toArray(), db.conflicts.toArray(), db.meta.toArray(), db.labels.toArray(), db.drafts.toArray()
  ])
  return JSON.stringify({ version: 2, accountId: db.accountId, exportedAt: new Date().toISOString(), notes, outbox, conflicts, meta, labels, drafts }, null, 2)
}

export async function consumeDraft(db: AccountDatabase, receipt?: DraftReceipt) {
  if (receipt && (await db.drafts.get(receipt.key))?.token === receipt.token) await db.drafts.delete(receipt.key)
}
