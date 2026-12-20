import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE owner_streams ADD COLUMN replay_floor BIGINT NOT NULL DEFAULT 0`.execute(db)
  await sql`ALTER TABLE operation_receipts ALTER COLUMN result DROP NOT NULL`.execute(db)
  await sql`CREATE TABLE pending_file_deletions (
    storage_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE pending_file_deletions`.execute(db)
  await sql`UPDATE operation_receipts SET result = '{}'::jsonb WHERE result IS NULL`.execute(db)
  await sql`ALTER TABLE operation_receipts ALTER COLUMN result SET NOT NULL`.execute(db)
  await sql`ALTER TABLE owner_streams DROP COLUMN replay_floor`.execute(db)
}
