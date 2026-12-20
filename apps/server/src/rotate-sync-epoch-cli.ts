import { createDatabase, migrateToLatest } from '@openkeep/db'
import { loadConfig } from './config'
import { rotateSyncLineages } from './lineage'

const username = process.argv[2]
if (!username) throw new Error('Usage: rotate-sync-epoch <username>')
const db = createDatabase(loadConfig().databaseUrl)
try {
  await migrateToLatest(db)
  if (username === '--all') {
    console.log(`Created fresh restore lineages for ${await rotateSyncLineages(db)} accounts`)
  } else {
    const user = await db.selectFrom('users').select('id').where('normalized_username', '=', username.toLowerCase()).executeTakeFirstOrThrow()
    await rotateSyncLineages(db, user.id)
    console.log('Created a fresh account restore lineage')
  }
} finally {
  await db.destroy()
}
