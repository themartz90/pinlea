import { Kysely, PostgresDialect } from 'kysely'
import { Client, Pool, type PoolClient } from 'pg'
import type { Database } from './schema'

export function createDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, max: 10 })
  const connections = new Set<PoolClient>()
  let drained: (() => void) | undefined
  pool.on('connect', client => connections.add(client))
  pool.on('remove', client => {
    connections.delete(client)
    if (!connections.size) drained?.()
  })
  pool.on('error', () => {
    // The pool removes the failed idle client. Active query errors reach their callers.
    console.warn('PostgreSQL closed an idle connection.')
  })
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: {
        Client,
        options: pool.options,
        connect: () => pool.connect(),
        async end() {
          await pool.end()
          // pg can finish end() before idle clients emit their final remove events.
          if (connections.size) await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              drained = undefined
              reject(new Error('Timed out closing idle PostgreSQL connections.'))
            }, 5000)
            drained = () => {
              clearTimeout(timeout)
              drained = undefined
              resolve()
            }
          })
        }
      }
    })
  })
}
