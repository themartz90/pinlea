import { exceedsTitleLimit, manualMove, validateNoteMutation, type Label, type Note, type NoteResponse } from '@openkeep/contracts'
import {
  checklistToDocument,
  contentToPlainText,
  emptyDocument,
  markdownToChecklist,
  markdownToContent,
  validateChecklist,
  validateContent,
  type ChecklistItem,
  type ContentDocument
} from '@openkeep/content'
import {
  ApiError,
  accountFetch,
  convertNote as apiConvert,
  convertNoteToText as apiConvertToText,
  createNote as apiCreate,
  getNote as apiGet,
  trashNote as apiTrash,
  updateNote as apiUpdate,
  type CreateNoteInput,
  createLabelRequest,
  renameLabelRequest,
  deleteLabelRequest,
  restoreNoteRequest,
  purgeNoteRequest,
  reorderNoteRequest,
  setSyncOptionsProvider,
  clearSyncOptionsProvider,
  type SyncOptions
} from './api'
import { consumeDraft, type AccountDatabase, type Conflict, type DraftReceipt, type LocalNote, type OutboxOperation, type SyncMeta } from './local'
import { bindAccount, unbindAccount, cachedUserKey, type AccountBinding } from './identity'
import { queueRecoveryDraft, rawSourceDocument, type RecoveryCopyIntent } from './queueRecovery'

export type SyncState = {
  kind: 'saved' | 'syncing' | 'synced' | 'offline' | 'error' | 'auth-required'
  pending: number
  message?: string
}

function sameNoteBase(a: Note, b: Note) {
  return JSON.stringify(canonicalValue({
    title: a.title, type: a.type, document: a.document, checklist: a.checklist,
    pinned: a.pinned, archived: a.archived, trashed: a.trashed, rank: a.rank,
    color: a.color, background: a.background, labelIds: a.labelIds, attachmentIds: a.attachmentIds, drawing: a.drawing,
    audioAttachmentId: a.audioAttachmentId
  })) === JSON.stringify(canonicalValue({
    title: b.title, type: b.type, document: b.document, checklist: b.checklist,
    pinned: b.pinned, archived: b.archived, trashed: b.trashed, rank: b.rank,
    color: b.color, background: b.background, labelIds: b.labelIds, attachmentIds: b.attachmentIds, drawing: b.drawing,
    audioAttachmentId: b.audioAttachmentId
  }))
}
function sameEditingBase(a: Note, b: Note) { return sameNoteBase({ ...a, rank: 0 }, { ...b, rank: 0 }) }

function eventNote(event: { payload: unknown }): Note | null {
  if (!event.payload || typeof event.payload !== 'object' || !('id' in event.payload)) return null
  return event.payload as Note
}

function outstandingLabelReceipts(meta: SyncMeta | undefined, epoch: number | string, cursor: number) {
  if (String(meta?.epoch) !== String(epoch)) return {}
  return Object.fromEntries(Object.entries(meta?.labelReceipts ?? {}).filter(([, receipt]) => receipt.cursor > cursor))
}

function withoutDeletedLabels(note: Note, receipts: SyncMeta['labelReceipts']) {
  if (!receipts || !note.labelIds?.some(id => receipts[id]?.label === null)) return note
  return { ...note, labelIds: note.labelIds.filter(id => receipts[id]?.label !== null) }
}

function createPayload(input: Record<string, unknown>) {
  const payload = { ...input }
  if (payload.audioAttachmentId === null) delete payload.audioAttachmentId
  return payload
}

type RankSection = Pick<Note, 'pinned' | 'archived' | 'trashed'>
function rankSection(note: RankSection): RankSection { return { pinned: note.pinned, archived: note.archived, trashed: note.trashed } }
function sameSection(a: RankSection, b: RankSection) { return a.pinned === b.pinned && a.archived === b.archived && a.trashed === b.trashed }
function authoredRevision(note: Note, current: LocalNote | undefined, epoch: number | string | undefined) {
  return current && (note as LocalNote).localWriteId && current.localWriteId === (note as LocalNote).localWriteId
    && String(current.localEpoch) === String(epoch) && sameEditingBase(current, note) ? current.revision : note.revision
}

export function conflictCopyInput(local: Note): CreateNoteInput {
  const suffix = ' (conflict copy)'
  const attachmentIds = [...new Set([...local.attachmentIds, ...(local.drawing?.backgroundAttachmentId ? [local.drawing.backgroundAttachmentId] : [])])]
  return {
    type: local.type,
    title: exceedsTitleLimit(local.title + suffix) ? local.title : local.title + suffix,
    ...(local.type === 'text'
      ? { content: { format: 'json' as const, value: local.document! } }
      : { checklist: local.checklist! }),
    color: local.color,
    background: local.background,
    pinned: local.pinned,
    archived: local.archived,
    labelIds: local.labelIds,
    attachmentIds,
    ...(local.drawing ? { drawing: local.drawing } : {}),
    ...(local.audioAttachmentId ? { audioAttachmentId: local.audioAttachmentId } : {})
  }
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonicalValue(item)]))
  return value
}

function copyMatches(remote: Note, input: CreateNoteInput) {
  const expected = {
    title: input.title, type: input.type,
    document: input.type === 'text' ? (input.content?.format === 'json' ? input.content.value : markdownToContent(input.content?.value ?? '')) : null,
    checklist: input.type === 'checklist' ? input.checklist ?? [] : null,
    color: input.color ?? 'neutral', background: input.background ?? null, pinned: input.pinned ?? false, archived: input.archived ?? false,
    labelIds: input.labelIds ?? [], attachmentIds: input.attachmentIds ?? [], drawing: input.drawing ?? null, audioAttachmentId: input.audioAttachmentId ?? null
  }
  const actual = Object.fromEntries(Object.keys(expected).map((key) => [key, remote[key as keyof Note]]))
  return !remote.trashed && JSON.stringify(canonicalValue(actual)) === JSON.stringify(canonicalValue(expected))
}

export class SyncManager {
  onStatus: (state: SyncState) => void = () => {}
  private events: EventSource | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private flushing: Promise<void> | null = null
  private automaticFlush: ReturnType<typeof setTimeout> | null = null
  private automaticFirstAt = 0
  private automaticDeadlines = new Map<number, number>()
  private generation = 0
  private lastPending = 0
  private bootstrapSequence = 0
  private bootstrapRunning: { generation: number; promise: Promise<void> } | null = null
  private clockAnchor: { serverTime: number; monotonicTime: number } | null = null

  private queuedTimestamp() {
    const milliseconds = this.clockAnchor ? this.clockAnchor.serverTime + performance.now() - this.clockAnchor.monotonicTime : Date.now()
    return new Date(milliseconds).toISOString()
  }
  intentTimestamp() { return this.queuedTimestamp() }
  private readonly binding: AccountBinding
  private readonly identityHandler = (event: StorageEvent) => {
    if (event.key !== cachedUserKey && event.key !== null) return
    let accountId: string | undefined
    try { accountId = JSON.parse(event.newValue ?? 'null')?.id } catch { /* Invalid identity is treated as signed out. */ }
    if (accountId === this.db.accountId) return
    this.runInBackground(this.stop(false))
    void this.status('auth-required', 'The account changed in another tab. Pending work remains here for the original account.')
  }
  private readonly offlineHandler = () => {
    void this.status('offline', 'Working offline. Changes are saved on this device.')
  }
  private readonly onlineHandler = () => this.retry(true)

  private readonly syncOptionsProvider = async (): Promise<SyncOptions> => {
    const meta = await this.db.meta.get('sync')
    return { accountId: this.db.accountId, ...(meta ? { epoch: meta.epoch } : {}) }
  }

  constructor(public readonly db: AccountDatabase) { this.binding = { accountId: db.accountId, active: true } }

  async start() {
    this.stopUpdates()
    const generation = ++this.generation
    this.binding.active = true
    bindAccount(this.binding)
    window.addEventListener('storage', this.identityHandler)
    setSyncOptionsProvider(this.syncOptionsProvider)
    window.addEventListener('online', this.onlineHandler)
    window.addEventListener('offline', this.offlineHandler)
    this.timer = setInterval(() => {
      if (this.generation === generation) this.retry()
    }, 5000)
    await this.synchronize(generation)
  }

  // A retry belongs to the existing session. Only mounting the board may
  // bind an account and install a new polling loop.
  retry(reconnect = false) {
    if (this.binding.active) this.runInBackground(this.synchronize(this.generation, reconnect))
  }

  private async synchronize(generation: number, reconnect = false) {
    try {
      await this.catchUp(generation)
      if (this.generation !== generation) return
      await this.flush()
      if (this.generation === generation && (reconnect || !this.events)) this.connectEvents(generation)
    } catch (error) {
      if (this.generation === generation) throw error
    }
  }

