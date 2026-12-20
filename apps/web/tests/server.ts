import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../../server/src/app'
import type { ServerConfig } from '../../server/src/config'
import { registerTestControls } from './control'

const database = await createTestDatabase()
const config: ServerConfig = {
  port: 3000,
  host: '127.0.0.1',
  baseUrl: 'http://127.0.0.1:5173',
  databaseUrl: database.connectionString,
  cookieSecure: false,
  tokenSecret: 'synthetic-browser-test-secret',
  trustProxy: false,
  loginRateLimit: 100,
  trashRetentionDays: 7,
  mediaRoot: 'data/test-media',
  staticRoot: null
}
const app = await buildApp({ db: database.db, config })
database.beforeStop(() => app.close())
registerTestControls(app, database)
await app.listen({ port: 3000, host: '127.0.0.1' })


async function stop() {
  await database.stop()
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
