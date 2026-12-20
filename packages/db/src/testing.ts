import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'
import { createDatabase } from './database'
import { migrateToLatest } from './migrate'

async function availablePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port available')
  const { port } = address
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

export async function startEmbeddedPostgres() {
  const port = await availablePort()
  const password = 'synthetic-test-password'
  const testRoot = resolve('data')
  await mkdir(testRoot, { recursive: true })
  const databaseDir = await mkdtemp(join(testRoot, 'test-'))
  if (dirname(databaseDir) !== testRoot) throw new Error('Temporary database is outside its test directory.')
  const server = new EmbeddedPostgres({
    databaseDir,
    port,
    user: 'postgres',
    password,
    persistent: true,
    autoRehydrateSymlinks: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {}
  })
  const connectionString = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres`
  const db = createDatabase(connectionString)
  const drains = new Set<() => Promise<unknown>>()
  const stopPostgres = server.stop.bind(server)
  let stopping: Promise<void> | undefined
  const stop = () => stopping ??= (async () => {
    const errors: unknown[] = []
    const drainResults = await Promise.allSettled([...drains].map((drain) => Promise.resolve().then(drain)))
    drains.clear()
    for (const result of drainResults) if (result.status === 'rejected') errors.push(result.reason)
    for (const cleanup of [
      () => db.destroy(),
      () => stopPostgres(),
      () => rm(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    ]) {
      try { await cleanup() } catch (cause) { errors.push(cause) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Test database teardown failed.')
  })()
  // The library's exit hook must use the same drain order as explicit teardown.
  server.stop = stop
  try {
    await server.initialise()
    await server.start()
  } catch (cause) { await stop(); throw cause }
  return {
    db,
    connectionString,
    databaseDir,
    beforeStop: (drain: () => Promise<unknown>) => { drains.add(drain); return () => { drains.delete(drain) } },
    stop
  }
}

export async function createTestDatabase() {
  const database = await startEmbeddedPostgres()
  try { await migrateToLatest(database.db) }
  catch (cause) { await database.stop(); throw cause }
  return database
}
