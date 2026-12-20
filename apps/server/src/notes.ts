import { randomUUID } from 'node:crypto'
import { manualMove, searchTerms, type NoteQuery } from '@openkeep/contracts'
import { sql, type Kysely, type SqlBool } from 'kysely'
import type { Database } from '@openkeep/db'
import {
  checklistToDocument,
  contentToPlainText,
  emptyDocument,
  markdownToChecklist,
  markdownToContent,
  validateChecklist,
  validateContent,
  validateCanonicalContent,
  validateDrawing,
  type ChecklistItem,
  type ContentDocument,
  type DrawingDocument
} from '@openkeep/content'
import { Problem } from './problem'
import { validateLabelIds } from './labels'
import { validateAttachments, validateAudioAttachment, validateDrawingAttachments } from './media'
import { refreshDerivedText } from '@openkeep/processing'
import { pauseRemindersForNote, resumeRemindersForNote } from './reminders'
import { commitWithReceipt } from './sync'
import { toNote, type NoteRow } from './note-presenter'
import { forgetResourcePayloads } from './retention'
import { retireUnusedAttachments } from './media'
import { scrubRetiredImportReports } from './import-retention'

type ContentInput = { format: 'json'; value: ContentDocument } | { format: 'markdown'; value: string }

export type NoteInput = {
  id?: string
  type: 'text' | 'checklist'
  title: string
  content?: ContentInput | undefined
  checklist?: ChecklistItem[] | undefined
  color?: string
  background?: string | null
  pinned?: boolean
  archived?: boolean
  labelIds?: string[] | undefined
  attachmentIds?: string[] | undefined
  drawing?: DrawingDocument | undefined
  audioAttachmentId?: string | null | undefined
  createdAt?: string | undefined
  updatedAt?: string | undefined
  revision?: number | undefined
  rank?: number | undefined
  trashedAt?: string | undefined
}

export type NoteUpdate = Partial<Omit<NoteInput, 'id'>>
export type NoteSyncOptions = { epoch?: number | string | undefined; originEpoch?: number | string | undefined; queuedAt?: string | undefined }

function normalizeContent(input: ContentInput | undefined, restoreCanonical = false) {
  if (!input) return emptyDocument()
  return input.format === 'markdown' ? markdownToContent(input.value) : restoreCanonical ? validateCanonicalContent(input.value) : validateContent(input.value)
}

function normalizeNote(input: NoteInput, restoreCanonical = false) {
  if (input.type === 'text' && input.checklist) {
    throw new Problem(422, 'INVALID_NOTE_CONTENT', 'A text note cannot contain checklist items.')
  }
  if (input.type === 'checklist' && input.content) {
    throw new Problem(422, 'INVALID_NOTE_CONTENT', 'A checklist note cannot contain a rich-text document.')
  }
  if (input.type === 'text') {
    const document = normalizeContent(input.content, restoreCanonical)
    return { document, checklist: null as ChecklistItem[] | null, plainText: contentToPlainText(document) }
  }
  const checklist = validateChecklist(input.checklist ?? [])
  return { document: null as ContentDocument | null, checklist, plainText: checklist.map((item) => item.text).join('\n') }
}

async function currentNote(db: Kysely<Database>, ownerId: string, noteId: string, lock = false) {
  let query = db.selectFrom('notes').selectAll().where('owner_id', '=', ownerId).where('id', '=', noteId)
  if (lock) query = query.forUpdate()
  const note = await query.executeTakeFirst()
  if (note) return note
  const retired = await db.selectFrom('retired_ids').select('id')
    .where('owner_id', '=', ownerId).where('id', '=', noteId).executeTakeFirst()
  if (retired) throw new Problem(409, 'NOTE_DELETED', 'The note was permanently deleted and cannot be recreated.')
  throw new Problem(404, 'NOTE_NOT_FOUND', 'The note was not found.')
}

