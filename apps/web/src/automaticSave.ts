import { liveQuery } from 'dexie'
import { contentToPlainText, markdownToContent, type ContentDocument, type ChecklistItem, type DrawingDocument } from '@openkeep/content'
import type { Note } from '@openkeep/contracts'
import type { CreateNoteInput } from './api'
import type { AccountDatabase, DraftReceipt, LocalDraft, LocalNote } from './local'
import { checklistHint, checklistLimit, exceedsTitleLimit, itemTextLimit, titleHint } from './noteLimits'

export type AutomaticValues = {
  type: 'text' | 'checklist'; title: string; sourceMode: boolean; sourceDraft: string; richDocument: ContentDocument
  items: ChecklistItem[]; color: string; background: string | null; labelIds: string[]; attachmentIds: string[]
  drawing: DrawingDocument | null; drawingPreviewSource: string; audioAttachmentId: string | null; pinned?: boolean; archived?: boolean; body?: string
}
export type AutomaticPersistence = {
  ownBase: (note: Note) => Promise<LocalNote>
  synchronize?: () => Promise<void>
  create: (input: CreateNoteInput, key: string, receipt: DraftReceipt) => Promise<LocalNote>
  save: (note: Note, input: Record<string, unknown>, key: string, receipt?: DraftReceipt) => Promise<LocalNote>
}
export type AutomaticState = { working: boolean; error: string; durable: boolean; base: LocalNote | null }
export function drawingSource(value: DrawingDocument | null) {
  return value ? JSON.stringify({ version: value.version, width: value.width, height: value.height, backgroundAttachmentId: value.backgroundAttachmentId, strokes: value.strokes }) : ''
}
export function automaticInput(values: AutomaticValues, base: Note | null) {
  // The full draft is already on this device. Leave it intact for correction.
  if (exceedsTitleLimit(values.title)) throw new Error(titleHint)
  if (values.type === 'checklist') {
    if (values.items.length > checklistLimit) throw new Error(checklistHint)
    if (values.items.some(item => item.text.length > itemTextLimit)) throw new Error('Shorten the highlighted checklist item before saving.')
  }
  const incompleteDrawing = Boolean(values.drawing && drawingSource(values.drawing) !== values.drawingPreviewSource)
  return { input: {
    ...(values.pinned === undefined ? {} : { pinned: values.pinned }), ...(values.archived === undefined ? {} : { archived: values.archived }),
    title: values.title, color: values.color, background: values.background, labelIds: values.labelIds,
    attachmentIds: values.attachmentIds, audioAttachmentId: values.audioAttachmentId,
    ...((incompleteDrawing ? base?.drawing : values.drawing) ? { drawing: incompleteDrawing ? base!.drawing : values.drawing } : {}),
    ...(values.type === 'text' ? { content: { format: 'json', value: values.sourceMode ? markdownToContent(values.sourceDraft) : values.richDocument } }
      : { checklist: values.items })
  }, incompleteDrawing }
}

export class AutomaticSave {
  private latest: { version: number; values: AutomaticValues } | null = null
  private version = 0
  private processed = 0
  private active: Promise<void> | null = null
  private key: string
  private token: string | undefined
  private session = crypto.randomUUID()
  private epoch: number | string | undefined
  private queuedAt: string
  private first = true
  private lastJson = ''
  private releaseLock: (() => void) | undefined
  private ready: Promise<void>
  private durableVersion = 0
  private error = ''
  base: LocalNote | null
  onChange: (state: AutomaticState) => void = () => {}

