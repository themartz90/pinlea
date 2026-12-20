import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'

export function presentEpoch(epoch: string) {
  return /^\d+$/.test(epoch) ? Number(epoch) : epoch
}

export async function rotateSyncLineages(db: Kysely<Database>, ownerId?: string) {
  let query = db.selectFrom('owner_streams').select('owner_id')
  if (ownerId) query = query.where('owner_id', '=', ownerId)
  const owners = await query.execute()
  for (const owner of owners) await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', owner.owner_id).forUpdate().executeTakeFirstOrThrow()
    await trx.updateTable('owner_streams').set({ sync_epoch: randomUUID(), lineage_started_at: new Date(), replay_floor: Number(row.next_cursor) - 1 })
      .where('owner_id', '=', owner.owner_id).execute()
    await trx.deleteFrom('events').where('owner_id', '=', owner.owner_id).execute()
    await trx.deleteFrom('bootstrap_snapshots').where('owner_id', '=', owner.owner_id).execute()
    await trx.updateTable('operation_receipts').set({ result: null }).where('owner_id', '=', owner.owner_id).execute()
  })
  return owners.length
}