async function storePreviousRevision(trx: Kysely<Database>, note: NoteRow) {
  await trx.insertInto('note_revisions').values({
    owner_id: note.owner_id,
    note_id: note.id,
    revision: note.revision,
    title: note.title,
    document: note.document ? JSON.stringify(note.document) : undefined,
    checklist: note.checklist ? JSON.stringify(note.checklist) : undefined
  }).execute()
}

async function retainDrawingPreview(trx: Kysely<Database>, note: NoteRow) {
  const id = (note.drawing as DrawingDocument | null)?.previewAttachmentId
  if (id) {
    await trx.insertInto('drawing_previews').values({ owner_id: note.owner_id, note_id: note.id, attachment_id: id })
      .onConflict((conflict) => conflict.doNothing()).execute()
    // Ordinary consumers may predate the first explicit preview association.
    await sql`INSERT INTO drawing_previews(owner_id, note_id, attachment_id)
      SELECT owner_id, id, ${id} FROM notes WHERE owner_id = ${note.owner_id} AND ${id} = ANY(attachment_ids)
      ON CONFLICT DO NOTHING`.execute(trx)
  }
  if (note.attachment_ids.length) await sql`INSERT INTO drawing_previews(owner_id, note_id, attachment_id)
    SELECT DISTINCT owner_id, ${note.id}, attachment_id FROM drawing_previews
    WHERE owner_id = ${note.owner_id} AND attachment_id = ANY(${note.attachment_ids}::text[])
    ON CONFLICT DO NOTHING`.execute(trx)
}

export async function createNote(db: Kysely<Database>, ownerId: string, input: NoteInput, operationId: string, options: NoteSyncOptions = {}, imported?: { preserveCanonicalContent: true }) {
  const normalized = normalizeNote(input, imported?.preserveCanonicalContent)
  const id = input.id ?? randomUUID()
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes', payload: input, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const existing = await trx.selectFrom('notes').select('id').where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirst()
      if (existing) throw new Problem(409, 'NOTE_EXISTS', 'A note with this client ID already exists.')
      const retired = await trx.selectFrom('retired_ids').select('id').where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirst()
      if (retired) throw new Problem(409, 'NOTE_DELETED', 'A retired note ID cannot be recreated.')
      await validateLabelIds(trx, ownerId, input.labelIds ?? [])
      await validateAttachments(trx, ownerId, input.attachmentIds ?? [])
      if (input.drawing) await validateDrawingAttachments(trx, ownerId, input.drawing, input.attachmentIds ?? [])
      if (input.audioAttachmentId) await validateAudioAttachment(trx, ownerId, input.audioAttachmentId)
      const created = await trx.insertInto('notes').values({
        owner_id: ownerId,
        id,
        type: input.type,
        title: input.title,
        document: normalized.document ? JSON.stringify(normalized.document) : undefined,
        checklist: normalized.checklist ? JSON.stringify(normalized.checklist) : undefined,
        plain_text: normalized.plainText,
        color: input.color ?? 'neutral',
        background: input.background ?? null,
        pinned: input.pinned ?? false,
        archived: input.archived ?? false,
        rank: input.rank ?? 0,
        trashed_at: input.trashedAt ? new Date(input.trashedAt) : null,
        label_ids: input.labelIds ?? [],
        attachment_ids: input.attachmentIds ?? [],
        drawing: input.drawing ? JSON.stringify(validateDrawing(input.drawing)) : undefined,
        audio_attachment_id: input.audioAttachmentId ?? null,
        ...(input.createdAt ? { created_at: new Date(input.createdAt) } : {}),
        ...(input.updatedAt ? { updated_at: new Date(input.updatedAt) } : {}),
        ...(input.revision ? { revision: input.revision } : {})
      }).returningAll().executeTakeFirstOrThrow()
      await retainDrawingPreview(trx, created)
      if (created.attachment_ids.length || created.audio_attachment_id) {
        await refreshDerivedText(trx, ownerId, id)
        const derived = await trx.selectFrom('notes').select('extracted_text').where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirstOrThrow()
        created.extracted_text = derived.extracted_text
      }
      return {
        result: toNote(created), resourceType: 'note', resourceId: id,
        revision: created.revision, kind: 'note.created', eventPayload: toNote(created)
      }
    }
  })
}

