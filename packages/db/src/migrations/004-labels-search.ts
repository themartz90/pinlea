import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE labels (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id),
      UNIQUE (owner_id, normalized_name)
    )
  `.execute(db)
  await sql`ALTER TABLE notes ADD COLUMN label_ids TEXT[] NOT NULL DEFAULT '{}'::text[]`.execute(db)
  await sql`CREATE INDEX notes_search_idx ON notes USING GIN (to_tsvector('simple', title || ' ' || plain_text))`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP INDEX notes_search_idx`.execute(db)
  await sql`ALTER TABLE notes DROP COLUMN label_ids`.execute(db)
  await sql`DROP TABLE labels`.execute(db)
}
