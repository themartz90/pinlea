import { createDatabase, migrateToLatest } from '@openkeep/db'
import { buildApp } from './app'
import { purgeExpiredNotes, reconcileRetiredNotes } from './notes'
import { cleanupOrphanedMedia, drainFileDeletions } from './media'
import { reminderMaintenance } from './reminder-maintenance'
import { purgeExpiredNoteRevisions } from './history'
import { processImports } from './import'
import { cleanupInterruptedExports } from './export'
import { cleanupImportStorage, recoverImportSources } from './import-storage'
import { loadConfig } from './config'
import { expireSyncPayloads } from './retention'

const config = loadConfig()
const db = createDatabase(config.databaseUrl)
await migrateToLatest(db)
await cleanupInterruptedExports()
const app = await buildApp({ db, config, logger: true })
await purgeExpiredNotes(db, config.trashRetentionDays)
await reconcileRetiredNotes(db)
await expireSyncPayloads(db)
await cleanupOrphanedMedia(db, config.mediaRoot)
await purgeExpiredNoteRevisions(db, config.historyRetentionDays ?? 30)
await recoverImportSources(db, config.mediaRoot)
await cleanupImportStorage(db)
await processImports(db, config.mediaRoot, { quota: config.mediaQuotaBytes })
const runReminders = reminderMaintenance(db, config, (task) => app.log.warn({ task }, 'Scheduled work deferred'))
const reminderTimer = setInterval(() => {
  app.runBackground('file-deletion', () => drainFileDeletions(db, config.mediaRoot).then(({ deferred }) => {
    if (deferred.length) app.log.warn({ count: deferred.length }, 'File deletions remain queued')
  }))
  app.runBackground('reminders', runReminders)
  app.runBackground('imports', () => recoverImportSources(db, config.mediaRoot).then(() => cleanupImportStorage(db)).then(() => processImports(db, config.mediaRoot, { quota: config.mediaQuotaBytes })))
}, 15_000)
reminderTimer.unref()
const expiryTimer = setInterval(() => {
  app.runBackground('trash-expiry', () => purgeExpiredNotes(db, config.trashRetentionDays))
  app.runBackground('retired-notes', () => reconcileRetiredNotes(db))
  app.runBackground('sync-retention', () => expireSyncPayloads(db))
  app.runBackground('media-cleanup', () => cleanupOrphanedMedia(db, config.mediaRoot))
  app.runBackground('history-cleanup', () => purgeExpiredNoteRevisions(db, config.historyRetentionDays ?? 30))
}, 60 * 60 * 1000)
expiryTimer.unref()
let stopping: Promise<void> | undefined
function stop() {
  return stopping ??= (async () => {
    clearInterval(expiryTimer); clearInterval(reminderTimer)
    app.log.info('Draining application work')
    await app.close()
    await db.destroy()
  })()
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void stop().then(() => process.exit(0), (error) => { app.log.error({ err: error }, 'Shutdown failed'); process.exit(1) })
  })
}
try { await app.listen({ port: config.port, host: config.host }) }
catch (cause) { await stop(); throw cause }
app.runBackground('reminders', runReminders)
