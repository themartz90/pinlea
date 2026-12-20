import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import { sendNotification, setVapidDetails } from 'web-push'
import type { Database } from '@openkeep/db'
import type { ServerConfig } from './config'
import { Problem } from './problem'
import { commitWithReceipt, type MutationSyncOptions } from './sync'
import { approvePushDestination, pinnedPushAgent } from './push-destination'

type PushConfig = Pick<ServerConfig, 'vapidPublicKey' | 'vapidPrivateKey' | 'vapidSubject' | 'pushAllowedHosts'>
type PushSubscriptionRow = {
  owner_id: string; id: string; endpoint: string; keys: unknown; user_agent: string | null;
  revoked_at: Date | null; created_at: Date
}
type PushDeliveryRow = {
  owner_id: string; id: string; reminder_id: string; subscription_id: string; occurrence_at: Date;
  status: 'pending' | 'sending' | 'sent' | 'failed'; attempts: number; available_at: Date;
  lease_token: string | null; lease_until: Date | null; created_at: Date; updated_at: Date
}

function pushEnabled(config: PushConfig) {
  return Boolean(config.vapidPublicKey && config.vapidPrivateKey)
}

function presentSubscription(row: PushSubscriptionRow) {
  return {
    id: row.id, userAgent: row.user_agent, createdAt: row.created_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null
  }
}

export async function subscribePush(db: Kysely<Database>, ownerId: string, input: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string }, operationId: string, config: PushConfig, options: MutationSyncOptions = {}) {
  if (!pushEnabled(config)) throw new Problem(503, 'PUSH_NOT_CONFIGURED', 'Web Push is not configured on this server. The in-app inbox remains available.', false)
  const existingReceipt = await db.selectFrom('operation_receipts').select('operation_id')
    .where('owner_id', '=', ownerId).where('operation_id', '=', operationId).where('endpoint', '=', '/push/subscriptions').executeTakeFirst()
  if (!existingReceipt) {
    await approvePushDestination(input.endpoint, config.pushAllowedHosts)
  }
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/push/subscriptions', payload: input,
    write: async (trx) => {
      const id = randomUUID()
      await trx.insertInto('push_subscriptions').values({
        owner_id: ownerId, id, endpoint: input.endpoint, keys: JSON.stringify(input.keys), user_agent: input.userAgent ?? null
      }).onConflict((oc) => oc.doNothing()).execute()
      const existing = await trx.selectFrom('push_subscriptions').selectAll().where('endpoint', '=', input.endpoint).executeTakeFirstOrThrow()
      if (existing.owner_id !== ownerId) throw new Problem(409, 'PUSH_ENDPOINT_UNAVAILABLE', 'The push endpoint is already registered.')
      const row = await trx.updateTable('push_subscriptions').set({ keys: JSON.stringify(input.keys), revoked_at: null, user_agent: input.userAgent ?? null })
        .where('owner_id', '=', ownerId).where('id', '=', existing.id).returningAll().executeTakeFirstOrThrow()
      return { result: presentSubscription(row), resourceType: 'push_subscription', resourceId: row.id, kind: 'push.subscribed', eventPayload: { id: row.id } }
    }
  })
}

export async function listPushSubscriptions(db: Kysely<Database>, ownerId: string) {
  return (await db.selectFrom('push_subscriptions').selectAll().where('owner_id', '=', ownerId).where('revoked_at', 'is', null).execute()).map(presentSubscription)
}

export async function revokePushSubscription(db: Kysely<Database>, ownerId: string, id: string, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, queuedAt: options.queuedAt, originEpoch: options.originEpoch, endpoint: '/push/revoke', payload: { id },
    write: async (trx) => {
      const row = await trx.updateTable('push_subscriptions').set({ revoked_at: new Date() }).where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirst()
      if (!row) throw new Problem(404, 'SUBSCRIPTION_NOT_FOUND', 'The push subscription was not found.')
      return { result: presentSubscription(row), resourceType: 'push_subscription', resourceId: id, kind: 'push.revoked', eventPayload: { id } }
    }
  })
}

