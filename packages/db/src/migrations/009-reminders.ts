import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE reminders (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      local_date_time TEXT NOT NULL,
      time_zone TEXT NOT NULL,
      recurrence JSONB,
      next_occurrence_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'paused', 'completed', 'cancelled')),
      revision INTEGER NOT NULL DEFAULT 1,
      lease_token TEXT,
      lease_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id),
      FOREIGN KEY (owner_id, note_id) REFERENCES notes(owner_id, id) ON DELETE CASCADE
    )
  `.execute(db)
  await sql`CREATE INDEX reminders_due_idx ON reminders(status, next_occurrence_at) WHERE status = 'scheduled'`.execute(db)
  await sql`
    CREATE TABLE notifications (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      reminder_id TEXT NOT NULL,
      note_id TEXT NOT NULL,
      occurrence_at TIMESTAMPTZ NOT NULL,
      title TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ,
      dismissed_at TIMESTAMPTZ,
      PRIMARY KEY (owner_id, id),
      UNIQUE (owner_id, reminder_id, occurrence_at),
      FOREIGN KEY (owner_id, reminder_id) REFERENCES reminders(owner_id, id) ON DELETE CASCADE
    )
  `.execute(db)
  await sql`
    CREATE TABLE push_subscriptions (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      keys JSONB NOT NULL,
      user_agent TEXT,
      revoked_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id)
    )
  `.execute(db)
  await sql`
    CREATE TABLE push_deliveries (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      reminder_id TEXT NOT NULL,
      subscription_id TEXT NOT NULL,
      occurrence_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      lease_token TEXT,
      lease_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_id, id),
      UNIQUE (owner_id, reminder_id, occurrence_at, subscription_id),
      FOREIGN KEY (owner_id, reminder_id) REFERENCES reminders(owner_id, id) ON DELETE CASCADE,
      FOREIGN KEY (owner_id, subscription_id) REFERENCES push_subscriptions(owner_id, id) ON DELETE CASCADE
    )
  `.execute(db)
  await sql`CREATE INDEX push_delivery_claim_idx ON push_deliveries(status, available_at) WHERE status = 'pending'`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DROP TABLE push_deliveries`.execute(db)
  await sql`DROP TABLE push_subscriptions`.execute(db)
  await sql`DROP TABLE notifications`.execute(db)
  await sql`DROP TABLE reminders`.execute(db)
}