export async function updateNote(db: Kysely<Database>, ownerId: string, noteId: string, input: NoteUpdate, revision: number, operationId: string, options: NoteSyncOptions = {}, allowTypeChange = false) {
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes/update', payload: { noteId, revision, input }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (current.trashed_at) throw new Problem(409, 'NOTE_DELETED', 'A deleted note cannot be edited.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      if (!allowTypeChange && input.type && input.type !== current.type) {
        throw new Problem(409, 'CONVERSION_REQUIRED', 'Use the explicit conversion action to change note type.')
      }
      const type = input.type ?? current.type
      const normalized = normalizeNote({
        type,
        title: input.title ?? current.title,
        content: input.content ?? (type === 'text' ? { format: 'json', value: current.document as ContentDocument } : undefined),
        checklist: input.checklist ?? (type === 'checklist' ? current.checklist as ChecklistItem[] : undefined)
      })
      if (input.labelIds) await validateLabelIds(trx, ownerId, input.labelIds)
      if (input.attachmentIds) await validateAttachments(trx, ownerId, input.attachmentIds)
      const drawing = (input.drawing ?? current.drawing) as DrawingDocument | null
      if (drawing) await validateDrawingAttachments(trx, ownerId, drawing, input.attachmentIds ?? current.attachment_ids)
      if (input.audioAttachmentId) await validateAudioAttachment(trx, ownerId, input.audioAttachmentId)
      await storePreviousRevision(trx, current)
      await retainDrawingPreview(trx, current)
      const updated = await trx.updateTable('notes').set({
        type,
        title: input.title ?? current.title,
        document: normalized.document ? JSON.stringify(normalized.document) : null,
        checklist: normalized.checklist ? JSON.stringify(normalized.checklist) : null,
        plain_text: normalized.plainText,
        color: input.color ?? current.color,
        background: input.background === undefined ? current.background : input.background,
        pinned: input.pinned ?? current.pinned,
        archived: input.archived ?? current.archived,
        label_ids: input.labelIds ?? current.label_ids,
        attachment_ids: input.attachmentIds ?? current.attachment_ids,
        drawing: input.drawing === undefined ? (current.drawing === null ? null : JSON.stringify(current.drawing)) : JSON.stringify(validateDrawing(input.drawing)),
        audio_attachment_id: input.audioAttachmentId === undefined ? current.audio_attachment_id : input.audioAttachmentId,
        revision: revision + 1,
        updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      await retainDrawingPreview(trx, updated)
      if (input.attachmentIds || input.audioAttachmentId !== undefined) {
        await refreshDerivedText(trx, ownerId, noteId)
        const derived = await trx.selectFrom('notes').select('extracted_text').where('owner_id', '=', ownerId).where('id', '=', noteId).executeTakeFirstOrThrow()
        updated.extracted_text = derived.extracted_text
      }
      return {
        result: toNote(updated), resourceType: 'note', resourceId: noteId,
        revision: updated.revision, kind: 'note.updated', eventPayload: toNote(updated)
      }
    }
  })
}

export async function getNote(db: Kysely<Database>, ownerId: string, noteId: string) {
  return toNote(await currentNote(db, ownerId, noteId))
}

