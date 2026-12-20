import { createDatabase } from '@openkeep/db'
import { processImports } from '../src/import'

const db = createDatabase(process.env.OPENKEEP_CRASH_DATABASE!)
try {
  await processImports(db, process.env.OPENKEEP_CRASH_MEDIA!, { afterMediaStaged: async () => {
    process.send?.({ staged: true })
    await new Promise(() => {})
  } })
} finally { await db.destroy() }
