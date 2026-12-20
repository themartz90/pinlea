import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`CREATE FUNCTION openkeep_search_terms(value TEXT) RETURNS TEXT[] LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
    SELECT COALESCE(array_agg(DISTINCT term ORDER BY term), '{}'::text[])
    FROM unnest(regexp_split_to_array(lower(value COLLATE "pg_unicode_fast"), '[^[:alnum:]_]+')) term WHERE term <> ''
  $$`.execute(db)
  await sql`ALTER TABLE notes ADD COLUMN search_terms TEXT[] GENERATED ALWAYS AS
    (openkeep_search_terms(title || ' ' || plain_text || ' ' || extracted_text)) STORED`.execute(db)
  await sql`CREATE INDEX notes_search_terms ON notes USING GIN(search_terms)`.execute(db)
  await sql`CREATE INDEX notes_board_manual ON notes(owner_id, pinned DESC, rank, created_at, id) WHERE trashed_at IS NULL`.execute(db)
  await sql`CREATE INDEX reminders_note_status ON reminders(owner_id, note_id, status)`.execute(db)
}

export async function down() { throw new Error('Restore the matching pre-upgrade backup to downgrade query indexes.') }
