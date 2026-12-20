import { createDatabase } from './database'
import { migrateToLatest } from './migrate'

const connectionString = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/openkeep'
const db = createDatabase(connectionString)

try {
  const results = await migrateToLatest(db)
  for (const result of results ?? []) {
    console.log(`${result.migrationName}: ${result.status}`)
  }
} finally {
  await db.destroy()
}
