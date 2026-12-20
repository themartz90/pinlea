import { sql, type Kysely } from 'kysely'
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration'
import type { Database } from './schema'
import * as identity from './migrations/001-identity'
import * as notes from './migrations/002-notes'
import * as recovery from './migrations/003-sync-recovery'
import * as labelsSearch from './migrations/004-labels-search'
import * as media from './migrations/005-media'
import * as drawing from './migrations/006-drawing'
import * as audio from './migrations/007-audio'
import * as processing from './migrations/008-processing'
import * as reminders from './migrations/009-reminders'
import * as imports from './migrations/010-imports'
import * as retention from './migrations/011-retention'
import * as retentionIdentities from './migrations/012-retention-identities'
import * as restoreLineage from './migrations/013-restore-lineage'
import * as importStaging from './migrations/014-import-staging'
import * as bootstrapSnapshots from './migrations/015-bootstrap-snapshots'
import * as queryIndexes from './migrations/016-query-indexes'
import * as linkPreviews from './migrations/018-link-previews'
import * as drawingPreviews from './migrations/017-drawing-previews'

const migrations: Record<string, Migration> = {
  '001-identity': identity,
  '002-notes': notes,
  '003-sync-recovery': recovery,
  '004-labels-search': labelsSearch,
  '005-media': media,
  '006-drawing': drawing,
  '007-audio': audio,
  '008-processing': processing,
  '009-reminders': reminders,
  '010-imports': imports,
  '011-retention': retention,
  '012-retention-identities': retentionIdentities,
  '013-restore-lineage': restoreLineage,
  '014-import-staging': importStaging,
  '015-bootstrap-snapshots': bootstrapSnapshots,
  '016-query-indexes': queryIndexes,
  '017-drawing-previews': drawingPreviews,
  '018-link-previews': linkPreviews
}

const provider: MigrationProvider = {
  getMigrations: async () => migrations
}

export async function migrateToLatest(db: Kysely<Database>) {
  return db.connection().execute(async (connection) => {
    await sql`SELECT pg_advisory_lock(724198311)`.execute(connection)
    try {
      const migrator = new Migrator({ db: connection, provider })
      const result = await migrator.migrateToLatest()
      if (result.error) throw result.error
      return result.results ?? []
    } finally {
      await sql`SELECT pg_advisory_unlock(724198311)`.execute(connection)
    }
  })
}
