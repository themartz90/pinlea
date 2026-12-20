import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE notes ADD COLUMN drawing JSONB`.execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`ALTER TABLE notes DROP COLUMN drawing`.execute(db)
}
