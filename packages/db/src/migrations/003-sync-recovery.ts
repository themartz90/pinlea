import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE retired_ids (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      retired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE retired_ids`.execute(db)
}
