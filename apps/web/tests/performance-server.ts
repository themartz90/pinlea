import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../../server/src/app'
import { seedPerformanceFixture } from './performance-fixture'

const database = await createTestDatabase()
const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r3-performance-'))
const fixture = await seedPerformanceFixture(database.db, mediaRoot)
const app = await buildApp({ db: database.db, config: {
  port: 5183, host: '127.0.0.1', baseUrl: 'http://127.0.0.1:5183', databaseUrl: database.connectionString,
  cookieSecure: false, tokenSecret: 'synthetic-r3-performance-secret', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot, staticRoot: resolve('dist')
} })
database.beforeStop(() => app.close())
app.post('/test/performance/stop', async () => { setTimeout(() => { void stop() }, 50); return { ok: true } })
await app.listen({ port: 5183, host: '127.0.0.1' })
console.log(JSON.stringify({ ready: true, port: 5183, fixture }))

async function stop() {
  await database.stop()
  await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
