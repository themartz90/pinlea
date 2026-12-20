import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE owner_streams ALTER COLUMN sync_epoch DROP DEFAULT`.execute(db)
  await sql`ALTER TABLE owner_streams ALTER COLUMN sync_epoch TYPE TEXT USING sync_epoch::text`.execute(db)
  await sql`ALTER TABLE owner_streams ALTER COLUMN sync_epoch SET DEFAULT '1'`.execute(db)
  await sql`ALTER TABLE owner_streams ADD COLUMN lineage_started_at TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01T00:00:00Z'`.execute(db)
  await sql`ALTER TABLE events ALTER COLUMN epoch TYPE TEXT USING epoch::text`.execute(db)
}

export async function down() {
  throw new Error('Restore the matching pre-upgrade backup to downgrade opaque restore lineages.')
}
