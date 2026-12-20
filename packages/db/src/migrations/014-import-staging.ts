import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE imports ADD COLUMN archive_digest TEXT, ADD COLUMN archive_size BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN origin_epoch TEXT, ADD COLUMN source_state TEXT NOT NULL DEFAULT 'legacy',
    ADD COLUMN source_delete_after TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '7 days'), ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1`.execute(db)
  await sql`UPDATE imports SET origin_epoch = owner_streams.sync_epoch FROM owner_streams WHERE imports.owner_id = owner_streams.owner_id`.execute(db)
  await sql`CREATE TABLE import_media (
    owner_id TEXT NOT NULL, import_id TEXT NOT NULL, media_key TEXT NOT NULL, attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    content_hash TEXT NOT NULL, PRIMARY KEY(owner_id, import_id, media_key),
    FOREIGN KEY(owner_id, import_id) REFERENCES imports(owner_id, id) ON DELETE CASCADE)`.execute(db)
  await sql`ALTER TABLE pending_file_deletions ADD COLUMN kind TEXT NOT NULL DEFAULT 'media'`.execute(db)
}

export async function down() { throw new Error('Restore the matching pre-upgrade backup to downgrade import staging.') }
