import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { clearTimeout } from 'node:timers'
import { URL } from 'node:url'
import { sql } from 'kysely'
import { startEmbeddedPostgres } from '../src/testing.ts'

const database = await startEmbeddedPostgres()
if (process.argv[2] === 'reject-drain') {
  const { createConnection } = await import('node:net')
  let destroyAttempts = 0
  const destroy = database.db.destroy.bind(database.db)
  database.db.destroy = async () => { destroyAttempts += 1; await destroy() }
  const drainFailure = new Error('Synthetic drain failure')
  database.beforeStop?.(() => Promise.reject(drainFailure))
  await sql`SELECT 1`.execute(database.db)
  const results = await Promise.allSettled([database.stop(), database.stop()])
  const connectionString = new URL(database.connectionString)
  const portOpen = await new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(connectionString.port) })
    const timer = globalThis.setTimeout(() => { socket.destroy(); resolve(false) }, 1000)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true) })
    socket.once('error', () => { clearTimeout(timer); resolve(false) })
  })
  let directoryExists = true
  try { await import('node:fs/promises').then(({ access }) => access(database.databaseDir)) }
  catch { directoryExists = false }
  const firstError = results[0]?.status === 'rejected' ? results[0].reason : null
  process.send?.({
    type: 'reject-drain-result', databaseDir: database.databaseDir,
    callersRejected: results.every((result) => result.status === 'rejected'),
    sameError: results[0]?.status === 'rejected' && results[1]?.status === 'rejected' && results[0].reason === results[1].reason,
    errorMessage: firstError instanceof Error ? firstError.message : null,
    destroyAttempts, directoryExists, portOpen
  })
  if (!directoryExists && !portOpen) process.exit(0)
  process.once('message', (message) => { if (message === 'force-exit') process.exit(0) })
} else {
await Promise.all([sql`SELECT pg_sleep(0.01)`.execute(database.db), sql`SELECT pg_sleep(0.01)`.execute(database.db)])
let draining
const drain = () => draining ??= setTimeout(150)
database.beforeStop?.(drain)
process.once('SIGTERM', async () => {
  await drain()
  await database.stop()
  process.exit(0)
})
process.once('message', () => { process.emit('SIGTERM') })
process.send?.({ ready: true })
}
