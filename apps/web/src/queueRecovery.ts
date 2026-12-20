import { contentToPlainText, emptyDocument, markdownToContent, validateContent, type ContentDocument } from '@openkeep/content'
import type { Note } from '@openkeep/contracts'
import type { LocalDraft, OutboxOperation } from './local'

export type RecoveryCopyIntent = { kind: 'note' } | { kind: 'literal-source'; source: string }

export function rawSourceDocument(source: string): ContentDocument {
  return { version: 1, document: { type: 'doc', content: [{ type: 'codeBlock', attrs: { language: null },
    content: source ? [{ type: 'text', text: source }] : [] }] } }
}

// This is a recovery preview. The original request remains available verbatim.
export function recoveryNote(base: Note, operation: OutboxOperation): Note {
  const payload = operation.payload as Record<string, unknown>
  const metadata = operation.kind === 'convert' ? payload.metadata as Record<string, unknown> ?? {} : payload
  const note = { ...base, revision: operation.baseRevision }
  for (const key of ['title', 'color', 'background', 'pinned', 'archived', 'labelIds', 'attachmentIds', 'drawing', 'audioAttachmentId'] as const) {
    if (key in metadata) Object.assign(note, { [key]: metadata[key] })
  }
  if (operation.kind === 'create' && payload.type === 'checklist') { note.type = 'checklist'; note.document = null; note.checklist = [] }
  const content = payload.content as { format?: string; value?: unknown } | undefined
  if (content) {
    try {
      note.document = content.format === 'markdown' ? markdownToContent(String(content.value)) : validateContent(content.value as ContentDocument)
      note.plainText = contentToPlainText(note.document)
    } catch { /* Keep the raw request even if the old content cannot be rendered. */ }
  }
  if (Array.isArray(payload.checklist)) { note.checklist = payload.checklist as Note['checklist']; note.plainText = note.checklist!.map((item) => item.text).join('\n') }
  return note
}

export function queueRecoveryDraft(operation: OutboxOperation, base: Note, reason: string, visible?: Note): LocalDraft {
  const note = visible ?? recoveryNote(base, operation)
  const content = (operation.payload as Record<string, unknown>).content as { format?: string; value?: unknown } | undefined
  const source = visible ? undefined : operation.kind === 'convert' ? (operation.payload as { source: string }).source : content?.format === 'markdown' ? content.value : undefined
  return {
    key: `queue-recovery:${operation.operationId}${visible ? ':visible' : ''}`, token: crypto.randomUUID(),
    accountId: operation.accountId, noteId: operation.noteId, epoch: operation.epoch, queuedAt: operation.queuedAt,
    baseNote: { ...base, type: note.type, revision: operation.baseRevision }, updatedAt: new Date().toISOString(),
    recoveryOperation: operation, recoveryReason: reason,
    values: { title: note.title, items: note.checklist ?? [], color: note.color, background: note.background,
      labelIds: note.labelIds, attachmentIds: note.attachmentIds, drawing: note.drawing, audioAttachmentId: note.audioAttachmentId,
      pinned: note.pinned, archived: note.archived, sourceMode: typeof source === 'string', sourceDraft: source ?? '', richDocument: note.document ?? emptyDocument() }
  }
}
