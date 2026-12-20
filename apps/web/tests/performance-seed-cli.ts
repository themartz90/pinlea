import { createDatabase } from '@openkeep/db'
import { seedPerformanceFixture } from './performance-fixture'

if (process.env.OPENKEEP_PERFORMANCE_DISPOSABLE !== '1' || !process.env.DATABASE_URL || !process.env.OPENKEEP_MEDIA_ROOT || !process.env.OPENKEEP_PERFORMANCE_AUDIO) throw new Error('This fixture requires explicit disposable-database and media settings.')
const db = createDatabase(process.env.DATABASE_URL)
try {
  const existing = await db.selectFrom('users').select('id').limit(1).execute()
  if (existing.length) throw new Error('Refusing to seed a database that already has an account.')
  console.log(JSON.stringify(await seedPerformanceFixture(db, process.env.OPENKEEP_MEDIA_ROOT, process.env.OPENKEEP_PERFORMANCE_AUDIO)))
} finally { await db.destroy() }
