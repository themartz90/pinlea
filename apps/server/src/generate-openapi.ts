import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createDatabase } from '@openkeep/db'
import { buildApp } from './app'
import { loadConfig } from './config'

const db = createDatabase(loadConfig().databaseUrl)
const app = await buildApp({ db, config: loadConfig() })
try {
  await app.ready()
  const document = app.swagger()
  const directory = resolve('openapi')
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(directory, 'openapi.json'), `${JSON.stringify(document, null, 2)}\n`)
  console.log('Generated apps/server/openapi/openapi.json')
} finally {
  await app.close()
  await db.destroy()
}
