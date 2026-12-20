import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE imports (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('openkeep', 'takeout')),
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      progress INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      report JSONB NOT NULL DEFAULT '[]'::jsonb,
      error TEXT,
      lease_token TEXT,
      lease_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id)
    )
  `.execute(db)
  await sql`
    CREATE TABLE import_provenance (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      note_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL,
      import_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, source, external_id),
      FOREIGN KEY (owner_id, note_id) REFERENCES notes(owner_id, id) ON DELETE CASCADE,
      FOREIGN KEY (owner_id, import_id) REFERENCES imports(owner_id, id) ON DELETE CASCADE
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE import_provenance`.execute(db)
  await sql`DROP TABLE imports`.execute(db)
}