export async function listNotes(db: Kysely<Database>, ownerId: string, options: { archived: boolean; cursor?: string | undefined; limit: number }) {
  let offset = 0
  if (options.cursor) {
    try {
      offset = JSON.parse(Buffer.from(options.cursor, 'base64url').toString()).offset
      if (!Number.isInteger(offset) || offset < 0) throw new Error()
    } catch {
      throw new Problem(400, 'INVALID_CURSOR', 'The list cursor is invalid.')
    }
  }
  const rows = await db.selectFrom('notes').selectAll()
    .where('owner_id', '=', ownerId)
    .where('archived', '=', options.archived)
    .where('trashed_at', 'is', null)
    .orderBy('pinned', 'desc').orderBy('updated_at', 'desc').orderBy('id')
    .offset(offset).limit(options.limit + 1).execute()
  const notes = rows.slice(0, options.limit).map(toNote)
  return {
    notes,
    nextCursor: rows.length > options.limit
      ? Buffer.from(JSON.stringify({ offset: offset + options.limit })).toString('base64url')
      : null
  }
}

export async function convertNoteToChecklist(db: Kysely<Database>, ownerId: string, noteId: string, source: string, revision: number, operationId: string, options: NoteSyncOptions = {}, metadata: Omit<NoteUpdate, 'type' | 'content' | 'checklist'> = {}, itemIdMode?: 'operation') {
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes/convert-to-checklist', payload: { noteId, source, revision, ...(Object.keys(metadata).length ? { metadata } : {}), ...(itemIdMode ? { itemIdMode } : {}) }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (current.trashed_at) throw new Problem(409, 'NOTE_TRASHED', 'Restore a trashed note before converting it.')
      if (current.type !== 'text') throw new Problem(409, 'CONVERSION_NOT_APPLICABLE', 'Only text notes can be converted to checklists.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      const checklist = markdownToChecklist(source, noteId, itemIdMode === 'operation' ? { operationId } : revision + 1)
      if (metadata.labelIds) await validateLabelIds(trx, ownerId, metadata.labelIds)
      if (metadata.attachmentIds) await validateAttachments(trx, ownerId, metadata.attachmentIds)
      if (metadata.audioAttachmentId) await validateAudioAttachment(trx, ownerId, metadata.audioAttachmentId)
      const drawing = metadata.drawing === undefined ? current.drawing as DrawingDocument | null : validateDrawing(metadata.drawing)
      if (drawing) await validateDrawingAttachments(trx, ownerId, drawing, metadata.attachmentIds ?? current.attachment_ids)
      await storePreviousRevision(trx, current)
      await retainDrawingPreview(trx, current)
      const updated = await trx.updateTable('notes').set({
        type: 'checklist', document: null, checklist: JSON.stringify(checklist),
        title: metadata.title ?? current.title, color: metadata.color ?? current.color,
        background: metadata.background === undefined ? current.background : metadata.background,
        pinned: metadata.pinned ?? current.pinned, archived: metadata.archived ?? current.archived,
        label_ids: metadata.labelIds ?? current.label_ids, attachment_ids: metadata.attachmentIds ?? current.attachment_ids,
        drawing: drawing === null ? null : JSON.stringify(drawing),
        audio_attachment_id: metadata.audioAttachmentId === undefined ? current.audio_attachment_id : metadata.audioAttachmentId,
        plain_text: checklist.map((item) => item.text).join('\n'),
        revision: revision + 1, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      await retainDrawingPreview(trx, updated)
      if (metadata.attachmentIds || metadata.audioAttachmentId !== undefined) {
        await refreshDerivedText(trx, ownerId, noteId)
        updated.extracted_text = (await trx.selectFrom('notes').select('extracted_text').where('owner_id', '=', ownerId).where('id', '=', noteId).executeTakeFirstOrThrow()).extracted_text
      }
      return {
        result: toNote(updated), resourceType: 'note', resourceId: noteId,
        revision: updated.revision, kind: 'note.converted', eventPayload: toNote(updated)
      }
    }
  })
}

