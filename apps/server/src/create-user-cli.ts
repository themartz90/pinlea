import { createCliInput } from './cli-input'
import { createDatabase } from '@openkeep/db'
import { createAccount } from './accounts'
import { loadConfig } from './config'

const input = createCliInput()
const username = await input.question('Username: ')
const displayName = await input.question('Display name: ')
const password = await input.password('Password (at least 12 characters): ')
input.close()
const db = createDatabase(loadConfig().databaseUrl)
try {
  const user = await createAccount(db, { username, displayName, password })
  console.log(`Created account ${user.username} (${user.id})`)
} finally {
  await db.destroy()
}
