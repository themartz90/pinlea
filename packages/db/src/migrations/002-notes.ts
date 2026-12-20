import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE notes (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('text', 'checklist')),
      title TEXT NOT NULL DEFAULT '',
      document JSONB,
      checklist JSONB,
      plain_text TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT 'neutral',
      background TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      pinned BOOLEAN NOT NULL DEFAULT FALSE,
      archived BOOLEAN NOT NULL DEFAULT FALSE,
      trashed_at TIMESTAMPTZ,
      rank DOUBLE PRECISION NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id),
      CHECK (
        (type = 'text' AND document IS NOT NULL AND checklist IS NULL) OR
        (type = 'checklist' AND document IS NULL AND checklist IS NOT NULL)
      )
    )
  `.execute(db)
  await sql`CREATE INDEX notes_board_idx ON notes(owner_id, trashed_at, archived, pinned DESC, updated_at DESC, id)`.execute(db)
  await sql`
    CREATE TABLE note_revisions (
      owner_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      document JSONB,
      checklist JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, note_id, revision),
      FOREIGN KEY (owner_id, note_id) REFERENCES notes(owner_id, id) ON DELETE CASCADE
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE note_revisions`.execute(db)
  await sql`DROP TABLE notes`.execute(db)
}
