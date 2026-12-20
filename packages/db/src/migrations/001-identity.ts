import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      normalized_username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_owner BOOLEAN NOT NULL DEFAULT FALSE,
      preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
      preferences_revision INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `.execute(db)
  await sql`
    CREATE TABLE sessions (
      id_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      replaced_by_hash TEXT
    )
  `.execute(db)
  await sql`CREATE INDEX sessions_user_idx ON sessions(user_id)`.execute(db)
  await sql`
    CREATE TABLE tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      scopes TEXT[] NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    )
  `.execute(db)
  await sql`CREATE INDEX tokens_user_idx ON tokens(user_id)`.execute(db)
  await sql`
    CREATE TABLE owner_streams (
      owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      sync_epoch INTEGER NOT NULL DEFAULT 1,
      next_cursor BIGINT NOT NULL DEFAULT 1
    )
  `.execute(db)
  await sql`
    CREATE TABLE events (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cursor BIGINT NOT NULL,
      epoch INTEGER NOT NULL,
      operation_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      revision INTEGER,
      kind TEXT NOT NULL,
      payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, cursor)
    )
  `.execute(db)
  await sql`
    CREATE TABLE operation_receipts (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      result JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, operation_id, endpoint)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>) {
  for (const table of ['operation_receipts', 'events', 'owner_streams', 'tokens', 'sessions', 'users']) {
    await sql`DROP TABLE IF EXISTS ${sql.table(table)} CASCADE`.execute(db)
  }
}
