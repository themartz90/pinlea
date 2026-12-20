import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type SqlBool } from 'kysely'
import type { Database } from '@openkeep/db'
import { Problem } from './problem'
import { commitWithReceipt, type MutationSyncOptions } from './sync'
import { toNote } from './note-presenter'

function toLabel(row: { id: string; name: string; revision: number; created_at: Date }) {
  return { id: row.id, name: row.name, revision: row.revision, createdAt: row.created_at.toISOString() }
}

export function listLabels(db: Kysely<Database>, ownerId: string) {
  return db.selectFrom('labels').selectAll().where('owner_id', '=', ownerId).orderBy('name').execute()
    .then((labels) => labels.map(toLabel))
}

export async function validateLabelIds(db: Kysely<Database>, ownerId: string, labelIds: string[]) {
  const unique = new Set(labelIds)
  if (unique.size !== labelIds.length) throw new Problem(422, 'INVALID_LABELS', 'Label IDs must be unique.')
  if (!labelIds.length) return
  const count = await db.selectFrom('labels').select((eb) => eb.fn.countAll<number>().as('count'))
    .where('owner_id', '=', ownerId).where('id', 'in', labelIds).executeTakeFirstOrThrow()
  if (Number(count.count) !== labelIds.length) {
    throw new Problem(404, 'LABEL_NOT_FOUND', 'One or more labels were not found.')
  }
}

export async function createLabel(db: Kysely<Database>, ownerId: string, name: string, operationId: string, options: MutationSyncOptions = {}, imported?: { revision?: number | undefined; createdAt?: string | undefined }) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/labels', payload: { name },
    write: async (trx) => {
      const id = randomUUID()
      try {
        const label = await trx.insertInto('labels').values({
          owner_id: ownerId, id, name, normalized_name: name.trim().toLowerCase(),
          ...(imported?.revision ? { revision: imported.revision } : {}), ...(imported?.createdAt ? { created_at: new Date(imported.createdAt) } : {})
        }).returningAll().executeTakeFirstOrThrow()
        return { result: toLabel(label), resourceType: 'label', resourceId: id, revision: label.revision, kind: 'label.created', eventPayload: toLabel(label) }
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
          throw new Problem(409, 'LABEL_EXISTS', 'A label with that name already exists.')
        }
        throw error
      }
    }
  })
}

export async function renameLabel(db: Kysely<Database>, ownerId: string, id: string, name: string, revision: number, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/labels/rename', payload: { id, name, revision },
    write: async (trx) => {
      const current = await trx.selectFrom('labels').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!current) throw new Problem(404, 'LABEL_NOT_FOUND', 'The label was not found.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The label changed since it was read.')
      try {
        const updated = await trx.updateTable('labels').set({
          name, normalized_name: name.trim().toLowerCase(), revision: revision + 1
        }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
        return { result: toLabel(updated), resourceType: 'label', resourceId: id, revision: updated.revision, kind: 'label.updated', eventPayload: toLabel(updated) }
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
          throw new Problem(409, 'LABEL_EXISTS', 'A label with that name already exists.')
        }
        throw error
      }
    }
  })
}

export async function deleteLabel(db: Kysely<Database>, ownerId: string, id: string, revision: number, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/labels/delete', payload: { id, revision },
    write: async (trx) => {
      const current = await trx.selectFrom('labels').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!current) throw new Problem(404, 'LABEL_NOT_FOUND', 'The label was not found.')
      if (current.revision !== revision) throw new Problem(412, 'STALE_REVISION', 'The label changed since it was read.')
      const affected = await trx.updateTable('notes').set({
        label_ids: sql`array_remove(label_ids, ${id})`,
        revision: sql`revision + 1`,
        updated_at: new Date()
      }).where('owner_id', '=', ownerId).where(sql<SqlBool>`label_ids @> ARRAY[${id}]::text[]`)
        .returningAll().execute()
      const stream = await trx.selectFrom('owner_streams').select(['next_cursor', 'sync_epoch']).where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
      let cursor = Number(stream.next_cursor)
      for (const note of affected) {
        await trx.insertInto('events').values({
          owner_id: ownerId, cursor, epoch: stream.sync_epoch,
          operation_id: operationId, resource_type: 'note', resource_id: note.id,
          revision: note.revision, kind: 'note.updated', payload: JSON.stringify(toNote(note))
        }).execute()
        cursor += 1
      }
      await trx.updateTable('owner_streams').set({ next_cursor: cursor }).where('owner_id', '=', ownerId).execute()
      await trx.deleteFrom('labels').where('owner_id', '=', ownerId).where('id', '=', id).execute()
      const noteRevisions = affected.map((note) => ({ id: note.id, fromRevision: note.revision - 1, toRevision: note.revision }))
      return {
        result: { id, deleted: true as const, noteRevisions }, resourceType: 'label', resourceId: id,
        revision: revision + 1, kind: 'label.deleted', eventPayload: { id, deleted: true, noteRevisions }
      }
    }
  })
}
