import type { ChecklistItem, ContentDocument, DrawingDocument } from '@openkeep/content'

export type NoteRow = {
  has_reminder?: boolean
  owner_id: string
  id: string
  type: 'text' | 'checklist'
  title: string
  document: unknown
  checklist: unknown
  plain_text: string
  color: string
  background: string | null
  revision: number
  pinned: boolean
  archived: boolean
  trashed_at: Date | null
  label_ids: string[]
  rank: number
  attachment_ids: string[]
  drawing: unknown
  audio_attachment_id: string | null
  extracted_text: string
  created_at: Date
  updated_at: Date
}

export function toNote(row: NoteRow) {
  return {
    ...(row.has_reminder === undefined ? {} : { hasReminder: row.has_reminder }),
    id: row.id,
    title: row.title,
    plainText: row.plain_text,
    type: row.type,
    color: row.color,
    background: row.background,
    revision: row.revision,
    pinned: row.pinned,
    archived: row.archived,
    trashed: row.trashed_at !== null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    document: row.document as ContentDocument | null,
    checklist: row.checklist as ChecklistItem[] | null,
    labelIds: row.label_ids,
    rank: row.rank,
    attachmentIds: row.attachment_ids,
    extractedText: row.extracted_text,
    drawing: row.drawing as DrawingDocument | null,
    audioAttachmentId: row.audio_attachment_id
  }
}
