import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'

export type ResourceReference = { type: 'note' | 'media' | 'processing_job'; id: string }

// Only schema-defined resource references participate, never prose or links.
export async function forgetResourcePayloads(db: Kysely<Database>, ownerId: string, resources: ResourceReference[]) {
  // A staged snapshot also contains historical note and derived media text.
  await db.deleteFrom('bootstrap_snapshots').where('owner_id', '=', ownerId).execute()
  const notes = resources.filter((r) => r.type === 'note').map((r) => r.id)
  const media = resources.filter((r) => r.type === 'media').map((r) => r.id)
  const jobs = resources.filter((r) => r.type === 'processing_job').map((r) => r.id)
  const references = (body: ReturnType<typeof sql>) => sql<boolean>`(
    ${body}->>'noteId' = ANY(${notes}::text[])
    OR jsonb_path_query_array(${body}, '$.noteUpdates[*].id') ?| ${notes}::text[]
    OR ${body}->'attachmentIds' ?| ${media}::text[]
    OR ${body}->>'audioAttachmentId' = ANY(${media}::text[])
    OR ${body}#>>'{drawing,backgroundAttachmentId}' = ANY(${media}::text[])
    OR ${body}#>>'{drawing,previewAttachmentId}' = ANY(${media}::text[])
    OR ${body}->>'attachmentId' = ANY(${media}::text[])
    OR ${body}#>>'{job,attachmentId}' = ANY(${media}::text[]))`
  const identities = sql<boolean>`(
    (resource_type = 'note' AND resource_id = ANY(${notes}::text[]))
    OR (resource_type = 'media' AND resource_id = ANY(${media}::text[]))
    OR (resource_type = 'processing_job' AND resource_id = ANY(${jobs}::text[])))`
  const last = await db.selectFrom('events').select((eb) => eb.fn.max<string>('cursor').as('cursor'))
    .where('owner_id', '=', ownerId).where('kind', 'not in', ['note.purged', 'media.deleted'])
    .where((eb) => eb.or([identities, references(sql.ref('payload'))])).executeTakeFirst()
  if (last?.cursor) await expireReplayThrough(db, ownerId, last.cursor)
  await db.updateTable('operation_receipts').set({ result: null }).where('owner_id', '=', ownerId)
    .where('result', 'is not', null).where(sql<boolean>`COALESCE(result->>'deleted', 'false') <> 'true'`)
    .where((eb) => eb.or([identities, references(sql.ref('result'))])).execute()
}

async function expireReplayThrough(db: Kysely<Database>, ownerId: string, cursor: string) {
  await db.updateTable('owner_streams').set({ replay_floor: sql`GREATEST(replay_floor, ${cursor}::bigint)` })
    .where('owner_id', '=', ownerId).execute()
  await db.deleteFrom('events').where('owner_id', '=', ownerId).where('cursor', '<=', cursor).execute()
}

export async function expireSyncPayloads(db: Kysely<Database>, olderThan = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)) {
  await db.deleteFrom('bootstrap_snapshots').where('expires_at', '<', new Date()).execute()
  const owners = await db.selectFrom('owner_streams').select('owner_id').execute()
  for (const owner of owners) {
    await db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', owner.owner_id).forUpdate().executeTakeFirstOrThrow()
      const last = await trx.selectFrom('events').select((eb) => eb.fn.max<string>('cursor').as('cursor'))
        .where('owner_id', '=', owner.owner_id).where('created_at', '<', olderThan).executeTakeFirst()
      if (last?.cursor) await expireReplayThrough(trx, owner.owner_id, last.cursor)
      await trx.updateTable('operation_receipts').set({ result: null }).where('owner_id', '=', owner.owner_id)
        .where('created_at', '<', olderThan).where('result', 'is not', null).execute()
    })
  }
}
