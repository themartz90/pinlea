import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import type { ChecklistItem, ContentDocument } from '@openkeep/content'
import { Problem } from './problem'
import { getNote, updateNote, type NoteSyncOptions } from './notes'

export async function listNoteHistory(db: Kysely<Database>, ownerId: string, noteId: string) {
  await getNote(db, ownerId, noteId)
  const rows = await db.selectFrom('note_revisions').selectAll().where('owner_id', '=', ownerId).where('note_id', '=', noteId)
    .orderBy('revision', 'desc').limit(100).execute()
  return rows.map((row) => ({
    revision: row.revision, title: row.title, document: row.document as ContentDocument | null,
    checklist: row.checklist as ChecklistItem[] | null, createdAt: row.created_at.toISOString()
  }))
}

export async function restoreNoteHistory(db: Kysely<Database>, ownerId: string, noteId: string, revision: number, currentRevision: number, operationId: string, options: NoteSyncOptions = {}) {
  const snapshot = await db.selectFrom('note_revisions').selectAll().where('owner_id', '=', ownerId)
    .where('note_id', '=', noteId).where('revision', '=', revision).executeTakeFirst()
  if (!snapshot) throw new Problem(404, 'REVISION_NOT_FOUND', 'The note revision was not found.')
  return updateNote(db, ownerId, noteId, {
    type: snapshot.document ? 'text' : 'checklist',
    title: snapshot.title,
    ...(snapshot.document ? { content: { format: 'json', value: snapshot.document as ContentDocument } } : { checklist: snapshot.checklist as ChecklistItem[] })
  }, currentRevision, operationId, options, true)
}

export async function purgeExpiredNoteRevisions(db: Kysely<Database>, retentionDays: number) {
  const result = await db.deleteFrom('note_revisions').where('created_at', '<', new Date(Date.now() - retentionDays * 86_400_000)).executeTakeFirst()
  return Number(result.numDeletedRows)
}
