import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { createDatabase, migrateToLatest } from '@openkeep/db'
import { claimProcessingJob, completeProcessingJob, failProcessingJob, updateProcessingProgress } from '@openkeep/processing'
import { runEngineProcess } from './engine-process'
import { formatSafeErrorMetadata } from './errors'
import { runOwnedJob } from './owned-job'
import { runWorkerLoop } from './worker-loop'

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for the processing worker')
const db = createDatabase(databaseUrl)
await migrateToLatest(db)
const mediaRoot = resolve(process.env.PINLEA_MEDIA_ROOT ?? process.env.OPENKEEP_MEDIA_ROOT ?? 'media')
const modelRoot = resolve(process.env.PINLEA_MODEL_ROOT ?? process.env.OPENKEEP_MODEL_ROOT ?? 'models')
const workerId = randomUUID()
const shutdown = new AbortController()

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { shutdown.abort() })

await runWorkerLoop({
  signal: shutdown.signal,
  runIteration: async () => {
    const job = await claimProcessingJob(db, workerId)
    if (!job) return false
    await runOwnedJob({
      heartbeat: (progress) => updateProcessingProgress(db, job, job.lease_token, progress),
      run: (signal, progress) => runEngineProcess({ kind: job.kind, path: resolve(mediaRoot, `${job.storage_id}.bin`), language: job.language, modelRoot }, signal, progress),
      complete: (text) => completeProcessingJob(db, job, job.lease_token, text),
      fail: (error) => failProcessingJob(db, job, job.lease_token, error),
      signal: shutdown.signal
    })
    return true
  },
  onError: (error, backoffMs) => {
    console.error(JSON.stringify({ event: 'worker_loop_error', backoffMs, error: formatSafeErrorMetadata(error) }))
  }
})

await db.destroy()
