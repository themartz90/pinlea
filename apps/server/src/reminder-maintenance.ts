import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { recoverCancelledProcessingJobs } from '@openkeep/processing'
import type { ServerConfig } from './config'
import { processDueReminders } from './reminders'
import { processPushDeliveries } from './push'

export function reminderMaintenance(db: Kysely<Database>, config: ServerConfig, report: (task: string) => void,
  tasks = { jobs: () => recoverCancelledProcessingJobs(db), reminders: () => processDueReminders(db, undefined, { onError: () => report('reminder') }), push: () => processPushDeliveries(db, config) }) {
  const running = new Set<string>()
  return async () => {
    await Promise.all(Object.entries(tasks).map(async ([name, task]) => {
      if (running.has(name)) return
      running.add(name)
      try { await task() } catch { report(name) } finally { running.delete(name) }
    }))
  }
}
