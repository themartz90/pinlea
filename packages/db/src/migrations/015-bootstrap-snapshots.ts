import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`CREATE TABLE bootstrap_snapshots (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
    epoch TEXT NOT NULL, cursor BIGINT NOT NULL, lineage_started_at TIMESTAMPTZ NOT NULL,
    server_time TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, labels JSONB NOT NULL,
    PRIMARY KEY (owner_id, id))`.execute(db)
  await sql`CREATE INDEX bootstrap_snapshots_expiry ON bootstrap_snapshots(expires_at)`.execute(db)
  await sql`CREATE TABLE bootstrap_snapshot_notes (
    owner_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, position INTEGER NOT NULL, payload JSONB NOT NULL,
    PRIMARY KEY(owner_id, snapshot_id, position),
    FOREIGN KEY(owner_id, snapshot_id) REFERENCES bootstrap_snapshots(owner_id, id) ON DELETE CASCADE)`.execute(db)
}

export async function down() { throw new Error('Restore the matching pre-upgrade backup to downgrade bootstrap snapshots.') }