export async function convertNoteToText(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, operationId: string, options: NoteSyncOptions = {}, metadata: Omit<NoteUpdate, 'type' | 'content' | 'checklist'> = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes/convert-to-text', payload: { noteId, revision, ...(Object.keys(metadata).length ? { metadata } : {}) }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (current.trashed_at) throw new Problem(409, 'NOTE_TRASHED', 'Restore a trashed note before converting it.')
      if (current.type !== 'checklist') throw new Problem(409, 'CONVERSION_NOT_APPLICABLE', 'Only checklist notes can be converted to text.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      const document = checklistToDocument((current.checklist ?? []) as ChecklistItem[])
      if (metadata.labelIds) await validateLabelIds(trx, ownerId, metadata.labelIds)
      if (metadata.attachmentIds) await validateAttachments(trx, ownerId, metadata.attachmentIds)
      if (metadata.audioAttachmentId) await validateAudioAttachment(trx, ownerId, metadata.audioAttachmentId)
      const drawing = metadata.drawing === undefined ? current.drawing as DrawingDocument | null : validateDrawing(metadata.drawing)
      if (drawing) await validateDrawingAttachments(trx, ownerId, drawing, metadata.attachmentIds ?? current.attachment_ids)
      await storePreviousRevision(trx, current)
      await retainDrawingPreview(trx, current)
      const updated = await trx.updateTable('notes').set({
        type: 'text', document: JSON.stringify(document), checklist: null,
        title: metadata.title ?? current.title, color: metadata.color ?? current.color,
        background: metadata.background === undefined ? current.background : metadata.background,
        pinned: metadata.pinned ?? current.pinned, archived: metadata.archived ?? current.archived,
        label_ids: metadata.labelIds ?? current.label_ids, attachment_ids: metadata.attachmentIds ?? current.attachment_ids,
        drawing: drawing === null ? null : JSON.stringify(drawing),
        audio_attachment_id: metadata.audioAttachmentId === undefined ? current.audio_attachment_id : metadata.audioAttachmentId,
        plain_text: contentToPlainText(document),
        revision: revision + 1, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      await retainDrawingPreview(trx, updated)
      if (metadata.attachmentIds || metadata.audioAttachmentId !== undefined) {
        await refreshDerivedText(trx, ownerId, noteId)
        updated.extracted_text = (await trx.selectFrom('notes').select('extracted_text').where('owner_id', '=', ownerId).where('id', '=', noteId).executeTakeFirstOrThrow()).extracted_text
      }
      return {
        result: toNote(updated), resourceType: 'note', resourceId: noteId,
        revision: updated.revision, kind: 'note.converted', eventPayload: toNote(updated)
      }
    }
  })
}

