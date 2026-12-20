import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`CREATE TABLE drawing_previews (
    owner_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    PRIMARY KEY (owner_id, note_id, attachment_id),
    FOREIGN KEY (owner_id, note_id) REFERENCES notes(owner_id, id) ON DELETE CASCADE
  )`.execute(db)
  await sql`CREATE INDEX drawing_previews_attachment ON drawing_previews(owner_id, attachment_id)`.execute(db)
  // Backfill only explicit, owned drawing references whose note still exists.
  await sql`INSERT INTO drawing_previews(owner_id, note_id, attachment_id)
    SELECT refs.owner_id, refs.note_id, media.id FROM (
      SELECT owner_id, id AS note_id, drawing->>'previewAttachmentId' AS attachment_id FROM notes
      UNION
      SELECT owner_id, resource_id AS note_id, payload#>>'{drawing,previewAttachmentId}' AS attachment_id
        FROM events WHERE resource_type = 'note'
      UNION
      SELECT owner_id, result->>'id' AS note_id, result#>>'{drawing,previewAttachmentId}' AS attachment_id
        FROM operation_receipts
      UNION
      SELECT owner_id, payload->>'id' AS note_id, payload#>>'{drawing,previewAttachmentId}' AS attachment_id
        FROM bootstrap_snapshot_notes
    ) AS refs
    JOIN notes ON notes.owner_id = refs.owner_id AND notes.id = refs.note_id
    JOIN attachments AS media ON media.owner_id = refs.owner_id AND media.id = refs.attachment_id
    WHERE media.kind = 'drawing' AND media.state = 'ready'
    ON CONFLICT DO NOTHING`.execute(db)
  await sql`INSERT INTO drawing_previews(owner_id, note_id, attachment_id)
    SELECT DISTINCT notes.owner_id, notes.id, previews.attachment_id
    FROM notes JOIN drawing_previews AS previews ON previews.owner_id = notes.owner_id
      AND previews.attachment_id = ANY(notes.attachment_ids)
    ON CONFLICT DO NOTHING`.execute(db)
}

export async function down() { throw new Error('Restore the matching pre-upgrade backup to downgrade drawing preview retention.') }