  private stopUpdates() {
    this.events?.close()
    this.events = null
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  async stop(clearBinding = true) {
    this.generation += 1
    this.binding.active = false
    if (clearBinding) unbindAccount(this.binding)
    window.removeEventListener('storage', this.identityHandler)
    clearSyncOptionsProvider(this.syncOptionsProvider)
    window.removeEventListener('online', this.onlineHandler)
    window.removeEventListener('offline', this.offlineHandler)
    this.stopUpdates()
    if (this.automaticFlush) clearTimeout(this.automaticFlush)
    this.automaticFlush = null
    await this.flushing
  }

  async status(kind: SyncState['kind'], message?: string) {
    const generation = this.generation
    let pending = this.lastPending
    try {
      pending = await this.db.outbox.count()
      if (kind === 'synced' && pending) kind = 'saved'
      if (kind === 'synced' && await this.db.conflicts.count()) {
        kind = 'error'
        message = 'Review the preserved conflicts. Their local versions have not been committed to the server.'
      }
    } catch {
      kind = 'error'
      message = 'Pinlea couldn’t read the sync queue on this device. Retry before making more changes.'
    }
    if (this.generation !== generation) return
    this.lastPending = pending
    if (!this.binding.active) {
      kind = 'auth-required'
      message = 'The account changed in another tab. Pending work remains here for the original account.'
    }
    this.onStatus({ kind, pending, ...(message ? { message } : {}) })
  }

  private async nextQueueOrder() {
    const latest = await this.db.outbox.orderBy('queueOrder').last()
    return (latest?.queueOrder ?? 0) + 1
  }

  private async renewRejectedHead(operation: OutboxOperation) {
    if (operation.kind !== 'create' && operation.kind !== 'update') return false
    const next = (await this.db.outbox.where('noteId').equals(operation.noteId).sortBy('queueOrder'))[1]
    if (!next || next.kind !== 'update' || next.dispatched || next.predecessorId !== operation.operationId || String(next.epoch) !== String(operation.epoch)) return false
    const merged = { ...operation.payload, ...next.payload }
    const payload = operation.kind === 'create' ? createPayload(merged) : merged
    try { validateNoteMutation(operation.kind, payload) } catch { return false }
    await this.db.outbox.bulkDelete([operation.operationId, next.operationId])
    const operationId = crypto.randomUUID()
    await this.db.outbox.put({ ...operation, operationId, payload, status: 'pending', dispatched: false, rejection: undefined })
    await this.retargetPredecessors(operation.noteId, [operation.operationId, next.operationId], operationId)
    return true
  }

  private async retargetPredecessors(noteId: string, previousIds: string[], operationId: string) {
    for (const follower of await this.db.outbox.where('noteId').equals(noteId).toArray()) {
      if (!follower.dispatched && follower.predecessorId && previousIds.includes(follower.predecessorId)) await this.db.outbox.update(follower.operationId, { predecessorId: operationId })
    }
    const current = await this.db.notes.get(noteId)
    if (current?.localWriteId && previousIds.includes(current.localWriteId)) await this.db.notes.update(noteId, { localWriteId: operationId })
  }

  private automaticDeadline() {
    const elapsed = performance.now()
    if (!this.automaticFirstAt) this.automaticFirstAt = elapsed
    const delay = Math.max(0, Math.min(400, this.automaticFirstAt + 1200 - elapsed))
    const deadline = Date.now() + delay
    for (const [key, value] of this.automaticDeadlines) if (value < elapsed - 2000) this.automaticDeadlines.delete(key)
    this.automaticDeadlines.set(deadline, elapsed + delay)
    return deadline
  }
  private automaticDelay(deadline: number) {
    const elapsed = performance.now()
    let target = this.automaticDeadlines.get(deadline)
    if (target === undefined) {
      const remaining = deadline - Date.now()
      if (remaining <= 0 || remaining > 1500) return 0
      target = elapsed + remaining
      this.automaticDeadlines.set(deadline, target)
    }
    return Math.max(0, target - elapsed)
  }
  private runInBackground(work: Promise<void>) {
    const generation = this.generation
    void work.catch(error => {
      if (this.generation === generation && this.binding.active) this.handleUnexpected(error)
    })
  }

  private scheduleAutomaticFlush(deadline: number) {
    if (this.automaticFlush) clearTimeout(this.automaticFlush)
    this.automaticFlush = setTimeout(() => {
      this.automaticFlush = null; this.automaticFirstAt = 0
      const running = this.flushing
      this.runInBackground(running ? running.then(() => this.flush()) : this.flush())
    }, this.automaticDelay(deadline))
  }

  private async matchesOwnWrite(original: LocalNote, current: LocalNote, epoch: LocalNote['localEpoch']) {
    if (!original.localWriteId || current.localWriteId !== original.localWriteId || !sameEditingBase(current, original)) return false
    // A create made before the first bootstrap can learn its epoch while a
    // follow-up draft is being saved. Only the original lineage can supply it.
    if (original.localEpoch === undefined && original.revision === 0 && current.revision > 0) {
      return (epoch === undefined || epoch === 1) && current.localEpoch === 1 && (await this.db.meta.get('sync'))?.epoch === 1
    }
    return String(current.localEpoch) === String(epoch)
  }

  async ownEditingBase(note: LocalNote): Promise<LocalNote> {
    const current = await this.db.notes.get(note.id)
    return current && await this.matchesOwnWrite(note, current, note.localEpoch) ? current : note
  }

  async capture(input: CreateNoteInput, operationId: string, conflictSourceId?: string, draft?: DraftReceipt, requireRecoveryDraft = false, automatic = false) {
    validateNoteMutation('create', input)
    const automaticUntil = automatic ? this.automaticDeadline() : undefined
    const epoch = draft ? draft.epoch : (await this.db.meta.get('sync'))?.epoch
    const id = input.id ?? crypto.randomUUID()
    const now = new Date().toISOString()
    let document: ContentDocument | null = null
    let checklist: ChecklistItem[] | null = null
    let plainText: string
    if (input.type === 'text') {
      document = input.content?.format === 'json'
        ? validateContent(input.content.value)
        : markdownToContent(input.content?.value ?? '')
      plainText = contentToPlainText(document)
    } else {
      checklist = validateChecklist(input.checklist ?? [])
      plainText = checklist.map((item) => item.text).join('\n')
    }
    let note: LocalNote = {
      id, title: input.title, type: input.type, document, checklist, plainText,
      revision: 0, pinned: input.pinned ?? false,
      archived: input.archived ?? false, trashed: false, createdAt: now, updatedAt: now,
      color: input.color ?? 'neutral', background: input.background ?? null,
      labelIds: input.labelIds ?? [], rank: 0, attachmentIds: input.attachmentIds ?? [], extractedText: '', drawing: input.drawing ?? null, audioAttachmentId: input.audioAttachmentId ?? null
    }
    const operation: OutboxOperation = {
      accountId: this.db.accountId, epoch, operationId, noteId: id, kind: 'create',
      payload: { ...input, id }, automaticUntil, baseRevision: 0, queuedAt: draft?.queuedAt ?? this.queuedTimestamp(), queueOrder: 0, status: 'pending'
    }
    if (conflictSourceId) operation.conflictSourceId = conflictSourceId
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.outbox, this.db.conflicts, this.db.drafts], async () => {
      if (requireRecoveryDraft) {
        const owned = draft && await this.db.drafts.get(draft.key)
        if (!owned?.recoveryOperation || owned.token !== draft?.token) throw new Error('This recovery draft changed. Reopen it before saving a copy.')
      }
      if (conflictSourceId) {
        const conflict = await this.db.conflicts.get(conflictSourceId)
        if (!conflict || conflict.copyNoteId) throw new Error('This conflict already has a pending copy.')
        await this.db.conflicts.put({ ...conflict, copyNoteId: id, copyError: undefined })
      }
      operation.queueOrder = await this.nextQueueOrder()
      const existing = !conflictSourceId && await this.db.notes.get(id)
      if (existing) {
        if (copyMatches(existing, input)) { note = existing; await consumeDraft(this.db, draft); return }
        const distinctId = crypto.randomUUID()
        note = { ...note, id: distinctId }
        operation.noteId = distinctId; operation.operationId = distinctId
        operation.payload = { ...input, id: distinctId }
      }
      note.localEpoch = epoch
      note.localWriteId = operation.operationId
      if (!conflictSourceId) await this.db.notes.put(note)
      await this.db.outbox.put(operation)
      await consumeDraft(this.db, draft)
    })
    await this.status('saved')
    if (automatic) this.scheduleAutomaticFlush(automaticUntil!); else this.runInBackground(this.flush())
    return note
  }

  async save(note: Note, input: Record<string, unknown>, operationId: string, draft?: DraftReceipt, automatic = false) {
    validateNoteMutation('update', input)
    const local = { ...note, ...input, updatedAt: new Date().toISOString() } as Note
    if (input.content && typeof input.content === 'object' && 'value' in input.content) {
      local.document = 'format' in input.content && input.content.format === 'markdown'
        ? markdownToContent(String(input.content.value)) : validateContent(input.content.value as ContentDocument)
      local.plainText = contentToPlainText(local.document!)
    }
    if (input.checklist) {
      local.checklist = validateChecklist(input.checklist as ChecklistItem[])
      local.plainText = local.checklist.map((item) => item.text).join('\n')
    }
    await this.commitEdit(note, local, 'update', input, operationId, draft, automatic)
    return local as LocalNote
  }

  async saveRecoveryCopy(note: Note, input: Record<string, unknown>, operationId: string, draft: DraftReceipt, intent: RecoveryCopyIntent = { kind: 'note' }) {
    const stored = await this.db.drafts.get(draft.key)
    if (stored?.token !== draft.token || !stored.recoveryOperation) throw new Error('This recovery draft changed. Reopen it before saving a copy.')
    const local = { ...note, ...input } as Note
    if (intent.kind === 'literal-source') {
      local.type = 'text'; local.checklist = null
      local.document = rawSourceDocument(intent.source)
    } else if (input.content) {
      const content = input.content as { format: string; value: unknown }
      local.document = content.format === 'markdown' ? markdownToContent(String(content.value)) : validateContent(content.value as ContentDocument)
    }
    const epoch = (await this.db.meta.get('sync'))?.epoch
    await this.capture({ ...conflictCopyInput(local), title: local.title, id: operationId }, operationId, undefined, { ...draft, epoch, queuedAt: this.queuedTimestamp() }, true)
  }

  private async commitEdit(note: Note, local: LocalNote, kind: 'update' | 'convert' | 'convert-to-text' | 'trash' | 'restore' | 'purge', input: Record<string, unknown>, operationId: string, draft?: DraftReceipt, automatic = false) {
    const automaticUntil = automatic ? this.automaticDeadline() : undefined
    const committed = await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.outbox, this.db.drafts, this.db.meta, this.db.remoteNotes], async () => {
      const storedDraft = draft ? await this.db.drafts.get(draft.key) : undefined
      const ownedDraft = storedDraft?.token === draft?.token ? storedDraft : undefined
      const authoredEpoch = ownedDraft ? ownedDraft.epoch : draft ? draft.epoch : (note as LocalNote).localEpoch
      const current = await this.db.notes.get(note.id)
      const operations = await this.db.outbox.where('noteId').equals(note.id).sortBy('queueOrder')
      const tail = operations.at(-1)
      const head = operations[0]
      const ownAcknowledgement = current && await this.matchesOwnWrite(note, current, authoredEpoch)
      const epoch = authoredEpoch ?? (ownAcknowledgement ? current.localEpoch : undefined)
        ?? (draft ? undefined : (await this.db.meta.get('sync'))?.epoch)
      const sameBase = current && sameEditingBase(current, note) && (current.revision === note.revision || ownAcknowledgement)
        && (!current.localWriteId || current.localWriteId === (note as LocalNote).localWriteId)
      const replacesConversion = head?.status === 'rejected' && head.kind === 'convert' && kind === 'convert'
        && operations.slice(1).every((item, index) => !item.dispatched && item.predecessorId === operations[index]!.operationId && String(item.epoch) === String(epoch))
        && ownedDraft?.replacesOperationId === head.operationId && String(head.epoch) === String(epoch)
        && sameEditingBase(head.authoredBase ?? await this.db.remoteNotes.get(note.id) ?? note, note) && head.baseRevision === note.revision
      if (note.revision === 0 && !sameBase && !replacesConversion && (kind === 'update' || kind === 'convert' || kind === 'convert-to-text')) {
        const proposal: OutboxOperation = { accountId: this.db.accountId, epoch, operationId, noteId: note.id, kind, payload: input,
          authoredBase: note, baseRevision: 0, queuedAt: ownedDraft?.queuedAt ?? draft?.queuedAt ?? this.queuedTimestamp(), queueOrder: 0, status: 'pending', dispatched: false }
        const recovery = queueRecoveryDraft(proposal, note, 'Another editor changed this note before its first server acknowledgement. Review this preserved edit and save it as a copy.')
        await this.db.drafts.put(ownedDraft ? { ...recovery, key: ownedDraft.key, token: ownedDraft.token, values: ownedDraft.values, automatic: ownedDraft.automatic } : recovery)
        return false
      }
      const mismatchedDraftBase = ownedDraft?.baseNote && (ownedDraft.baseNote.revision !== note.revision || !sameEditingBase(ownedDraft.baseNote, note))
      // A capture can be queued before the original account's first bootstrap.
      // A later editor can know epoch 1 while that same create still awaits its receipt.
      const followsInitialCapture = epoch === 1 && tail && tail.epoch === undefined && head?.kind === 'create'
        && note.revision === 0 && current?.revision === 0 && (current.localEpoch ?? 1) === 1 && ((note as LocalNote).localEpoch ?? 1) === 1
        && current.localWriteId === tail.operationId && (note as LocalNote).localWriteId === tail.operationId
        && operations.every((item, index) => item.epoch === undefined && (!index || item.predecessorId === operations[index - 1]!.operationId))
        && (await this.db.meta.get('sync'))?.epoch === 1
      if (mismatchedDraftBase || (tail && !replacesConversion && (!sameBase || (String(tail.epoch) !== String(epoch) && !followsInitialCapture)))) {
        const proposal: OutboxOperation = { accountId: this.db.accountId, epoch, operationId, noteId: note.id, kind, payload: input,
          authoredBase: note, baseRevision: note.revision, queuedAt: ownedDraft?.queuedAt ?? draft?.queuedAt ?? this.queuedTimestamp(), queueOrder: 0, status: 'pending', dispatched: false }
        const reason = 'This note changed while your edit was open. Review this preserved edit and save it as a copy, or discard it.'
        const recovery = queueRecoveryDraft(proposal, note, reason)
        await this.db.drafts.put(ownedDraft
          ? { ...recovery, key: ownedDraft.key, token: ownedDraft.token, values: ownedDraft.values }
          : { ...recovery, key: `note:${note.id}:${crypto.randomUUID()}`, values: { title: local.title, items: local.checklist ?? [], color: local.color, background: local.background, labelIds: local.labelIds,
            attachmentIds: local.attachmentIds, drawing: local.drawing, audioAttachmentId: local.audioAttachmentId,
            pinned: local.pinned, archived: local.archived,
            sourceMode: kind === 'convert' || (input.content as { format?: string } | undefined)?.format === 'markdown',
            sourceDraft: kind === 'convert' ? input.source : (input.content as { value?: unknown } | undefined)?.value ?? '', richDocument: local.document ?? emptyDocument() } })
        return false
      }
      local.revision = ownAcknowledgement ? current!.revision : note.revision
      if (current) local.rank = current.rank
      local.localEpoch = epoch
      local.localWriteId = operationId
      const rejected = head?.status === 'rejected' && operations.length === 1 ? head : undefined
      if (replacesConversion || (rejected && kind === 'update' && (rejected.kind === 'create' || rejected.kind === 'update'))) {
        const merged = replacesConversion ? input : { ...rejected!.payload, ...input }
        const payload = rejected?.kind === 'create' ? createPayload(merged) : merged
        validateNoteMutation(replacesConversion ? 'convert' : rejected!.kind as 'create' | 'update', payload)
        if (replacesConversion && operations.length > 1) {
          const reason = 'This edit followed a rejected conversion. Review it and save it as a copy so it cannot overwrite the corrected conversion. The original request is retained in the local data export.'
          await this.db.drafts.put(queueRecoveryDraft(head!, head!.authoredBase ?? note, 'Raw source from the rejected conversion. Review it or save it as a copy.'))
          for (const successor of operations.slice(1)) {
            await this.db.drafts.put(queueRecoveryDraft(successor, successor.authoredBase ?? note, reason))
            await this.db.outbox.delete(successor.operationId)
          }
          if (current) await this.db.drafts.put(queueRecoveryDraft(operations.at(-1)!, operations.at(-1)!.authoredBase ?? note, 'This is the complete device version before the conversion was corrected. Review it and save it as a copy.', current))
        }
        await this.db.outbox.delete(head!.operationId)
        await this.db.outbox.put({ ...head!, operationId, payload, status: 'pending', dispatched: false, rejection: undefined })
      } else if (kind === 'update' && tail?.kind === 'create' && tail.status === 'pending' && !tail.dispatched) {
        const pendingCreate = tail
        const payload = createPayload({ ...pendingCreate.payload, ...input, id: note.id })
        validateNoteMutation('create', payload)
        await this.db.outbox.put({
          ...pendingCreate,
          payload, automaticUntil,
          operationId
        })
        if (pendingCreate.operationId !== operationId) await this.db.outbox.delete(pendingCreate.operationId)
      } else if (kind === 'update' && tail?.kind === 'update' && tail.status === 'pending' && !tail.dispatched) {
        const pendingUpdate = tail
        await this.db.outbox.put({
          ...pendingUpdate, payload: { ...pendingUpdate.payload, ...input }, operationId, automaticUntil
        })
        if (pendingUpdate.operationId !== operationId) await this.db.outbox.delete(pendingUpdate.operationId)
      } else await this.db.outbox.put({
        accountId: this.db.accountId, epoch, operationId, noteId: note.id, kind, payload: input, authoredBase: ownAcknowledgement ? { ...note, revision: local.revision } : note, automaticUntil,
        predecessorId: tail?.operationId, baseRevision: local.revision, queuedAt: draft?.queuedAt ?? this.queuedTimestamp(), queueOrder: await this.nextQueueOrder(), status: 'pending'
      })
      await this.db.notes.put(local)
      await consumeDraft(this.db, draft)
      return true
    })
    if (!committed) throw new Error('Another edit or restore changed this note’s base. This independent draft is preserved on this device. Recover it after the pending edit syncs.')
    await this.status('saved')
    if (automatic) this.scheduleAutomaticFlush(automaticUntil!); else this.runInBackground(this.flush())
  }

  async convert(note: Note, source: string, operationId: string, draft?: DraftReceipt, metadata: Record<string, unknown> = {}) {
    const payload = { source, metadata, itemIdMode: 'operation' as const }
    validateNoteMutation('convert', payload)
    const checklist = markdownToChecklist(source, note.id, { operationId })
    const local: Note = {
      ...note, ...metadata, type: 'checklist', document: null, checklist,
      plainText: checklist.map((item) => item.text).join('\n'), updatedAt: new Date().toISOString()
    }
    await this.commitEdit(note, local, 'convert', payload, operationId, draft)
  }

  async convertToText(note: Note, operationId: string, draft?: DraftReceipt, metadata: Record<string, unknown> = {}) {
    const document = checklistToDocument(note.checklist ?? [])
    const payload = Object.keys(metadata).length ? { metadata } : {}
    const local: Note = {
      ...note, ...metadata, type: 'text', document, checklist: null,
      plainText: contentToPlainText(document), updatedAt: new Date().toISOString()
    }
    await this.commitEdit(note, local, 'convert-to-text', payload, operationId, draft)
  }

  async trash(note: Note, operationId: string) {
    await this.commitEdit(note, { ...note, trashed: true, updatedAt: new Date().toISOString() }, 'trash', {}, operationId)
  }

  async bootstrap(generation = this.generation) {
    if (this.bootstrapRunning?.generation === generation) return this.bootstrapRunning.promise
    const running = { generation, promise: (async () => {
      for (let attempt = 0; ; attempt += 1) {
        try { return await this.bootstrapInternal(generation) }
        catch (error) {
          if (!(error instanceof ApiError) || error.code !== 'SNAPSHOT_EXPIRED' || attempt >= 2 || this.generation !== generation) throw error
        }
      }
    })() }
    this.bootstrapRunning = running
    try { await running.promise }
    finally { if (this.bootstrapRunning === running) this.bootstrapRunning = null }
  }

  private async bootstrapInternal(generation: number) {
    const sequence = ++this.bootstrapSequence
    const requestedMeta = await this.db.meta.get('sync')
    const response = await accountFetch('/api/v1/sync/bootstrap', {}, this.db.accountId)
    if (!response.ok) throw await this.responseError(response)
    const snapshot = await response.json() as { epoch: number | string; lineageStartedAt?: string; serverTime?: string; cursor: number; notes: Note[]; labels: Label[] }
    const receivedAt = performance.now()
    let nextPage = (snapshot as typeof snapshot & { nextPage?: string | null }).nextPage
    while (nextPage) {
      if (this.generation !== generation || sequence !== this.bootstrapSequence) return
      const pageResponse = await accountFetch(`/api/v1/sync/bootstrap?page=${encodeURIComponent(nextPage)}`, {}, this.db.accountId)
      if (!pageResponse.ok) throw await this.responseError(pageResponse)
      const page = await pageResponse.json() as typeof snapshot & { nextPage: string | null }
      if (String(page.epoch) !== String(snapshot.epoch) || page.cursor !== snapshot.cursor) throw new Error('The bootstrap pages do not belong to one snapshot.')
      snapshot.notes.push(...page.notes)
      nextPage = page.nextPage
    }
    if (this.generation !== generation || sequence !== this.bootstrapSequence) return
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.remoteTombstones, this.db.meta, this.db.outbox, this.db.conflicts, this.db.labels], async () => {
      if (this.generation !== generation || sequence !== this.bootstrapSequence) return
      const previousMeta = await this.db.meta.get('sync')
      // IndexedDB is shared by tabs. A different manager can have installed a
      // newer lineage or replay cursor while this request was in flight.
      if (previousMeta && ((String(previousMeta.epoch) !== String(requestedMeta?.epoch) && String(previousMeta.epoch) !== String(snapshot.epoch))
        || (String(previousMeta.epoch) === String(snapshot.epoch) && previousMeta.cursor > snapshot.cursor))) return
      if (snapshot.serverTime) this.clockAnchor = { serverTime: Date.parse(snapshot.serverTime), monotonicTime: receivedAt }
      const labelReceipts = outstandingLabelReceipts(previousMeta, snapshot.epoch, snapshot.cursor)
      snapshot.notes = snapshot.notes.map(note => withoutDeletedLabels(note, labelReceipts))
      const labels = new Map(snapshot.labels.map(label => [label.id, label]))
      for (const [id, receipt] of Object.entries(labelReceipts)) {
        if (receipt.label) labels.set(id, receipt.label)
        else labels.delete(id)
      }
      await this.db.labels.clear()
      await this.db.labels.bulkPut([...labels.values()])
      const previousRemote = await this.db.remoteNotes.toArray()
      const previousById = new Map(previousRemote.map((note) => [note.id, note]))
      const snapshotById = new Map(snapshot.notes.map((note) => [note.id, note]))
      for (const conflict of await this.db.conflicts.toArray()) {
        const remote = snapshotById.get(conflict.noteId)
        await this.db.conflicts.put({ ...conflict, remote: remote && !remote.trashed ? remote : null })
      }
      const operations = await this.db.outbox.toArray()
      const operationIds = new Set(operations.map((operation) => operation.operationId))
      const uncertainNotes = new Set(operations.filter((operation) => operation.dispatched).map((operation) => operation.noteId))
      for (const operation of operations) {
        const crossedLineage = Boolean(previousMeta && String(previousMeta.epoch) !== String(snapshot.epoch))
          || (!previousMeta && operation.epoch === undefined && typeof snapshot.epoch === 'string')
          || (operation.epoch !== undefined && String(operation.epoch) !== String(snapshot.epoch))
          || Boolean(operation.epoch === undefined && snapshot.lineageStartedAt && operation.queuedAt < snapshot.lineageStartedAt)
        if (crossedLineage) {
          const remote = snapshotById.get(operation.noteId)
          if (operation.conflictSourceId) {
            const source = await this.db.conflicts.get(operation.conflictSourceId)
            if (source && remote && copyMatches(remote, operation.payload as CreateNoteInput)) {
              await this.db.notes.put(remote)
              const original = snapshotById.get(source.noteId)
              if (original) await this.db.notes.put(original)
              else await this.db.notes.delete(source.noteId)
              await this.db.conflicts.delete(source.noteId)
            } else if (source) {
              const id = remote ? remote.id : source.noteId
              const local = { ...source.local, id }
              await this.db.notes.put(local)
              await this.db.conflicts.put({ noteId: id, local, remote: remote ? (remote.trashed ? null : remote) : source.remote,
                createdAt: source.createdAt, copyError: 'The server was restored. Your pending copy draft is preserved. Review it before creating a copy in this lineage.' })
              if (id !== source.noteId) await this.db.conflicts.delete(source.noteId)
            }
          } else {
            const existing = await this.db.conflicts.get(operation.noteId)
            const local = existing?.local ?? await this.db.notes.get(operation.noteId) ?? previousById.get(operation.noteId) ?? remote
            if (local) await this.db.conflicts.put({ noteId: operation.noteId, local, remote: remote && !remote.trashed ? remote : null,
              createdAt: existing?.createdAt ?? new Date().toISOString(), copyError: `The server was restored. Review this saved ${operation.kind} before sending it to this lineage.` })
          }
          await this.db.outbox.delete(operation.operationId)
          continue
        }
        if (await this.db.conflicts.get(operation.noteId)) continue
        // A dispatched operation must obtain its original receipt before its successors.
        if (uncertainNotes.has(operation.noteId)) continue
        if (operation.predecessorId && operationIds.has(operation.predecessorId)) continue
        const found = snapshotById.get(operation.noteId)
        const remote = found && !found.trashed ? found : null
        const requiresTrash = operation.kind === 'restore' || operation.kind === 'purge'
        const remoteChanged = !found || found.revision !== operation.baseRevision || found.trashed !== requiresTrash
        if ((operation.kind === 'create' && found) || (operation.kind !== 'create' && remoteChanged)) {
          const local = await this.db.notes.get(operation.noteId)
          if (local) {
            await this.db.conflicts.put({
              noteId: operation.noteId, local, remote, createdAt: new Date().toISOString()
            })
            await this.db.outbox.where('noteId').equals(operation.noteId).delete()
          }
        }
      }
      const remoteIds = new Set(snapshot.notes.map((note) => note.id))
      await this.db.remoteTombstones.clear()
      await this.db.remoteTombstones.bulkPut(snapshot.notes.filter((note) => note.trashed).map((note) => ({ id: note.id, epoch: snapshot.epoch, cursor: snapshot.cursor })))
      await this.db.remoteNotes.clear()
      await this.db.remoteNotes.bulkPut(snapshot.notes)
      const local = await this.db.notes.toArray()
      const protectedIds = new Set([
        ...(await this.db.outbox.toArray()).map((operation) => operation.noteId),
        ...(await this.db.conflicts.toArray()).map((conflict) => conflict.noteId)
      ])
      const removeIds: string[] = []
      for (const note of local) {
        if (!protectedIds.has(note.id) && !remoteIds.has(note.id)) removeIds.push(note.id)
      }
      await this.db.notes.bulkDelete(removeIds)
      const localById = new Map(local.map((note) => [note.id, note]))
      await this.db.notes.bulkPut(snapshot.notes.filter((note) => !protectedIds.has(note.id)).map((note) => {
        const known = localById.get(note.id)
        const retainAcknowledgement = known?.localWriteId && known.revision === note.revision
          && String(known.localEpoch) === String(snapshot.epoch) && sameEditingBase(known, note)
        return { ...note, localEpoch: snapshot.epoch, ...(retainAcknowledgement ? { localWriteId: known.localWriteId } : {}) }
      }))
      for (const note of snapshot.notes) if (protectedIds.has(note.id)) await this.db.notes.update(note.id, { hasReminder: note.hasReminder ?? false })
      await this.reconcileRanks(operations.filter((operation) => operation.kind === 'reorder').flatMap((operation) => {
        const source = operation.rankSection ?? operation.authoredBase ?? local.find((note) => note.id === operation.noteId)
        return source ? [rankSection(source)] : []
      }))
      const meta: SyncMeta = { key: 'sync', accountId: this.db.accountId, epoch: snapshot.epoch, cursor: snapshot.cursor, initialized: true, labelReceipts }
      await this.db.meta.put(meta)
    })
    if (this.generation === generation) await this.status('synced')
  }

  async catchUp(generation = this.generation) {
    const meta = await this.db.meta.get('sync')
    if (this.generation !== generation) return
    if (!meta?.initialized) return this.bootstrap(generation)
    type ReplayEvent = { cursor: number; resourceType: string; kind: string; operationId?: string; payload: unknown }
    let cursor = meta.cursor
    let reorder: ReplayEvent[] = []
    let hasMore: boolean
    do {
      const response = await accountFetch(`/api/v1/sync/changes?epoch=${meta.epoch}&after=${cursor}&limit=1000`, {}, this.db.accountId)
      if (!response.ok) {
        const error = await this.responseError(response)
        if (error instanceof ApiError && (error.status === 410 || error.code === 'STALE_EPOCH')) {
          await this.bootstrap(generation)
          return
        }
        throw error
      }
      const page = await response.json() as {
        events: ReplayEvent[]
        nextCursor: number
        hasMore: boolean
        serverTime?: string
      }
      if (this.generation !== generation) return
      if (page.serverTime) this.clockAnchor = { serverTime: Date.parse(page.serverTime), monotonicTime: performance.now() }
      // One move can renumber enough siblings to span several replay pages.
      // Publish its ranks together once the stream reaches the next operation.
      const events: ReplayEvent[] = []
      const finishReorder = () => {
        for (const event of reorder) events.push(event)
        reorder = []
      }
      for (const event of page.events) {
        const move = event.resourceType === 'note' && event.kind === 'note.reordered' ? event.operationId : undefined
        if (reorder.length && move !== reorder[0]!.operationId) finishReorder()
        if (move) reorder.push(event)
        else events.push(event)
      }
      if (!page.hasMore) finishReorder()
      const durableCursor = reorder.length ? reorder[0]!.cursor - 1 : page.nextCursor
      await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.remoteTombstones, this.db.meta, this.db.outbox, this.db.conflicts, this.db.labels], async () => {
        if (this.generation !== generation) return
        const current = await this.db.meta.get('sync')
        if (current && String(current.epoch) !== String(meta.epoch)) return
        const sections: RankSection[] = []
        for (const event of events) {
          if (current && event.cursor <= current.cursor) continue
          if (event.resourceType === 'reminder' || event.kind === 'note.reminder-filter') {
            const update = event.payload as { noteId: string; hasReminder: boolean }
            await this.db.notes.update(update.noteId, { hasReminder: update.hasReminder })
            await this.db.remoteNotes.update(update.noteId, { hasReminder: update.hasReminder })
            continue
          }
          if (event.resourceType === 'label') {
            const label = event.payload as Label & { deleted?: boolean; noteRevisions?: Array<{ id: string; fromRevision: number; toRevision: number }> }
            if ((current?.labelReceipts?.[label.id]?.cursor ?? 0) > event.cursor) continue
            if (event.kind === 'label.deleted') {
              await this.db.labels.delete(label.id)
              await this.removeLabelFromOutbox(label.id, label.noteRevisions)
              for (const table of [this.db.notes, this.db.remoteNotes]) {
                const assigned = await table.filter((note) => note.labelIds.includes(label.id)).toArray()
                for (const note of assigned) await table.put({ ...note, labelIds: note.labelIds.filter((id) => id !== label.id) })
              }
            } else {
              await this.db.labels.put(label)
            }
            continue
          }
          if (event.resourceType === 'processing_job' && event.kind === 'processing.completed') {
            const payload = event.payload as { noteUpdates?: Array<{ id: string; extractedText: string }> }
            for (const update of payload.noteUpdates ?? []) {
              const local = await this.db.notes.get(update.id)
              const remote = await this.db.remoteNotes.get(update.id)
              if (local) await this.db.notes.put({ ...local, extractedText: update.extractedText })
              if (remote) await this.db.remoteNotes.put({ ...remote, extractedText: update.extractedText })
            }
            continue
          }
          if (event.resourceType !== 'note') continue
          const incoming = eventNote(event)
          const remote = incoming && withoutDeletedLabels(incoming, current?.labelReceipts)
          const previous = remote ? await this.db.remoteNotes.get(remote.id) : undefined
          if (previous && remote && (event.kind === 'note.purged' || previous.rank !== remote.rank || !sameSection(previous, remote))) {
            sections.push(rankSection(previous))
            if (event.kind !== 'note.purged') sections.push(rankSection(remote))
          }
          if (remote && (event.kind === 'note.purged' || remote.trashed)) await this.db.remoteTombstones.put({ id: remote.id, epoch: meta.epoch, cursor: event.cursor })
          else if (remote) await this.db.remoteTombstones.delete(remote.id)
          if (event.kind === 'note.purged' && remote) {
            await this.db.remoteNotes.delete(remote.id)
            const local = await this.db.notes.get(remote.id)
            const pending = await this.db.outbox.where('noteId').equals(remote.id).first()
            for (const move of await this.db.outbox.where('noteId').equals(remote.id).toArray()) if (move.kind === 'reorder') {
              const source = move.rankSection ?? move.authoredBase ?? local
              if (source) sections.push(rankSection(source))
            }
            const conflict = await this.db.conflicts.get(remote.id)
            if ((local || conflict) && (pending || conflict)) {
              await this.db.conflicts.put({
                ...conflict, noteId: remote.id, local: conflict?.local ?? local!, remote: null,
                createdAt: conflict?.createdAt ?? new Date().toISOString()
              })
              await this.db.outbox.where('noteId').equals(remote.id).delete()
            } else await this.db.notes.delete(remote.id)
            continue
          }
          const local = await this.db.notes.get(remote?.id ?? '')
          const pending = await this.db.outbox.where('noteId').equals(remote?.id ?? '').first()
          const conflict = await this.db.conflicts.get(remote?.id ?? '')
          if (conflict) await this.db.conflicts.put({ ...conflict, remote: remote && !remote.trashed ? remote : null })
          if (remote && !remote.trashed) await this.db.remoteNotes.put(remote)
          else if (remote) await this.db.remoteNotes.delete(remote.id)
          if (!pending && !conflict && remote) {
            await this.db.notes.put({ ...remote, localEpoch: meta.epoch,
              ...(local && local.localWriteId === event.operationId && sameNoteBase(local, remote) ? { localWriteId: local.localWriteId } : {}) })
          }
        }
        await this.reconcileRanks(sections)
        if (current) {
          const nextCursor = Math.max(current.cursor, durableCursor)
          await this.db.meta.put({ ...current, cursor: nextCursor, labelReceipts: outstandingLabelReceipts(current, meta.epoch, nextCursor) })
        }
      })
      cursor = page.nextCursor
      hasMore = page.hasMore
    } while (hasMore && this.generation === generation)
    if (this.generation === generation) await this.status('synced')
  }

  captureClosed(note: LocalNote) {
    if (this.binding.active && note.localWriteId) this.runInBackground(this.flush(note.localWriteId))
  }

  async flush(closedWrite?: string): Promise<void> {
    const generation = this.generation
    if (this.flushing) {
      await this.flushing
      if (closedWrite && this.generation === generation && this.binding.active) await this.flush(closedWrite)
      return
    }
    this.flushing = this.flushWithLock(generation, closedWrite).finally(() => { this.flushing = null })
    return this.flushing
  }

  private async flushWithLock(generation: number, closedWrite?: string) {
    if (!this.binding.active) return
    if (this.generation !== generation) return
    if (navigator.locks) {
      await navigator.locks.request(`openkeep-sync-${this.db.accountId}`, { ifAvailable: true }, async (lock) => {
        if (lock && this.generation === generation) await this.flushInternal(generation, closedWrite)
      })
    } else if (this.generation === generation) {
      await this.flushInternal(generation, closedWrite)
    }
  }

  private async flushInternal(generation: number, closedWrite?: string) {
    if (!navigator.onLine) return
    let meta = await this.db.meta.get('sync')
    if (!meta || this.generation !== generation) return
    await this.status('syncing')
    const blocked = new Set<string>()
    while (this.generation === generation) {
      const operation = await this.db.transaction('rw', [this.db.outbox, this.db.remoteNotes, this.db.notes, this.db.summaries], async () => {
        const next = (await this.db.outbox.orderBy('queueOrder').toArray()).find((item) => !blocked.has(item.noteId))
        if (!next) return undefined
        if (next.status === 'rejected') {
          if (!await this.renewRejectedHead(next)) blocked.add(next.noteId)
          return null
        }
        if (next.epoch !== undefined && String(next.epoch) !== String(meta!.epoch)) return next
        // Closing a capture ends the typing delay for that exact write. A later
        // change to the same note has its own ID and keeps its normal deadline.
        if (!next.dispatched && next.operationId !== closedWrite && next.automaticUntil && this.automaticDelay(next.automaticUntil) > 0) {
          blocked.add(next.noteId)
          this.scheduleAutomaticFlush(next.automaticUntil)
          return null
        }
        if (!next.dispatched && next.kind !== 'create' && next.baseRevision === 0 && next.predecessorId) {
          blocked.add(next.noteId)
          return null
        }
        next.status = 'sending'
        next.dispatched = true
        await this.db.outbox.put(next)
        return next
      })
      if (operation === null) continue
      if (!operation) break
      if (operation.epoch !== undefined && String(operation.epoch) !== String(meta.epoch)) {
        await this.bootstrap(generation)
        meta = (await this.db.meta.get('sync'))!
        continue
      }
      if (this.generation !== generation) return
      try {
        const options = { epoch: meta.epoch, originEpoch: operation.epoch, queuedAt: operation.queuedAt, accountId: this.db.accountId }
        let result: NoteResponse | { id: string; deleted: true; revision: number; cursor: number; epoch: number | string }
        if (operation.kind === 'create') result = await apiCreate(operation.payload as CreateNoteInput, operation.operationId, options)
        else if (operation.kind === 'update') result = await apiUpdate(operation.noteId, operation.baseRevision, operation.payload as Record<string, unknown>, operation.operationId, options)
        else if (operation.kind === 'convert') {
          const payload = operation.payload as { source: string; metadata?: Record<string, unknown>; itemIdMode?: 'operation' }
          result = await apiConvert(operation.noteId, payload.source, operation.baseRevision, operation.operationId, options, payload.metadata, payload.itemIdMode)
        }
        else if (operation.kind === 'convert-to-text') {
          const payload = operation.payload as { metadata?: Record<string, unknown> }
          result = await apiConvertToText(operation.noteId, operation.baseRevision, operation.operationId, options, payload.metadata)
        }
        else if (operation.kind === 'restore') result = await restoreNoteRequest(operation.noteId, operation.baseRevision, operation.operationId, options)
        else if (operation.kind === 'purge') result = await purgeNoteRequest(operation.noteId, operation.baseRevision, operation.operationId, options)
        else if (operation.kind === 'reorder') {
          const payload = operation.payload as { targetId: string; direction: 'before' | 'after' }
          result = await reorderNoteRequest(operation.noteId, payload.targetId, payload.direction, operation.baseRevision, operation.operationId, options)
          const replay = await this.db.meta.get('sync')
          // A dense move publishes the sibling ranks before the moved note's receipt cursor.
          if (replay && String(replay.epoch) === String(result.epoch) && replay.cursor + 1 < result.cursor) {
            try { await this.catchUp(generation) }
            catch (cause) {
              if (this.generation !== generation) return
              await this.db.outbox.update(operation.operationId, { status: 'pending' })
              blocked.add(operation.noteId)
              this.handleUnexpected(cause)
              continue
            }
          }
        } else result = await apiTrash(operation.noteId, operation.baseRevision, operation.operationId, options)
        if (this.generation !== generation) return
        if (await this.applyAcknowledgement(operation, result, generation) === 'awaiting-replay') blocked.add(operation.noteId)
      } catch (error) {
        if (this.generation !== generation) return
        await this.db.outbox.update(operation.operationId, { status: 'pending' })
        if (operation.kind === 'convert' && error instanceof ApiError && [400, 403, 404, 409, 412, 422].includes(error.status) && error.code !== 'STALE_EPOCH') await this.preserveRejectedConversion(operation)
        if (operation.conflictSourceId && error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_CHANGED')) {
          await this.status('auth-required', 'Log in to the original account to reconcile the pending copy. Its identity and draft remain on this device.')
          break
        }
        if (operation.conflictSourceId && error instanceof ApiError && ['OPERATION_RECONCILIATION_REQUIRED', 'NOTE_EXISTS'].includes(error.code)) {
          try {
            if (await this.reconcileConflictCopy(operation, generation)) continue
          } catch (reconciliationError) { this.handleUnexpected(reconciliationError) }
          break
        }
        if (operation.conflictSourceId && error instanceof ApiError && [400, 403, 404, 409, 412, 422].includes(error.status) && error.code !== 'STALE_EPOCH') {
          await this.db.transaction('rw', [this.db.conflicts, this.db.outbox, this.db.notes, this.db.summaries], async () => {
            const conflict = await this.db.conflicts.get(operation.conflictSourceId!)
            if (conflict) await this.db.conflicts.put({ ...conflict, copyNoteId: undefined, copyError: 'The copy could not be committed. Your original draft is still available. Check its files and retry.' })
            await this.db.outbox.delete(operation.operationId)
            await this.db.notes.delete(operation.noteId)
          })
          continue
        }
        if (operation.kind === 'reorder' && error instanceof ApiError && [400, 404, 409, 412, 422].includes(error.status) && error.code !== 'STALE_EPOCH') {
          await this.reconcileFailedMove(operation, error.code, generation)
          continue
        }
        if (error instanceof ApiError && [400, 422].includes(error.status)) {
          await this.db.outbox.update(operation.operationId, { status: 'rejected', rejection: error.message })
          await this.status('error', 'The server rejected this change. Its exact input is saved on this device. Edit the note and save again to correct it.')
          continue
        }
        if (error instanceof ApiError && ['STALE_REVISION', 'NOTE_DELETED', 'NOTE_NOT_FOUND', 'CONVERSION_NOT_APPLICABLE', 'CONVERSION_REQUIRED', 'LABEL_NOT_FOUND', 'OPERATION_RECONCILIATION_REQUIRED'].includes(error.code)) {
          await this.recordConflict(operation, error.code, generation)
          continue
        }
        if (error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_CHANGED')) await this.status('auth-required', 'Log in to the original account to sync. Pending edits remain on this device.')
        else if (error instanceof ApiError && error.code === 'STALE_EPOCH') {
          await this.bootstrap(generation)
          meta = (await this.db.meta.get('sync'))!
          continue
        } else await this.status(navigator.onLine ? 'error' : 'offline', 'Changes are safe on this device. Sync will retry.')
        if (error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_CHANGED')) break
        blocked.add(operation.noteId)
      }
    }
    if (this.generation === generation && await this.db.outbox.count() === 0) await this.status('synced')
    else if (this.generation === generation && await this.db.outbox.filter((operation) => operation.status === 'rejected').count()) {
      await this.status('error', 'A rejected change is saved on this device. Edit the note and save again to correct it.')
    }
  }

  private async preserveRejectedConversion(operation: OutboxOperation) {
    await this.db.transaction('rw', [this.db.drafts, this.db.notes, this.db.remoteNotes], async () => {
      const key = `rejected:${operation.operationId}`
      if (await this.db.drafts.get(key)) return
      const base = operation.authoredBase ?? await this.db.remoteNotes.get(operation.noteId)
      const local = await this.db.notes.get(operation.noteId) ?? base
      if (!base || !local) return
      const payload = operation.payload as { source: string }
      await this.db.drafts.put({ key, token: crypto.randomUUID(), accountId: this.db.accountId, noteId: operation.noteId,
        baseNote: base, epoch: operation.epoch, queuedAt: operation.queuedAt, replacesOperationId: operation.operationId, updatedAt: new Date().toISOString(),
        values: { title: local.title, color: local.color, background: local.background, items: local.checklist ?? [], labelIds: local.labelIds,
          attachmentIds: local.attachmentIds, drawing: local.drawing, audioAttachmentId: local.audioAttachmentId,
          sourceMode: true, sourceDraft: payload.source, richDocument: base.document ?? emptyDocument() } })
    })
  }

  private async reconcileRanks(sections: RankSection[]) {
    const unique = [...new Map(sections.map((section) => [JSON.stringify(rankSection(section)), section])).values()]
    if (!unique.length) return
    const local = await this.db.notes.toArray()
    const remote = new Map((await this.db.remoteNotes.toArray()).map((note) => [note.id, note]))
    const moves = (await this.db.outbox.orderBy('queueOrder').toArray()).filter((operation) => operation.kind === 'reorder')
    for (const section of unique) {
      const notes = local.filter((note) => sameSection(note, section))
      const ranked = new Map(notes.map((note) => [note.id, { ...note, rank: remote.get(note.id)?.rank ?? note.rank }]))
      for (const move of moves) {
        const payload = move.payload as { targetId: string; direction: 'before' | 'after' }
        if (!ranked.has(move.noteId) || !ranked.has(payload.targetId)) continue
        for (const change of manualMove([...ranked.values()], move.noteId, payload.targetId, payload.direction).ranks) ranked.get(change.id)!.rank = change.rank
      }
      for (const note of notes) if (note.rank !== ranked.get(note.id)!.rank) await this.db.notes.update(note.id, { rank: ranked.get(note.id)!.rank })
    }
  }

  private async reconcileFailedMove(operation: OutboxOperation, code: string, generation: number) {
    await this.catchUp(generation)
    if (this.generation !== generation) return
    let stale = false
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.outbox], async () => {
      if (!await this.db.outbox.get(operation.operationId)) return
      const remote = await this.db.remoteNotes.get(operation.noteId)
      stale = !remote || remote.trashed || remote.revision !== operation.baseRevision
      await this.db.outbox.delete(operation.operationId)
      const source = operation.rankSection ?? operation.authoredBase ?? await this.db.notes.get(operation.noteId)
      const queued = await this.db.outbox.orderBy('queueOrder').toArray()
      if (source) await this.reconcileRanks([rankSection(source)])
      const next = queued.find((item) => item.noteId === operation.noteId)
      if (!stale && next && !next.dispatched && next.predecessorId === operation.operationId) await this.db.outbox.update(next.operationId, { predecessorId: undefined })
    })
    if (stale) await this.recordConflict(operation, code, generation)
    else await this.status('error', 'The move could not be applied. Server order is restored and later edits remain queued.')
  }

  private async reconcileConflictCopy(operation: OutboxOperation, generation: number) {
    let remote: Note
    try { remote = await apiGet(operation.noteId) }
    catch (error) {
      if (this.generation !== generation) return false
      if (error instanceof ApiError && error.status === 404 && error.code === 'NOTE_NOT_FOUND') {
        // Absence is authoritative. Keep the proposed ID; only renew the expired operation.
        await this.db.transaction('rw', this.db.outbox, async () => {
          if (this.generation !== generation) return
          await this.db.outbox.put({ ...operation, operationId: crypto.randomUUID(), queuedAt: this.queuedTimestamp(), status: 'pending' })
          await this.db.outbox.delete(operation.operationId)
        })
        return this.generation === generation
      }
      if (error instanceof ApiError && error.code === 'NOTE_DELETED') {
        await this.db.transaction('rw', [this.db.conflicts, this.db.outbox], async () => {
          if (this.generation !== generation) return
          const conflict = await this.db.conflicts.get(operation.conflictSourceId!)
          if (conflict && this.generation === generation) await this.db.conflicts.put({ ...conflict, copyNoteId: undefined,
            copyError: 'The previous copy was permanently deleted. Your draft is still here. Choose Keep local as a copy to create another copy.' })
          await this.db.outbox.delete(operation.operationId)
        })
        return this.generation === generation
      }
      throw error
    }
    if (this.generation !== generation) return false
    if (copyMatches(remote, operation.payload as CreateNoteInput)) {
      const meta = await this.db.meta.get('sync')
      if (!meta) return false
      await this.applyAcknowledgement(operation, { ...remote, epoch: meta.epoch, cursor: meta.cursor }, generation)
      return true
    }
    // The proposal exists but changed. Move the preserved draft to a conflict on
    // that ID instead of creating a second note or discarding either version.
    let reconciled = false
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.conflicts, this.db.outbox], async () => {
      if (this.generation !== generation) return
      const source = await this.db.conflicts.get(operation.conflictSourceId!)
      if (!source || this.generation !== generation) return
      const originalRemote = await this.db.remoteNotes.get(source.noteId)
      if (originalRemote) await this.db.notes.put(originalRemote)
      else await this.db.notes.delete(source.noteId)
      const local = { ...source.local, id: remote.id }
      await this.db.remoteNotes.put(remote)
      await this.db.notes.put(local)
      await this.db.conflicts.delete(source.noteId)
      await this.db.conflicts.put({ noteId: remote.id, local, remote: remote.trashed ? null : remote, createdAt: source.createdAt,
        copyError: 'The existing copy changed on the server. Compare both versions before resolving this draft.' })
      await this.db.outbox.delete(operation.operationId)
      reconciled = true
    })
    return reconciled && this.generation === generation
  }

  private async applyAcknowledgement(operation: OutboxOperation, result: NoteResponse | { id: string; deleted: true; revision: number; cursor: number; epoch: number | string }, generation: number) {
    if (this.generation !== generation) return
    return this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.remoteTombstones, this.db.outbox, this.db.meta, this.db.conflicts], async () => {
      if (this.generation !== generation) return
      const activeMeta = await this.db.meta.get('sync')
      if (activeMeta && String(activeMeta.epoch) !== String(result.epoch)) return
      const durable = await this.db.outbox.get(operation.operationId)
      if (!durable || durable.noteId !== operation.noteId || durable.kind !== operation.kind || durable.baseRevision !== operation.baseRevision || JSON.stringify(durable.payload) !== JSON.stringify(operation.payload)) return
      if (operation.kind === 'reorder' && (!activeMeta || activeMeta.cursor + 1 < result.cursor)) {
        await this.db.outbox.update(operation.operationId, { status: 'pending' })
        return 'awaiting-replay' as const
      }
      await this.db.outbox.delete(operation.operationId)
      const tombstone = await this.db.remoteTombstones.get(operation.noteId)
      if (tombstone && String(tombstone.epoch) === String(result.epoch) && tombstone.cursor > result.cursor) {
        if (operation.rankSection) await this.reconcileRanks([operation.rankSection])
        return
      }
      const conflict = await this.db.conflicts.get(operation.noteId)
      const local = await this.db.notes.get(operation.noteId)
      const successors = await this.db.outbox.where('noteId').equals(operation.noteId).sortBy('queueOrder')
      const [next] = successors
      const removedSections: RankSection[] = []
      if ('deleted' in result) {
        const pending = await this.db.outbox.where('noteId').equals(operation.noteId).toArray()
        for (const move of pending.filter((item) => item.kind === 'reorder')) {
          const source = move.rankSection ?? move.authoredBase ?? local
          if (source) removedSections.push(rankSection(source))
        }
        if (local && (next || conflict)) await this.db.conflicts.put({ ...conflict, noteId: operation.noteId, local: conflict?.local ?? local, remote: null, createdAt: conflict?.createdAt ?? new Date().toISOString() })
        else if (!conflict) await this.db.notes.delete(operation.noteId)
        await this.db.outbox.where('noteId').equals(operation.noteId).delete()
        await this.db.remoteNotes.delete(operation.noteId)
        await this.db.remoteTombstones.put({ id: operation.noteId, epoch: result.epoch, cursor: result.cursor })
      } else {
        const existingRemote = await this.db.remoteNotes.get(operation.noteId)
        const latestRemote = withoutDeletedLabels(existingRemote && existingRemote.revision > result.revision ? existingRemote : result, activeMeta?.labelReceipts)
        await this.db.remoteNotes.put(latestRemote)
        const preserveLocal = local && (next || conflict)
        if (local && preserveLocal) {
          const follows = next?.predecessorId === operation.operationId
          let localEpoch = local.localEpoch
          if (!conflict && follows && next?.epoch === undefined && result.epoch === 1 && activeMeta?.epoch === 1 && (durable.epoch ?? 1) === 1) {
            // This receipt establishes the original lineage for edits queued behind it before bootstrap.
            let predecessor = operation.operationId
            for (const successor of successors) {
              if (successor.predecessorId !== predecessor || successor.dispatched || successor.status !== 'pending' || successor.epoch !== undefined) break
              await this.db.outbox.update(successor.operationId, { epoch: 1 })
              if (local.localWriteId === successor.operationId && localEpoch === undefined) localEpoch = 1
              predecessor = successor.operationId
            }
          }
          await this.db.notes.put({ ...local, localEpoch, ...(follows ? { revision: Math.max(local.revision, result.revision) } : {}) })
          if (next && !next.dispatched && follows) await this.db.outbox.update(next.operationId, { baseRevision: result.revision, predecessorId: undefined,
            ...(next.authoredBase ? { authoredBase: { ...next.authoredBase, revision: result.revision } } : {}) })
        } else {
          await this.db.notes.put({ ...latestRemote, localEpoch: result.epoch,
            ...(latestRemote.revision === result.revision ? { localWriteId: operation.operationId } : {}) })
        }
      }
      const currentMeta = await this.db.meta.get('sync')
      if (operation.conflictSourceId) {
        const remote = await this.db.remoteNotes.get(operation.conflictSourceId)
        if (remote) await this.db.notes.put(remote)
        else await this.db.notes.delete(operation.conflictSourceId)
        await this.db.conflicts.delete(operation.conflictSourceId)
      }
      if (operation.kind === 'reorder') {
        const section = operation.rankSection ?? operation.authoredBase ?? local
        if (section) await this.reconcileRanks([rankSection(section)])
      }
      await this.reconcileRanks(removedSections)
      await this.db.meta.put({
        ...currentMeta,
        key: 'sync', accountId: this.db.accountId, epoch: result.epoch,
        cursor: currentMeta?.cursor ?? 0, initialized: true
      })
    })
  }

  private async removeLabelFromOutbox(labelId: string, revisions: Array<{ id: string; fromRevision: number; toRevision: number }> = []) {
    const operations = await this.db.outbox.toArray()
    for (const operation of operations) {
      if (operation.dispatched || operation.status !== 'pending' || typeof operation.payload !== 'object' || !operation.payload || !('labelIds' in operation.payload) || !Array.isArray(operation.payload.labelIds) || !operation.payload.labelIds.includes(labelId)) continue
      const labelIds = operation.payload.labelIds.filter((id) => id !== labelId)
      const changed = revisions.find((note) => note.id === operation.noteId && note.fromRevision === operation.baseRevision)
      const operationId = crypto.randomUUID()
      await this.db.outbox.put({ ...operation, operationId, baseRevision: changed?.toRevision ?? operation.baseRevision, payload: { ...operation.payload, labelIds } })
      await this.db.outbox.delete(operation.operationId)
      await this.retargetPredecessors(operation.noteId, [operation.operationId], operationId)
    }
  }

  private async recordConflict(operation: OutboxOperation, code: string, generation: number) {
    let remote: Note | null = null
    try {
      remote = await apiGet(operation.noteId)
    } catch (error) {
      if (!(error instanceof ApiError) || ![404, 409].includes(error.status)) throw error
    }
    if (this.generation !== generation) return
    if (remote?.trashed) remote = null
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.outbox, this.db.conflicts], async () => {
      if (this.generation !== generation) return
      const local = await this.db.notes.get(operation.noteId)
      if (!local || this.generation !== generation) return
      const sections = (await this.db.outbox.where('noteId').equals(operation.noteId).toArray()).filter((item) => item.kind === 'reorder')
        .map((move) => rankSection(move.rankSection ?? move.authoredBase ?? local))
      const conflict: Conflict = { noteId: operation.noteId, local, remote, createdAt: new Date().toISOString() }
      await this.db.conflicts.put(conflict)
      await this.db.outbox.where('noteId').equals(operation.noteId).delete()
      if (remote) {
        await this.db.remoteNotes.put(remote)
        await this.db.notes.put(local)
      }
      await this.reconcileRanks(sections)
    })
    await this.status('error', `Sync conflict (${code}). Both versions are preserved.`)
  }

  async restore(note: Note, operationId: string) {
    await this.commitEdit(note, { ...note, trashed: false, updatedAt: new Date().toISOString() }, 'restore', {}, operationId)
  }

  async purge(note: Note, operationId: string) {
    await this.commitEdit(note, { ...note }, 'purge', {}, operationId)
  }

  async reorder(note: Note, target: Pick<Note, 'id' | 'pinned' | 'archived' | 'trashed'>, direction: 'before' | 'after', operationId: string) {
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.outbox, this.db.meta], async () => {
      const epoch = (note as LocalNote).localEpoch ?? (await this.db.meta.get('sync'))?.epoch
      const current = await this.db.notes.get(note.id)
      const baseRevision = authoredRevision(note, current, epoch)
      const tail = (await this.db.outbox.where('noteId').equals(note.id).sortBy('queueOrder')).at(-1)
      if (tail && (!current || !sameEditingBase(current, note) || baseRevision !== current.revision || String(tail.epoch) !== String(epoch))) throw new Error('The note changed before this move. Reopen it before moving it.')
      if (note.id === target.id || note.pinned !== target.pinned || note.archived !== target.archived || note.trashed !== target.trashed) throw new Error('Move notes within the same pin and board section.')
      const section = await this.db.notes.filter((item) => item.pinned === note.pinned && item.archived === note.archived && item.trashed === note.trashed).toArray()
      const move = manualMove(section, note.id, target.id, direction)
      const byId = new Map(section.map((item) => [item.id, item]))
      await this.db.notes.bulkPut(move.ranks.map((change) => ({ ...byId.get(change.id)!, rank: change.rank, ...(change.id === note.id ? { revision: baseRevision, localEpoch: epoch, localWriteId: operationId } : {}) })))
      await this.db.outbox.put({
        accountId: this.db.accountId, epoch, operationId, noteId: note.id, kind: 'reorder', payload: { targetId: target.id, direction },
        baseRevision, authoredBase: note, rankSection: rankSection(note), predecessorId: tail?.operationId,
        queuedAt: this.queuedTimestamp(), queueOrder: await this.nextQueueOrder(), status: 'pending'
      })
    })
    await this.status('saved')
    this.runInBackground(this.flush())
  }

  async createLabel(name: string, intentEpoch?: number | string) {
    const generation = this.generation
    const epoch = intentEpoch ?? (await this.db.meta.get('sync'))?.epoch
    if (epoch === undefined) throw new Error('Wait for account synchronization before creating a label.')
    if (this.generation !== generation) throw new Error('The account changed before the label could be created.')
    const label = await createLabelRequest(name, crypto.randomUUID(), { epoch })
    return this.applyLabelReceipt(label, epoch, generation)
  }

  private applyLabelReceipt(label: Label & { epoch: number | string; cursor: number }, epoch: number | string, generation: number) {
    if (this.generation !== generation) throw new Error('The account changed before the label could be saved locally.')
    return this.db.transaction('rw', [this.db.labels, this.db.meta], async () => {
      if (this.generation !== generation) throw new Error('The account changed before the label could be saved locally.')
      const meta = await this.db.meta.get('sync')
      if (!meta || String(meta.epoch) !== String(epoch) || String(label.epoch) !== String(epoch)) throw new Error('The server was restored while the label change was pending. Review the current labels before trying again.')
      const current = await this.db.labels.get(label.id)
      if (current && current.revision > label.revision) return current
      if (Math.max(meta?.cursor ?? 0, meta?.labelReceipts?.[label.id]?.cursor ?? 0) >= label.cursor) {
        if (!current) throw new Error('This label was deleted while the change was pending. Choose or create another label.')
        return current
      }
      await this.db.labels.put(label)
      await this.db.meta.put({ ...meta, labelReceipts: { ...meta.labelReceipts, [label.id]: { cursor: label.cursor, label } } })
      return label
    })
  }

  async renameLabel(label: Label, name: string) {
    const generation = this.generation
    const epoch = (await this.db.meta.get('sync'))?.epoch
    if (epoch === undefined || generation !== this.generation) throw new Error('Wait for account synchronization before renaming a label.')
    const updated = await renameLabelRequest(label.id, name, label.revision, crypto.randomUUID(), { epoch })
    return this.applyLabelReceipt(updated, epoch, generation)
  }

  async deleteLabel(label: Label) {
    const generation = this.generation
    const epoch = (await this.db.meta.get('sync'))?.epoch
    if (epoch === undefined || generation !== this.generation) throw new Error('Wait for account synchronization before deleting a label.')
    const result = await deleteLabelRequest(label.id, label.revision, crypto.randomUUID(), { epoch })
    if (this.generation !== generation) return
    await this.db.transaction('rw', [this.db.labels, this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.outbox, this.db.meta], async () => {
      if (this.generation !== generation) return
      const meta = await this.db.meta.get('sync')
      if (!meta || String(epoch) !== String(meta.epoch) || String(result.epoch) !== String(epoch)) throw new Error('The server was restored while the label deletion was pending. Review the current labels before trying again.')
      if (Math.max(meta.cursor, meta.labelReceipts?.[label.id]?.cursor ?? 0) >= result.cursor) return
      await this.db.meta.put({ ...meta, labelReceipts: { ...meta.labelReceipts, [label.id]: { cursor: result.cursor, label: null } } })
      await this.db.labels.delete(label.id)
      await this.removeLabelFromOutbox(label.id, result.noteRevisions)
      for (const table of [this.db.notes, this.db.remoteNotes]) {
        const assigned = await table.filter((note) => note.labelIds.includes(label.id)).toArray()
        for (const note of assigned) await table.put({ ...note, labelIds: note.labelIds.filter((id) => id !== label.id) })
      }
    })
  }

  async keepServer(noteId: string) {
    await this.db.transaction('rw', [this.db.notes, this.db.summaries, this.db.remoteNotes, this.db.conflicts], async () => {
      if ((await this.db.conflicts.get(noteId))?.copyNoteId) throw new Error('Wait for the pending copy to finish syncing before resolving this conflict.')
      const remote = await this.db.remoteNotes.get(noteId)
      if (remote) await this.db.notes.put(remote)
      else await this.db.notes.delete(noteId)
      await this.db.conflicts.delete(noteId)
    })
  }

  async keepAsCopy(noteId: string, acceptUnavailable = false) {
    const generation = this.generation
    const conflict = await this.db.conflicts.get(noteId)
    if (!conflict) return
    if (conflict.copyNoteId) { await this.flush(); return }
    const refs = [...new Set([...conflict.local.attachmentIds, ...(conflict.local.audioAttachmentId ? [conflict.local.audioAttachmentId] : []), ...(conflict.local.drawing?.backgroundAttachmentId ? [conflict.local.drawing.backgroundAttachmentId] : [])])]
    const unavailable: string[] = []
    for (const id of refs) {
      const response = await accountFetch(`/api/v1/attachments/${id}`, { method: 'HEAD' }, this.db.accountId)
      if (response.status === 404) unavailable.push(id)
      else if (!response.ok) throw await this.responseError(response)
    }
    if (this.generation !== generation) return
    await this.db.conflicts.update(noteId, { unavailableAttachmentIds: unavailable })
    if (unavailable.length && (!acceptUnavailable || unavailable.some((id) => !conflict.unavailableAttachmentIds?.includes(id)))) return
    const input = conflictCopyInput(conflict.local)
    const labels = new Set((await this.db.labels.toArray()).map((label) => label.id))
    input.labelIds = (input.labelIds ?? []).filter((id) => labels.has(id))
    input.attachmentIds = (input.attachmentIds ?? []).filter((id) => !unavailable.includes(id))
    if (input.audioAttachmentId && unavailable.includes(input.audioAttachmentId)) delete input.audioAttachmentId
    if (input.drawing?.backgroundAttachmentId && unavailable.includes(input.drawing.backgroundAttachmentId)) {
      input.drawing = { ...input.drawing, backgroundAttachmentId: null }
    }
    if (input.drawing?.previewAttachmentId && unavailable.includes(input.drawing.previewAttachmentId)) {
      input.drawing = { ...input.drawing, previewAttachmentId: null }
    }
    await this.capture(input, crypto.randomUUID(), noteId)
    await this.flush()
  }

  private async responseError(response: Response) {
    const body = await response.json().catch(() => ({}))
    return new ApiError(response.status, body.code ?? 'NETWORK_ERROR', body.message ?? 'The sync request failed.')
  }

  private connectEvents(generation = this.generation) {
    if (this.generation !== generation) return
    const metaReady = this.db.meta.get('sync')
    this.runInBackground(metaReady.then((meta) => {
      if (!meta || this.generation !== generation) return
      this.events?.close()
      const events = new EventSource(`/api/v1/sync/events?epoch=${meta.epoch}&after=${meta.cursor}&accountId=${encodeURIComponent(this.db.accountId)}`)
      this.events = events
      const current = () => this.generation === generation && this.events === events
      events.addEventListener('change', () => {
        if (current()) this.runInBackground(this.catchUp(generation))
      })
      events.addEventListener('sync-error', (event) => {
        if (!current()) return
        // Polling reopens a missing stream after replay succeeds. A closed
        // EventSource left in this.events would prevent that reconnection.
        events.close()
        this.events = null
        const code = JSON.parse((event as MessageEvent).data).code
        if (code === 'STALE_EPOCH' || code === 'RESYNC_REQUIRED') this.runInBackground(this.bootstrap(generation))
        if (code === 'AUTHENTICATION_REQUIRED') void this.status('auth-required', 'Log in again to sync. Pending edits remain on this device.')
      })
      events.onerror = () => {
        if (!current()) return
        if (events.readyState === EventSource.CLOSED) this.events = null
        void this.status(navigator.onLine ? 'error' : 'offline', 'Live updates are reconnecting. Replay remains available.')
      }
    }))
  }

  private handleUnexpected(error: unknown) {
    if (error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_CHANGED')) {
      void this.status('auth-required', 'Log in again to sync. Pending edits remain on this device.')
    } else if (error instanceof Error && error.name === 'QuotaExceededError') {
      void this.status('error', 'Pinlea ran out of browser storage. Free up space on this device and retry sync.')
    } else {
      void this.status(navigator.onLine ? 'error' : 'offline', 'Sync will retry. Pending edits remain on this device.')
    }
  }
}