export async function deleteNote(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, operationId: string, permanent: boolean, options: NoteSyncOptions = {}) {
  return commitWithReceipt<ReturnType<typeof toNote> | { id: string; deleted: true; revision: number }>(db, {
    ownerId, operationId, endpoint: permanent ? '/notes/purge' : '/notes/trash',
    payload: { noteId, revision, permanent }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      if (permanent) {
        const backgroundId = (current.drawing as DrawingDocument | null)?.backgroundAttachmentId
        const previewId = (current.drawing as DrawingDocument | null)?.previewAttachmentId
        const previews = await trx.selectFrom('drawing_previews').select('attachment_id').where('owner_id', '=', ownerId).where('note_id', '=', noteId).execute()
        const attachmentIds = [...new Set([...current.attachment_ids, ...(current.audio_attachment_id ? [current.audio_attachment_id] : []), ...(backgroundId ? [backgroundId] : []), ...(previewId ? [previewId] : []), ...previews.map((row) => row.attachment_id)])]
        await trx.insertInto('retired_ids').values({ owner_id: ownerId, id: noteId }).execute()
        await trx.deleteFrom('notes').where('owner_id', '=', ownerId).where('id', '=', noteId).execute()
        await scrubRetiredImportReports(trx, ownerId)
        const retiredAttachments = await retireUnusedAttachments(trx, ownerId, attachmentIds)
        await forgetResourcePayloads(trx, ownerId, [{ type: 'note', id: noteId }, ...retiredAttachments])
        return {
          result: { id: noteId, deleted: true, revision: revision + 1 },
          resourceType: 'note', resourceId: noteId, revision: revision + 1,
          kind: 'note.purged', eventPayload: { id: noteId, trashed: true }
        }
      }
      if (current.trashed_at) throw new Problem(409, 'NOTE_DELETED', 'The note is already deleted.')
      await storePreviousRevision(trx, current)
      const updated = await trx.updateTable('notes').set({
        trashed_at: new Date(), revision: revision + 1, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      await pauseRemindersForNote(trx, ownerId, noteId)
      return {
        result: toNote(updated), resourceType: 'note', resourceId: noteId,
        revision: updated.revision, kind: 'note.deleted', eventPayload: toNote(updated)
      }
    }
  })
}

export function trashNote(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, operationId: string, options: NoteSyncOptions = {}) {
  return deleteNote(db, ownerId, noteId, revision, operationId, false, options) as Promise<ReturnType<typeof toNote> & { cursor: number; epoch: number | string }>
}

export function purgeNote(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, operationId: string, options: NoteSyncOptions = {}) {
  return deleteNote(db, ownerId, noteId, revision, operationId, true, options) as Promise<{ id: string; deleted: true; revision: number; cursor: number; epoch: number | string }>
}

export async function searchNotes(db: Kysely<Database>, ownerId: string, filters: NoteQuery & {
  cursor?: string | undefined
  limit?: number | undefined
}) {
  let offset = 0
  if (filters.cursor) {
    try {
      offset = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString()).offset
      if (!Number.isInteger(offset) || offset < 0) throw new Error()
    } catch {
      throw new Problem(400, 'INVALID_CURSOR', 'The search cursor is invalid.')
    }
  }
  const limit = filters.limit ?? 50
  const reminder = sql<boolean>`EXISTS (SELECT 1 FROM reminders r WHERE r.owner_id = notes.owner_id AND r.note_id = notes.id AND r.status IN ('scheduled', 'paused'))`
  let query = db.selectFrom('notes').selectAll().select(reminder.as('has_reminder')).where('owner_id', '=', ownerId)
  const terms = searchTerms(filters.q ?? '')
  if (terms.length) query = query.where(sql<SqlBool>`search_terms @> ${terms}::text[]`)
  if (filters.reminder !== undefined) query = query.where(sql<boolean>`${reminder} = ${filters.reminder}`)
  const url = sql<boolean>`(title || ' ' || plain_text ~* '(https?://|mailto:)' OR COALESCE(document::text, '') ~* '"href"[[:space:]]*:[[:space:]]*"(https?://|mailto:)')`
  if (filters.url !== undefined) query = query.where(sql<boolean>`${url} = ${filters.url}`)
  if (filters.media === 'audio') query = query.where('audio_attachment_id', 'is not', null)
  else if (filters.media === 'drawing') query = query.where('drawing', 'is not', null)
  else if (filters.media === 'image') query = query.where(sql<boolean>`EXISTS (SELECT 1 FROM unnest(attachment_ids) a WHERE a IS DISTINCT FROM audio_attachment_id)`)
  else if (filters.media === 'any') query = query.where(sql<boolean>`(cardinality(attachment_ids) > 0 OR audio_attachment_id IS NOT NULL OR drawing IS NOT NULL)`)
  if (filters.labelId) query = query.where(sql<SqlBool>`label_ids @> ARRAY[${filters.labelId}]::text[]`)
  if (filters.color) query = query.where('color', '=', filters.color)
  if (filters.type) query = query.where('type', '=', filters.type)
  if (filters.state === 'trashed') query = query.where('trashed_at', 'is not', null)
  else {
    query = query.where('trashed_at', 'is', null)
    if (filters.state === 'archived') query = query.where('archived', '=', true)
    else query = query.where('archived', '=', false)
  }
  query = query.orderBy('pinned', 'desc')
  query = filters.sort === 'manual' ? query.orderBy('rank').orderBy('created_at')
    : filters.sort === 'created' ? query.orderBy('created_at', 'desc') : query.orderBy('updated_at', 'desc')
  const rows = await query.orderBy('id')
    .offset(offset).limit(limit + 1).execute()
  return {
    notes: rows.slice(0, limit).map(toNote),
    nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ offset: offset + limit })).toString('base64url') : null
  }
}

