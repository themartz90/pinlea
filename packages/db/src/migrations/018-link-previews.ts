import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`CREATE TABLE link_previews (
    owner_id TEXT NOT NULL, note_id TEXT NOT NULL, url TEXT NOT NULL, epoch TEXT NOT NULL,
    title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('ready','unavailable')),
    image BYTEA CHECK(octet_length(image) <= 102400), fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(owner_id,note_id), FOREIGN KEY(owner_id,note_id) REFERENCES notes(owner_id,id) ON DELETE CASCADE
  )`.execute(db)
  await sql`CREATE FUNCTION invalidate_link_preview_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.plain_text IS DISTINCT FROM OLD.plain_text OR NEW.trashed_at IS NOT NULL OR NEW.type IS DISTINCT FROM OLD.type THEN
      DELETE FROM link_previews WHERE owner_id = NEW.owner_id AND note_id = NEW.id;
    END IF; RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER invalidate_link_preview_note AFTER UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION invalidate_link_preview_note()`.execute(db)
  await sql`CREATE FUNCTION invalidate_link_preview_account() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.preferences->>'linkPreviews' IS DISTINCT FROM 'true' THEN DELETE FROM link_previews WHERE owner_id = NEW.id; END IF;
    RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER invalidate_link_preview_account AFTER UPDATE OF preferences ON users FOR EACH ROW EXECUTE FUNCTION invalidate_link_preview_account()`.execute(db)
  await sql`CREATE FUNCTION invalidate_link_preview_epoch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.sync_epoch IS DISTINCT FROM OLD.sync_epoch THEN DELETE FROM link_previews WHERE owner_id = NEW.owner_id; END IF;
    RETURN NEW;
  END $$`.execute(db)
  await sql`CREATE TRIGGER invalidate_link_preview_epoch AFTER UPDATE OF sync_epoch ON owner_streams FOR EACH ROW EXECUTE FUNCTION invalidate_link_preview_epoch()`.execute(db)
}
export async function down(db: Kysely<unknown>) {
  await sql`DROP TRIGGER invalidate_link_preview_note ON notes; DROP FUNCTION invalidate_link_preview_note();
    DROP TRIGGER invalidate_link_preview_account ON users; DROP FUNCTION invalidate_link_preview_account();
    DROP TRIGGER invalidate_link_preview_epoch ON owner_streams; DROP FUNCTION invalidate_link_preview_epoch(); DROP TABLE link_previews`.execute(db)
}