async function claimPushDelivery(db: Kysely<Database>) {
  return db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom('push_deliveries').selectAll('push_deliveries')
      .innerJoin('push_subscriptions', (join) => join.onRef('push_subscriptions.owner_id', '=', 'push_deliveries.owner_id').onRef('push_subscriptions.id', '=', 'push_deliveries.subscription_id'))
      .where('push_subscriptions.revoked_at', 'is', null).where((eb) => eb.or([
        eb.and([eb('push_deliveries.status', '=', 'pending'), eb('push_deliveries.available_at', '<=', new Date())]),
        eb.and([eb('push_deliveries.status', '=', 'sending'), eb('push_deliveries.lease_until', '<', new Date())])
      ])).orderBy('push_deliveries.available_at').forUpdate().skipLocked().limit(1).executeTakeFirst()
    if (!row) return null
    const token = randomUUID()
    await trx.updateTable('push_deliveries').set({ status: 'sending', lease_token: token, lease_until: new Date(Date.now() + 30_000), attempts: row.attempts + 1, updated_at: new Date() })
      .where('owner_id', '=', row.owner_id).where('id', '=', row.id).execute()
    return { ...row, attempts: row.attempts + 1, lease_token: token }
  })
}

async function finishPushDelivery(db: Kysely<Database>, row: PushDeliveryRow, token: string, success: boolean, terminal: boolean) {
  await db.updateTable('push_deliveries').set({
    status: success ? 'sent' : terminal ? 'failed' : 'pending',
    available_at: new Date(Date.now() + Math.min(300_000, 2 ** row.attempts * 1000)),
    lease_token: null, lease_until: null, updated_at: new Date()
  }).where('owner_id', '=', row.owner_id).where('id', '=', row.id).where('lease_token', '=', token).execute()
}

export async function processPushDeliveries(db: Kysely<Database>, config: PushConfig) {
  if (!pushEnabled(config)) return 0
  setVapidDetails(config.vapidSubject ?? 'mailto:admin@localhost', config.vapidPublicKey!, config.vapidPrivateKey!)
  let processed = 0
  for (let count = 0; count < 25; count += 1) {
    const claimed = await claimPushDelivery(db)
    if (!claimed) break
    try {
      const subscription = await db.selectFrom('push_subscriptions').selectAll().where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.subscription_id).executeTakeFirst()
      if (!subscription || subscription.revoked_at) { await finishPushDelivery(db, claimed, claimed.lease_token!, false, true); continue }
      const keys = subscription.keys as { p256dh: string; auth: string }
      const destination = await approvePushDestination(subscription.endpoint, config.pushAllowedHosts)
      const agent = pinnedPushAgent(destination)
      let deadline: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([sendNotification({
        endpoint: subscription.endpoint, keys
      }, JSON.stringify({ type: 'reminder', reminderId: claimed.reminder_id, occurrenceAt: claimed.occurrence_at.toISOString(), url: '/reminders' }), { TTL: 60, timeout: 10_000, agent }),
      new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => { agent.destroy(); reject(new Error('Push delivery timed out')) }, 10_000) })]) }
      finally { clearTimeout(deadline); agent.destroy() }
      await finishPushDelivery(db, claimed, claimed.lease_token!, true, false)
    } catch (cause) {
      const status = typeof cause === 'object' && cause && 'statusCode' in cause ? Number(cause.statusCode) : 0
      if (status === 404 || status === 410) await db.updateTable('push_subscriptions').set({ revoked_at: new Date() }).where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.subscription_id).execute()
      await finishPushDelivery(db, claimed, claimed.lease_token!, false, cause instanceof Problem && cause.code === 'INVALID_PUSH_ENDPOINT' || [404, 410].includes(status) || claimed.attempts >= 5)
    }
    processed += 1
  }
  return processed
}
