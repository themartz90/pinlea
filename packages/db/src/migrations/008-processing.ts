import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE processing_jobs (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('ocr', 'transcription')),
      language TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
      attempts INTEGER NOT NULL DEFAULT 0,
      cancel_requested BOOLEAN NOT NULL DEFAULT false,
      available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      lease_token TEXT,
      lease_until TIMESTAMPTZ,
      result_text TEXT,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id),
      UNIQUE (owner_id, attachment_id, kind, language)
    )
  `.execute(db)
  await sql`CREATE INDEX processing_claim_idx ON processing_jobs (status, available_at) WHERE status = 'queued'`.execute(db)
  await sql`ALTER TABLE notes ADD COLUMN extracted_text TEXT NOT NULL DEFAULT ''`.execute(db)
  await sql`DROP INDEX notes_search_idx`.execute(db)
  await sql`CREATE INDEX notes_search_idx ON notes USING GIN (to_tsvector('simple', title || ' ' || plain_text || ' ' || extracted_text))`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP INDEX notes_search_idx`.execute(db)
  await sql`ALTER TABLE notes DROP COLUMN extracted_text`.execute(db)
  await sql`CREATE INDEX notes_search_idx ON notes USING GIN (to_tsvector('simple', title || ' ' || plain_text))`.execute(db)
  await sql`DROP TABLE processing_jobs`.execute(db)
}