export async function restoreNote(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, operationId: string, options: NoteSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes/restore', payload: { noteId, revision }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (!current.trashed_at) throw new Problem(409, 'NOT_TRASHED', 'The note is not in trash.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      const updated = await trx.updateTable('notes').set({
        trashed_at: null, revision: revision + 1, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      await resumeRemindersForNote(trx, ownerId, noteId)
      return { result: toNote(updated), resourceType: 'note', resourceId: noteId, revision: updated.revision, kind: 'note.restored', eventPayload: toNote(updated) }
    }
  })
}

export async function reorderNote(db: Kysely<Database>, ownerId: string, noteId: string, targetId: string, direction: 'before' | 'after', revision: number, operationId: string, options: NoteSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, endpoint: '/notes/reorder', payload: { noteId, targetId, direction, revision }, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch,
    write: async (trx) => {
      const current = await currentNote(trx, ownerId, noteId, true)
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The note changed since it was read.')
      const target = await currentNote(trx, ownerId, targetId, true)
      if (current.pinned !== target.pinned || current.archived !== target.archived || Boolean(current.trashed_at) !== Boolean(target.trashed_at)) {
        throw new Problem(409, 'INCOMPATIBLE_REORDER', 'Notes can only be reordered within the same board section.')
      }
      const section = await trx.selectFrom('notes').selectAll().where('owner_id', '=', ownerId)
        .where('pinned', '=', current.pinned).where('archived', '=', current.archived)
        .where('trashed_at', current.trashed_at ? 'is not' : 'is', null)
        .orderBy('rank').orderBy('created_at').orderBy('id').forUpdate().execute()
      if (noteId === targetId) throw new Problem(422, 'INVALID_REORDER', 'Choose another note as the destination.')
      const move = manualMove(section.map((note) => ({ ...note, createdAt: note.created_at.toISOString() })), noteId, targetId, direction)
      const rank = move.ranks.find((note) => note.id === noteId)!.rank
      if (move.ranks.length > 1) {
        const byId = new Map(section.map((note) => [note.id, note]))
        const stream = await trx.selectFrom('owner_streams').select(['next_cursor', 'sync_epoch']).where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
        let cursor = Number(stream.next_cursor)
        let moved = current
        for (const change of move.ranks) {
          const note = byId.get(change.id)!
          await storePreviousRevision(trx, note)
          const updated = await trx.updateTable('notes').set({
            rank: change.rank, revision: note.revision + 1, updated_at: new Date()
          }).where('owner_id', '=', ownerId).where('id', '=', note.id).returningAll().executeTakeFirstOrThrow()
          if (note.id === noteId) moved = updated
          else {
            await trx.insertInto('events').values({
              owner_id: ownerId, cursor, epoch: stream.sync_epoch, operation_id: operationId,
              resource_type: 'note', resource_id: note.id, revision: updated.revision,
              kind: 'note.reordered', payload: JSON.stringify(toNote(updated))
            }).execute()
            cursor += 1
          }
        }
        await trx.updateTable('owner_streams').set({ next_cursor: cursor }).where('owner_id', '=', ownerId).execute()
        return { result: toNote(moved), resourceType: 'note', resourceId: noteId, revision: moved.revision, kind: 'note.reordered', eventPayload: toNote(moved) }
      }
      const updated = await trx.updateTable('notes').set({
        rank, revision: revision + 1, updated_at: new Date()
      }).where('owner_id', '=', ownerId).where('id', '=', noteId).returningAll().executeTakeFirstOrThrow()
      return { result: toNote(updated), resourceType: 'note', resourceId: noteId, revision: updated.revision, kind: 'note.reordered', eventPayload: toNote(updated) }
    }
  })
}

