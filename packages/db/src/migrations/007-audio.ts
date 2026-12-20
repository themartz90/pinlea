import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE notes ADD COLUMN audio_attachment_id TEXT`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`ALTER TABLE notes DROP COLUMN audio_attachment_id`.execute(db)
}
