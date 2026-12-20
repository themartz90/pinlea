import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE attachments (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT PRIMARY KEY,
      storage_id TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'drawing', 'audio')),
      size INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('staged', 'uploading', 'ready', 'failed')),
      content_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `.execute(db)
  await sql`CREATE INDEX attachments_owner_idx ON attachments(owner_id, created_at)`.execute(db)
  await sql`ALTER TABLE notes ADD COLUMN attachment_ids TEXT[] NOT NULL DEFAULT '{}'::text[]`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`ALTER TABLE notes DROP COLUMN attachment_ids`.execute(db)
  await sql`DROP TABLE attachments`.execute(db)
}
