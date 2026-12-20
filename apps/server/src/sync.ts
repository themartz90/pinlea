import { createHash, randomUUID } from 'node:crypto'
import { sql, Transaction, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { Problem } from './problem'
import { presentEpoch } from './lineage'

export type MutationSyncOptions = { epoch?: number | string | undefined; originEpoch?: number | string | undefined; queuedAt?: string | undefined }

export function requireOperationLineage(owner: { sync_epoch: string; lineage_started_at: Date }, input: MutationSyncOptions) {
  if (input.epoch !== undefined && String(input.epoch) !== owner.sync_epoch) {
    throw new Problem(409, 'STALE_EPOCH', 'The server was restored. Bootstrap again and reconcile pending work.')
  }
  if (input.originEpoch !== undefined && String(input.originEpoch) !== owner.sync_epoch) {
    throw new Problem(409, 'STALE_EPOCH', 'The operation originated in another restore lineage. Reconcile the preserved draft first.')
  }
  if (input.originEpoch === undefined && input.queuedAt && new Date(input.queuedAt) < owner.lineage_started_at) {
    throw new Problem(409, 'STALE_EPOCH', 'This operation was queued before the restore lineage. Reconcile the preserved draft first.')
  }
}

export function canonicalOperationId(value: string) {
  return /^import-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-/.test(value)
    ? `importop:${createHash('sha256').update(value).digest('hex')}` : value
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalize(item)]))
  }
  return value
}

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

const syncNotifications = new EventTarget()

export function notifyOwnerSync(ownerId: string) {
  syncNotifications.dispatchEvent(new Event(ownerId))
}

export function waitForSyncNotification(ownerId: string, timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      syncNotifications.removeEventListener(ownerId, handler)
      resolve()
    }, timeoutMs)
    const handler = () => {
      clearTimeout(timer)
      resolve()
    }
    syncNotifications.addEventListener(ownerId, handler, { once: true })
  })
}

export async function withinWriteTransaction<T>(db: Kysely<Database>, work: (trx: Kysely<Database>) => Promise<T>) {
  if (!(db instanceof Transaction)) return (db as Kysely<Database>).transaction().execute(work)
  const name = `openkeep_${randomUUID().replaceAll('-', '')}`
  await sql.raw(`SAVEPOINT "${name}"`).execute(db)
  try {
    const result = await work(db as unknown as Kysely<Database>)
    await sql.raw(`RELEASE SAVEPOINT "${name}"`).execute(db)
    return result
  } catch (error) {
    await sql.raw(`ROLLBACK TO SAVEPOINT "${name}"`).execute(db)
    throw error
  }
}

export async function commitWithReceipt<Result extends object>(db: Kysely<Database>, input: {
  ownerId: string
  operationId: string
  endpoint: string
  payload: unknown
  epoch?: number | string | undefined
  originEpoch?: number | string | undefined
  queuedAt?: string | undefined
  beforeReceipt?: (trx: Kysely<Database>) => Promise<unknown>
  write: (trx: Kysely<Database>) => Promise<{
    result: Result
    resourceType: string
    resourceId: string
    revision?: number
    kind: string
    eventPayload?: unknown
  }>
}) {
  input = { ...input, operationId: canonicalOperationId(input.operationId) }
  const operationFingerprint = fingerprint(input.payload)
  const committed = await withinWriteTransaction(db, async (trx) => {
    const owner = await trx.selectFrom('owner_streams').selectAll()
      .where('owner_id', '=', input.ownerId).forUpdate().executeTakeFirstOrThrow()
    requireOperationLineage(owner, input)
    await input.beforeReceipt?.(trx)
    const receipt = await trx.selectFrom('operation_receipts').selectAll()
      .where('owner_id', '=', input.ownerId)
      .where('operation_id', '=', input.operationId)
      .where('endpoint', '=', input.endpoint)
      .executeTakeFirst()
    if (receipt) {
      if (receipt.result === null || receipt.created_at < new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)) {
        throw new Problem(409, 'OPERATION_RECONCILIATION_REQUIRED', 'This operation receipt has expired. Reconcile against current server state.')
      }
      if (receipt.fingerprint !== operationFingerprint) {
        throw new Problem(409, 'OPERATION_CONFLICT', 'This operation ID was already used with another payload.')
      }
      return receipt.result as Result & { cursor: number; epoch: number | string }
    }
    if (input.queuedAt && new Date(input.queuedAt) < new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)) {
      throw new Problem(409, 'OPERATION_RECONCILIATION_REQUIRED', 'This queued operation is too old to retry blindly. Reconcile it first.')
    }

    const written = await input.write(trx)
    const stream = await trx.selectFrom('owner_streams').select('next_cursor').where('owner_id', '=', input.ownerId).executeTakeFirstOrThrow()
    const cursor = Number(stream.next_cursor)
    await trx.updateTable('owner_streams').set({ next_cursor: cursor + 1 })
      .where('owner_id', '=', input.ownerId).execute()
    await trx.insertInto('events').values({
      owner_id: input.ownerId,
      cursor,
      epoch: owner.sync_epoch,
      operation_id: input.operationId,
      resource_type: written.resourceType,
      resource_id: written.resourceId,
      revision: written.revision ?? null,
      kind: written.kind,
      payload: written.eventPayload === undefined ? undefined : JSON.stringify(written.eventPayload)
    }).execute()
    const result = { ...written.result, cursor, epoch: presentEpoch(owner.sync_epoch) }
    await trx.insertInto('operation_receipts').values({
      owner_id: input.ownerId,
      operation_id: input.operationId,
      endpoint: input.endpoint,
      fingerprint: operationFingerprint,
      resource_type: written.resourceType,
      resource_id: written.resourceId,
      result: JSON.stringify(result)
    }).execute()
    return result
  })
  syncNotifications.dispatchEvent(new Event(input.ownerId))
  return committed
}
