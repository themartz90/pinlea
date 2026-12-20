import { createCliInput } from './cli-input'
import { resetPassword } from './accounts'
import { createDatabase } from '@openkeep/db'
import { loadConfig } from './config'

const input = createCliInput()
const username = await input.question('Username: ')
const password = await input.password('New password (at least 12 characters): ')
input.close()
const db = createDatabase(loadConfig().databaseUrl)
try {
  const user = await resetPassword(db, username, password)
  console.log(`Reset the password and revoked sessions/tokens for ${user.id}`)
} finally {
  await db.destroy()
}