export async function batchNotes(db: Kysely<Database>, ownerId: string, actions: Array<{
  id: string
  action: 'archive' | 'unarchive' | 'trash' | 'restore' | 'purge'
  expectedRevision: number
  operationId: string
}>, options: NoteSyncOptions = {}) {
  const results: Array<{ id: string; ok: boolean; code?: string; result?: unknown }> = []
  for (const action of actions) {
    try {
      let result: unknown
      if (action.action === 'archive' || action.action === 'unarchive') {
        result = await updateNote(db, ownerId, action.id, { archived: action.action === 'archive' }, action.expectedRevision, action.operationId, options)
      } else if (action.action === 'trash') result = await trashNote(db, ownerId, action.id, action.expectedRevision, action.operationId, options)
      else if (action.action === 'restore') result = await restoreNote(db, ownerId, action.id, action.expectedRevision, action.operationId, options)
      else result = await purgeNote(db, ownerId, action.id, action.expectedRevision, action.operationId, options)
      results.push({ id: action.id, ok: true, result })
    } catch (error) {
      results.push({
        id: action.id, ok: false,
        code: error instanceof Problem ? error.code : 'INTERNAL_ERROR'
      })
      if (!(error instanceof Problem)) throw error
    }
  }
  return { results }
}

export async function purgeExpiredNotes(db: Kysely<Database>, retentionDays: number) {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
  const expired = await db.selectFrom('notes').select(['owner_id', 'id', 'revision'])
    .where('trashed_at', '<', cutoff).execute()
  let purged = 0
  for (const note of expired) {
    try {
      await purgeNote(db, note.owner_id, note.id, note.revision, `retire-${note.owner_id}-${note.id}-${note.revision}`)
      purged += 1
    } catch (error) {
      if (error instanceof Problem && ['STALE_REVISION', 'NOTE_DELETED', 'NOTE_NOT_TRASHED', 'NOTE_NOT_FOUND'].includes(error.code)) {
        continue
      }
      throw error
    }
  }
  return purged
}

export async function reconcileRetiredNotes(db: Kysely<Database>) {
  const owners = await db.selectFrom('retired_ids').select('owner_id').distinct().execute()
  for (const { owner_id: ownerId } of owners) {
    await db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
      const retired = await trx.selectFrom('retired_ids').select('id').where('owner_id', '=', ownerId).execute()
      const ids = retired.map((row) => row.id)
      const events = await trx.selectFrom('events').select('payload').where('owner_id', '=', ownerId)
        .where('resource_type', '=', 'note').where(sql<boolean>`resource_id = ANY(${ids}::text[])`).execute()
      const receipts = await trx.selectFrom('operation_receipts').select('result').where('owner_id', '=', ownerId)
        .where(sql<boolean>`result->>'id' = ANY(${ids}::text[])`).execute()
      const attachments = new Set<string>()
      for (const payload of [...events.map((event) => event.payload), ...receipts.map((receipt) => receipt.result)]) {
        const note = payload as { attachmentIds?: string[]; audioAttachmentId?: string | null; drawing?: DrawingDocument } | null
        for (const id of note?.attachmentIds ?? []) attachments.add(id)
        if (note?.audioAttachmentId) attachments.add(note.audioAttachmentId)
        if (note?.drawing?.backgroundAttachmentId) attachments.add(note.drawing.backgroundAttachmentId)
        if (note?.drawing?.previewAttachmentId) attachments.add(note.drawing.previewAttachmentId)
      }
      const retiredAttachments = await retireUnusedAttachments(trx, ownerId, [...attachments])
      await forgetResourcePayloads(trx, ownerId, [...ids.map((id) => ({ type: 'note' as const, id })), ...retiredAttachments])
      await scrubRetiredImportReports(trx, ownerId)
    })
  }
}