  constructor(private options: { db: AccountDatabase; persistence: AutomaticPersistence; noteId: string; base: LocalNote | null; epoch?: number | string | undefined; recovered?: LocalDraft | null; kind: 'capture' | 'editor'; resumeOnly?: boolean; timestamp: () => string }) {
    this.base = options.base
    this.epoch = options.recovered ? options.recovered.epoch : options.epoch
    this.queuedAt = options.recovered?.queuedAt ?? options.timestamp()
    this.key = options.recovered?.key ?? `automatic:${options.noteId}:${this.session}`
    this.token = options.recovered?.token
    this.ready = Promise.resolve()
  }
  private unavailable = false
  private started = false
  private beginSession() {
    if (this.started) return
    this.started = true
    this.ready = new Promise<void>((resolve, reject) => {
      if (!navigator.locks) { resolve(); return }
      void navigator.locks.request(`openkeep-editor-${this.key}`, { ifAvailable: true }, async (lock) => {
        if (!lock && this.options.resumeOnly) { this.unavailable = true; resolve(); return }
        if (!lock) { this.key = `automatic:${this.options.noteId}:${this.session}`; this.token = undefined; resolve(); return }
        await new Promise<void>((release) => { this.releaseLock = release; resolve() })
      }).catch(reject)
    })
  }
  offer(values: AutomaticValues) {
    const json = JSON.stringify(values)
    if (json === this.lastJson) return
    this.lastJson = json
    this.latest = { version: ++this.version, values: structuredClone(values) }
    this.error = ''
    this.start()
  }
  retry() { if (this.latest) { this.latest.version = ++this.version; this.error = ''; this.start() } }
  private publish() { this.onChange({ working: this.processed < this.version, error: this.error, durable: this.durableVersion >= this.version, base: this.base }) }
  private start() {
    this.publish()
    if (this.active) return
    this.active = this.run().finally(() => { this.active = null; this.publish(); if (this.processed < this.version) this.start() })
  }
  private async run() {
    this.beginSession()
    try {
      await this.ready
    } catch {
      this.started = false
      this.error = 'Could not open the editor lock. Keep this note open and retry saving.'
      this.processed = this.version
      return
    }
    if (this.unavailable) { this.processed = this.version; return }
    while (this.latest && this.processed < this.latest.version) {
      const snapshot = this.latest
      let receipt: DraftReceipt | undefined
      try {
        // A live acknowledgement can arrive while the draft is being written.
        // Keep this draft and its queued change on the same editing base.
        const original = this.base
        const base = original ? await this.options.persistence.ownBase(original) : null
        if (this.base === original) this.base = base
        const operationId = base ? crypto.randomUUID() : this.options.noteId
        receipt = await this.options.db.transaction('rw', [this.options.db.drafts, this.options.db.meta], async () => {
          if (this.first && this.epoch === undefined && !this.options.recovered) this.epoch = (await this.options.db.meta.get('sync'))?.epoch
          this.first = false
          const existing = await this.options.db.drafts.get(this.key)
          if (this.options.resumeOnly && (!existing || existing.token !== this.token)) return undefined
          if (existing && existing.token !== this.token) this.key = `automatic:${this.options.noteId}:${this.session}:${crypto.randomUUID()}`
          const token = crypto.randomUUID()
          const row: LocalDraft = { key: this.key, token, accountId: this.options.db.accountId, noteId: base?.id ?? this.options.noteId,
            baseNote: base, epoch: base?.localEpoch ?? this.epoch, queuedAt: this.queuedAt,
            values: snapshot.values, updatedAt: new Date().toISOString(), automatic: { kind: this.options.kind, session: this.session, operationId } }
          await this.options.db.drafts.put(row); this.token = token
          return { key: row.key, token, epoch: row.epoch, queuedAt: row.queuedAt }
        })
        if (!receipt) { this.processed = snapshot.version; continue }
        this.durableVersion = snapshot.version
        const hasContent = snapshot.values.type === 'text'
          ? (snapshot.values.sourceMode ? snapshot.values.sourceDraft.trim() : contentToPlainText(snapshot.values.richDocument).trim())
          : snapshot.values.items.some((item) => item.text.trim())
        if (!base && !snapshot.values.title.trim() && !hasContent && !snapshot.values.attachmentIds.length && !snapshot.values.audioAttachmentId && !snapshot.values.drawing) {
          await this.options.db.transaction('rw', this.options.db.drafts, async () => { if ((await this.options.db.drafts.get(receipt!.key))?.token === receipt!.token) await this.options.db.drafts.delete(receipt!.key) }); this.processed = snapshot.version; continue
        }
        const { input, incompleteDrawing } = automaticInput(snapshot.values, base)
        if (!base && incompleteDrawing) {
          this.processed = snapshot.version
          this.publish()
          continue
        }
        if (base && await this.options.db.conflicts.get(base.id)) throw new Error('This note has changes from another device. Both versions are preserved. Close this note to compare them.')
        let saved: LocalNote
        if (!base) {
          const createInput: Record<string, unknown> = { ...input, id: this.options.noteId, type: snapshot.values.type }
          if (!createInput.audioAttachmentId) delete createInput.audioAttachmentId
          saved = await this.options.persistence.create(createInput as CreateNoteInput, operationId, receipt)
        } else saved = await this.options.persistence.save(base, input, operationId, incompleteDrawing ? undefined : receipt)
        this.base = saved
        if (incompleteDrawing) await this.options.db.drafts.update(receipt.key, (row) => { if (row.token === receipt!.token) row.baseNote = saved })
        this.error = ''
      } catch (cause) {
        this.error = cause instanceof Error ? cause.message : cause && typeof cause === 'object' && 'message' in cause ? String(cause.message) : 'These changes could not be saved. Try again.'
        if (receipt) await this.options.db.drafts.update(receipt.key, (row) => { if (row.token === receipt!.token && row.automatic) row.automatic.error = this.error }).catch(() => {})
      }
      this.processed = snapshot.version
      this.publish()
    }
  }
  async preservedConversion(): Promise<{ base: LocalNote | null; receipt: DraftReceipt } | undefined> {
    const row = await this.options.db.drafts.get(this.key)
    if (!row || row.token !== this.token || this.durableVersion < this.version) return undefined
    return { base: row.baseNote ? { ...row.baseNote, localEpoch: row.epoch } : null, receipt: { key: row.key, token: row.token, epoch: row.epoch, queuedAt: row.queuedAt } }
  }
  watchBase() {
    const subscription = liveQuery(() => this.options.db.notes.get(this.base?.id ?? this.options.noteId)).subscribe(() => { void this.refreshBase() })
    return () => subscription.unsubscribe()
  }
  async refreshBase() {
    const original = this.base
    if (original) {
      const current = await this.options.persistence.ownBase(original)
      if (this.base === original) { this.base = current; this.publish() }
    }
    return this.base
  }
  async markError(message: string) {
    this.error = message
    if (this.token) {
      await this.options.db.drafts.update(this.key, (row) => {
        if (row.token === this.token && row.automatic) row.automatic.error = message
      }).catch(() => {})
    }
    this.publish()
  }
  async flush() {
    while (this.active) await this.active
    return { durable: this.durableVersion >= this.version, error: this.error, base: this.base }
  }
  dispose() { void this.flush().finally(() => this.releaseLock?.()) }
}


export async function resumeAutomaticEdits(db: AccountDatabase, persistence: AutomaticPersistence, timestamp: () => string) {
  const rows = await db.drafts.toArray()
  for (const row of rows) {
    if (!row.automatic || row.automatic.error || row.accountId !== db.accountId) continue
    if (!navigator.locks && Date.now() - Date.parse(row.updatedAt) < 2000) continue
    const values = row.values as AutomaticValues
    if (!values.richDocument || !['text', 'checklist'].includes(values.type)) continue
    if (values.drawing && drawingSource(values.drawing) !== values.drawingPreviewSource) continue
    const session = new AutomaticSave({ db, persistence, noteId: row.noteId, base: row.baseNote ? { ...row.baseNote, localEpoch: row.epoch } : null,
      epoch: row.epoch, recovered: row, kind: row.automatic.kind, timestamp, resumeOnly: true })
    try { session.offer(values); await session.flush() } finally { session.dispose() }
  }
}
