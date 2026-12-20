import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>) {
  await sql`ALTER TABLE operation_receipts ADD COLUMN resource_type TEXT, ADD COLUMN resource_id TEXT`.execute(db)
  await sql`UPDATE operation_receipts SET resource_type = CASE
    WHEN endpoint LIKE '/notes%' THEN 'note'
    WHEN endpoint LIKE '/uploads%' OR endpoint LIKE '/attachments%' THEN 'media'
    WHEN endpoint LIKE '/jobs%' THEN 'processing_job'
    WHEN endpoint LIKE '/reminders%' THEN 'reminder'
    WHEN endpoint LIKE '/notifications%' THEN 'notification'
    ELSE NULL END, resource_id = COALESCE(result->>'id', result->>'uploadId')`.execute(db)
  await sql`ALTER TABLE import_provenance DROP CONSTRAINT import_provenance_owner_id_note_id_fkey`.execute(db)
  await normalizeImportIdentities(db)
}

export async function normalizeImportIdentities<DB>(db: Kysely<DB>) {
  const keys = await sql<{ operation_id: string }>`SELECT DISTINCT operation_id FROM operation_receipts WHERE operation_id LIKE 'import-%'
    UNION SELECT DISTINCT operation_id FROM events WHERE operation_id LIKE 'import-%'`.execute(db)
  for (const { operation_id: old } of keys.rows) {
    if (!/^import-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-/.test(old)) continue
    const key = `importop:${createHash('sha256').update(old).digest('hex')}`
    await sql`UPDATE operation_receipts SET operation_id = ${key} WHERE operation_id = ${old}`.execute(db)
    await sql`UPDATE events SET operation_id = ${key} WHERE operation_id = ${old}`.execute(db)
  }
  const sources = await sql<{ owner_id: string; source: string; external_id: string }>`SELECT owner_id, source, external_id FROM import_provenance`.execute(db)
  for (const row of sources.rows) {
    if (/^source:[a-f0-9]{64}$/.test(row.external_id)) continue
    const key = `source:${createHash('sha256').update(`${row.source}:${row.external_id}`).digest('hex')}`
    await sql`UPDATE import_provenance SET external_id = ${key} WHERE owner_id = ${row.owner_id} AND source = ${row.source} AND external_id = ${row.external_id}`.execute(db)
  }
  const reports = await sql<{ owner_id: string; id: string; kind: string; report: Array<{ externalId: string }> }>`SELECT owner_id, id, kind, report FROM imports`.execute(db)
  for (const row of reports.rows) {
    const report = row.report.map((entry) => ({ ...entry, externalId: /^source:[a-f0-9]{64}$/.test(entry.externalId) ? entry.externalId
      : `source:${createHash('sha256').update(`${row.kind}:${entry.externalId}`).digest('hex')}` }))
    await sql`UPDATE imports SET report = ${JSON.stringify(report)}::jsonb WHERE owner_id = ${row.owner_id} AND id = ${row.id}`.execute(db)
  }
}

export async function down(db: Kysely<unknown>) {
  await sql`ALTER TABLE operation_receipts DROP COLUMN resource_type, DROP COLUMN resource_id`.execute(db)
  // Hashed identities are not reversible. Restore a pre-upgrade backup to downgrade.
}
