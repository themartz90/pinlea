import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrateToLatest } from '../src'
import { startEmbeddedPostgres } from '../src/testing'
import { sql, type Kysely } from 'kysely'
import { up as upgradeLineage } from '../src/migrations/013-restore-lineage'
import { up as retainDrawingPreviews } from '../src/migrations/017-drawing-previews'

let database: Awaited<ReturnType<typeof startEmbeddedPostgres>>

beforeAll(async () => {
  database = await startEmbeddedPostgres()
}, 120_000)

afterAll(async () => {
  await database?.stop()
})

describe('migrations', () => {
  it('backfills explicit current and retained previews without adopting foreign or unmarked images', async () => {
    await database.db.transaction().execute(async (trx) => {
      await sql`CREATE SCHEMA preview_upgrade_fixture`.execute(trx)
      await sql`SET LOCAL search_path TO preview_upgrade_fixture, public`.execute(trx)
      await sql`CREATE TABLE notes (owner_id TEXT, id TEXT, drawing JSONB, attachment_ids TEXT[] NOT NULL DEFAULT '{}', PRIMARY KEY(owner_id,id))`.execute(trx)
      await sql`CREATE TABLE attachments (id TEXT PRIMARY KEY, owner_id TEXT, kind TEXT, state TEXT)`.execute(trx)
      await sql`CREATE TABLE events (owner_id TEXT, resource_id TEXT, resource_type TEXT, payload JSONB)`.execute(trx)
      await sql`CREATE TABLE operation_receipts (owner_id TEXT, result JSONB)`.execute(trx)
      await sql`CREATE TABLE bootstrap_snapshot_notes (owner_id TEXT, payload JSONB)`.execute(trx)
      await sql`INSERT INTO notes(owner_id,id,drawing) VALUES ('a','note','{"previewAttachmentId":"current"}'), ('b','foreign-note','{"previewAttachmentId":"current"}')`.execute(trx)
      await sql`INSERT INTO attachments VALUES ('current','a','drawing','ready'), ('old','a','drawing','ready'), ('unmarked','a','drawing','ready'), ('ordinary','a','image','ready')`.execute(trx)
      await sql`INSERT INTO events VALUES ('a','note','note','{"drawing":{"previewAttachmentId":"old"}}'), ('a','gone','note','{"drawing":{"previewAttachmentId":"unmarked"}}'), ('a','note','note','{"drawing":{"previewAttachmentId":"ordinary"}}')`.execute(trx)
      await sql`INSERT INTO operation_receipts VALUES ('a','{"id":"note","drawing":{"previewAttachmentId":"old"}}')`.execute(trx)
      await retainDrawingPreviews(trx as unknown as Kysely<unknown>)
      const links = await sql`SELECT owner_id,note_id,attachment_id FROM drawing_previews ORDER BY attachment_id`.execute(trx)
      expect(links.rows).toEqual([{ owner_id: 'a', note_id: 'note', attachment_id: 'current' }, { owner_id: 'a', note_id: 'note', attachment_id: 'old' }])
      await sql`DROP SCHEMA preview_upgrade_fixture CASCADE`.execute(trx)
    })
  })
  it('backfills a preview whose only explicit evidence is an owned snapshot of an existing note', async () => {
    await database.db.transaction().execute(async (trx) => {
      await sql`CREATE SCHEMA snapshot_preview_fixture`.execute(trx)
      await sql`SET LOCAL search_path TO snapshot_preview_fixture, public`.execute(trx)
      await sql`CREATE TABLE notes (owner_id TEXT, id TEXT, drawing JSONB, attachment_ids TEXT[] NOT NULL DEFAULT '{}', PRIMARY KEY(owner_id,id))`.execute(trx)
      await sql`CREATE TABLE attachments (id TEXT PRIMARY KEY, owner_id TEXT, kind TEXT, state TEXT)`.execute(trx)
      await sql`CREATE TABLE events (owner_id TEXT, resource_id TEXT, resource_type TEXT, payload JSONB)`.execute(trx)
      await sql`CREATE TABLE operation_receipts (owner_id TEXT, result JSONB)`.execute(trx)
      await sql`CREATE TABLE bootstrap_snapshot_notes (owner_id TEXT, payload JSONB)`.execute(trx)
      await sql`INSERT INTO notes(owner_id,id,drawing) VALUES ('a','note',NULL)`.execute(trx)
      await sql`INSERT INTO notes(owner_id,id,attachment_ids) VALUES ('a','ordinary-reuse',ARRAY['snapshot-only']), ('b','foreign-reuse',ARRAY['snapshot-only'])`.execute(trx)
      await sql`INSERT INTO attachments VALUES ('snapshot-only','a','drawing','ready'), ('foreign','b','drawing','ready'), ('ordinary','a','image','ready'), ('not-ready','a','drawing','uploading')`.execute(trx)
      for (const [owner, id, preview] of [['a', 'note', 'snapshot-only'], ['a', 'note', 'foreign'], ['a', 'note', 'ordinary'], ['a', 'note', 'not-ready'], ['a', 'missing-note', 'snapshot-only'], ['b', 'note', 'snapshot-only']]) {
        await sql`INSERT INTO bootstrap_snapshot_notes VALUES (${owner}, ${JSON.stringify({ id, drawing: { previewAttachmentId: preview } })}::jsonb)`.execute(trx)
      }
      await retainDrawingPreviews(trx as unknown as Kysely<unknown>)
      expect((await sql`SELECT owner_id,note_id,attachment_id FROM drawing_previews ORDER BY note_id`.execute(trx)).rows)
        .toEqual([{ owner_id: 'a', note_id: 'note', attachment_id: 'snapshot-only' }, { owner_id: 'a', note_id: 'ordinary-reuse', attachment_id: 'snapshot-only' }])
      await sql`DROP SCHEMA snapshot_preview_fixture CASCADE`.execute(trx)
    })
  })
  it('preserves existing numeric epochs and events while upgrading their storage', async () => {
    await database.db.transaction().execute(async (trx) => {
      await sql`CREATE TEMP TABLE owner_streams (owner_id TEXT PRIMARY KEY, sync_epoch INTEGER NOT NULL DEFAULT 1) ON COMMIT DROP`.execute(trx)
      await sql`CREATE TEMP TABLE events (epoch INTEGER NOT NULL, payload JSONB NOT NULL) ON COMMIT DROP`.execute(trx)
      await sql`INSERT INTO owner_streams VALUES ('synthetic-legacy-owner', 17)`.execute(trx)
      await sql`INSERT INTO events VALUES (17, '{"title":"Synthetic retained event"}'::jsonb)`.execute(trx)
      await upgradeLineage(trx as unknown as Kysely<unknown>)
      const owner = await sql<{ sync_epoch: string; lineage_started_at: Date }>`SELECT sync_epoch, lineage_started_at FROM owner_streams`.execute(trx)
      expect(owner.rows[0]!.sync_epoch).toBe('17')
      expect(owner.rows[0]!.lineage_started_at.toISOString()).toBe('1970-01-01T00:00:00.000Z')
      const event = await sql<{ epoch: string; payload: unknown }>`SELECT epoch,payload FROM events`.execute(trx)
      expect(event.rows).toEqual([{ epoch: '17', payload: { title: 'Synthetic retained event' } }])
      await sql`INSERT INTO owner_streams (owner_id) VALUES ('synthetic-new-owner')`.execute(trx)
      const added = await sql<{ sync_epoch: string }>`SELECT sync_epoch FROM owner_streams WHERE owner_id='synthetic-new-owner'`.execute(trx)
      expect(added.rows[0]!.sync_epoch).toBe('1')
    })
  })
  it('applies the schema once when two starts race', async () => {
    const results = await Promise.all([
      migrateToLatest(database.db),
      migrateToLatest(database.db)
    ])
    const installed = await sql<{ name: string }>`select name from kysely_migration order by name`.execute(database.db)
    expect(results.map((result) => result.length).sort((a, b) => a - b)).toEqual([0, installed.rows.length])
    expect(results.flat().map((result) => result.migrationName).sort()).toEqual(installed.rows.map((row) => row.name))
    const tables = await database.db.introspection.getTables()
    expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining([
      'users', 'sessions', 'tokens', 'owner_streams', 'events', 'operation_receipts', 'notes', 'note_revisions', 'retired_ids', 'labels', 'attachments', 'processing_jobs', 'reminders', 'notifications', 'push_subscriptions', 'push_deliveries', 'imports', 'import_provenance', 'drawing_previews', 'link_previews'
    ]))
  })

  it('preserves rows when migration runs again', async () => {
    await database.db.insertInto('users').values({
      id: 'user-1',
      username: 'Martin',
      normalized_username: 'martin',
      display_name: 'Martin',
      password_hash: 'synthetic-hash',
      is_owner: true
    }).execute()
    await migrateToLatest(database.db)
    const user = await database.db.selectFrom('users').selectAll().executeTakeFirst()
    expect(user).toMatchObject({ id: 'user-1', display_name: 'Martin' })
  })
})
