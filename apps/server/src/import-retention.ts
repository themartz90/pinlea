import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { canonicalOperationId } from './sync'

export type ImportReportEntry = { externalId: string; title: string; status: 'pending' | 'imported' | 'duplicate' | 'failed'; noteId?: string; warnings: string[] }

export function importSourceKey(kind: string, externalId: string) {
  return /^source:[a-f0-9]{64}$/.test(externalId) ? externalId : `source:${createHash('sha256').update(`${kind}:${externalId}`).digest('hex')}`
}

export function importOperationKey(importId: string, value: string) {
  // Preserve the existing truncated identity so a migrated receipt still deduplicates.
  return canonicalOperationId(`import-${importId}-${value}`.slice(0, 128))
}

export async function sanitizeImportReport(db: Kysely<Database>, ownerId: string, kind: string, report: ImportReportEntry[]) {
  const retired = await db.selectFrom('retired_ids').select('id').where('owner_id', '=', ownerId).execute()
  const retiredIds = new Set(retired.map((row) => row.id))
  const sources = await db.selectFrom('import_provenance').select(['note_id', 'external_id']).where('owner_id', '=', ownerId)
    .where('source', '=', kind).where(sql<boolean>`note_id = ANY(${[...retiredIds]}::text[])`).execute()
  const retiredSources = new Map(sources.map((row) => [row.external_id, row.note_id]))
  return report.map((entry) => {
    const externalId = importSourceKey(kind, entry.externalId)
    const noteId = entry.noteId ?? retiredSources.get(externalId)
    if (noteId && retiredIds.has(noteId)) {
      return { externalId, noteId, title: 'Deleted note', status: 'duplicate' as const, warnings: [] }
    }
    return { ...entry, externalId }
  })
}

// The caller holds the owner lock, shared with purge and import progress writes.
export async function scrubRetiredImportReports(db: Kysely<Database>, ownerId: string) {
  const retired = new Set((await db.selectFrom('retired_ids').select('id').where('owner_id', '=', ownerId).execute()).map((row) => row.id))
  const rows = await db.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).execute()
  for (const row of rows) {
    for (const entry of row.report as ImportReportEntry[]) if (entry.noteId && retired.has(entry.noteId)) {
      await db.insertInto('import_provenance').values({ owner_id: ownerId, note_id: entry.noteId, source: row.kind, external_id: importSourceKey(row.kind, entry.externalId), import_id: row.id })
        .onConflict((oc) => oc.doNothing()).execute()
    }
  }
  for (const row of rows) {
    const report = await sanitizeImportReport(db, ownerId, row.kind, row.report as ImportReportEntry[])
    if (JSON.stringify(report) === JSON.stringify(row.report)) continue
    await db.updateTable('imports').set({ report: JSON.stringify(report), error: null })
      .where('owner_id', '=', ownerId).where('id', '=', row.id).execute()
  }
}
