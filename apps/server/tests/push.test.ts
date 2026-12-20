import { sql } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateVAPIDKeys, sendNotification } from 'web-push'
import type * as WebPush from 'web-push'
import { createServer } from 'node:http'
import { approvePushDestination, pinnedPushAgent, publicPushAddress } from '../src/push-destination'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { processDueReminders } from '../src/reminders'
import { processPushDeliveries } from '../src/push'
const { resolvePushDNS } = vi.hoisted(() => ({ resolvePushDNS: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }))
vi.mock('node:dns/promises', () => ({ lookup: resolvePushDNS }))

vi.mock('web-push', async (importOriginal) => {
  const actual = await importOriginal<typeof WebPush>()
  return { ...actual, sendNotification: vi.fn() }
})

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-push-password'
const vapid = generateVAPIDKeys()
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0
const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-push-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-push-media', staticRoot: null,
  vapidPublicKey: vapid.publicKey, vapidPrivateKey: vapid.privateKey, vapidSubject: 'mailto:test@example.com', pushAllowedHosts: ['push.example.test']
}
function key() { sequence += 1; return `push-operation-${sequence}` }
const endpoint = 'https://push.example.test/synthetic-subscription'
const subscription = { endpoint, keys: { p256dh: 'synthetic-public-key', auth: 'synthetic-auth' }, userAgent: 'Synthetic browser' }

beforeAll(async () => { database = await createTestDatabase() })
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  vi.mocked(sendNotification).mockReset()
  resolvePushDNS.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  vi.mocked(sendNotification).mockResolvedValue({ statusCode: 201, body: '', headers: {} })
  app = await buildApp({ db: database.db, config })
  await app.ready()
  await createAccount(database.db, { username: 'martin', displayName: 'Martin', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})
afterEach(async () => { await app.close() })
afterAll(async () => { await database.stop() })

async function occurrence() {
  const note = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { type: 'text', title: 'Private synthetic note title', content: { format: 'markdown', value: 'Private body' } }
  })
  const reminder = await app.inject({
    method: 'POST', url: '/api/v1/reminders', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { noteId: note.json().id, localDateTime: '2020-01-01T09:00', timeZone: 'UTC' }
  })
  expect(await processDueReminders(database.db, new Date('2020-01-02T00:00Z'))).toBe(1)
  return reminder.json()
}

describe('Web Push', () => {
  it('pins the approved address without a second DNS lookup and excludes nonpublic networks', async () => {
    for (const address of ['::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '100.64.0.1', '192.168.1.1']) expect(publicPushAddress(address)).toBe(false)
    const destination = await approvePushDestination(endpoint, config.pushAllowedHosts)
    resolvePushDNS.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const agent = pinnedPushAgent(destination)
    const resolved = await new Promise<string>((resolve, reject) => agent.options.lookup!('push.example.test', {}, (error, address) => error ? reject(error) : resolve(String(address))))
    expect(resolved).toBe('93.184.216.34')
    expect(resolvePushDNS).toHaveBeenCalledTimes(1)
    agent.destroy()
  })

  it('records simulated vendor acceptance through a local delivery test double', async () => {
    let received: unknown
    const vendor = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
      received = JSON.parse(Buffer.concat(chunks).toString('utf8')); response.writeHead(201); response.end()
    })
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve))
    try {
      const address = vendor.address(); if (!address || typeof address === 'string') throw new Error('No synthetic vendor port')
      vi.mocked(sendNotification).mockImplementationOnce(async (_subscription, payload) => {
        const response = await fetch(`http://127.0.0.1:${address.port}`, { method: 'POST', body: String(payload) })
        return { statusCode: response.status, body: '', headers: {} }
      })
      expect((await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: subscription })).statusCode).toBe(201)
      await occurrence(); expect(await processPushDeliveries(database.db, config)).toBe(1)
      expect(received).toMatchObject({ type: 'reminder', url: '/reminders' })
      expect(JSON.stringify(received)).not.toContain('Private')
      expect((await database.db.selectFrom('push_deliveries').selectAll().executeTakeFirstOrThrow()).status).toBe('sent')
    } finally { await new Promise<void>((resolve, reject) => vendor.close((error) => error ? reject(error) : resolve())) }
  })
  it('returns the committed registration receipt when DNS is temporarily unavailable', async () => {
    const operationId = key()
    const registered = await app.inject({
      method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': operationId }, payload: subscription
    })
    expect(registered.statusCode, registered.body).toBe(201)

    resolvePushDNS.mockRejectedValueOnce(Object.assign(new Error('Synthetic DNS outage'), { code: 'ENOTFOUND' }))
    const retry = await app.inject({
      method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': operationId }, payload: subscription
    })
    expect(retry.statusCode, retry.body).toBe(201)
    expect(retry.json()).toEqual(registered.json())

    const changedPayload = await app.inject({
      method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': operationId },
      payload: { ...subscription, userAgent: 'Changed browser' }
    })
    expect(changedPayload.statusCode).toBe(409)
    expect(changedPayload.json().code).toBe('OPERATION_CONFLICT')
  })

  it('rejects unapproved destinations, credentials and private address resolution', async () => {
    for (const destination of ['https://127.0.0.1/send', 'https://169.254.169.254/latest', 'https://push.example.test.evil/send', 'https://user:pass@push.example.test/send', 'https://push.example.test:8443/send']) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: { ...subscription, endpoint: destination } })
      expect(response.statusCode).toBe(422)
    }
    resolvePushDNS.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const response = await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: subscription })
    expect(response.statusCode).toBe(422)
    expect(sendNotification).not.toHaveBeenCalled()
  })

  it('revalidates legacy subscriptions at dispatch and never sends to a rebound private address', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: subscription })).statusCode).toBe(201)
    await occurrence()
    resolvePushDNS.mockResolvedValue([{ address: '10.0.0.1', family: 4 }])
    await processPushDeliveries(database.db, config)
    expect(sendNotification).not.toHaveBeenCalled()
    expect((await database.db.selectFrom('push_deliveries').selectAll().executeTakeFirstOrThrow()).status).toBe('failed')
  })
  it('sends generic payloads once per occurrence, retries failures, and revokes owned subscriptions', async () => {
    const subscribed = await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: subscription })
    expect(subscribed.statusCode, subscribed.body).toBe(201)
    await occurrence()
    expect(await processPushDeliveries(database.db, config)).toBe(1)
    expect(await processPushDeliveries(database.db, config)).toBe(0)
    expect(sendNotification).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(vi.mocked(sendNotification).mock.calls[0]![1] as string)
    expect(payload).toEqual({ type: 'reminder', reminderId: expect.any(String), occurrenceAt: '2020-01-01T09:00:00.000Z', url: '/reminders' })
    expect(JSON.stringify(payload)).not.toContain('Private')
    expect((await database.db.selectFrom('push_deliveries').selectAll().executeTakeFirstOrThrow()).status).toBe('sent')

    vi.mocked(sendNotification).mockRejectedValueOnce(Object.assign(new Error('Synthetic transport failure'), { statusCode: 500 }))
    await occurrence()
    expect(await processPushDeliveries(database.db, config)).toBe(1)
    expect((await database.db.selectFrom('push_deliveries').selectAll().orderBy('created_at', 'desc').executeTakeFirstOrThrow()).status).toBe('pending')
    await database.db.updateTable('push_deliveries').set({ available_at: new Date(Date.now() - 1000) }).execute()
    expect(await processPushDeliveries(database.db, config)).toBe(1)

    const id = subscribed.json().id
    const revoked = await app.inject({ method: 'DELETE', url: `/api/v1/push/subscriptions/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(revoked.json().revokedAt).toBeTruthy()
    expect((await app.inject({ url: '/api/v1/push/subscriptions', headers: { cookie } })).json().subscriptions).toEqual([])
  })

  it('prevents another account from taking over an endpoint', async () => {
    await app.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie, 'idempotency-key': key() }, payload: subscription })
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    const response = await app.inject({
      method: 'POST', url: '/api/v1/push/subscriptions', headers: { origin, cookie: otherCookie, 'idempotency-key': key() },
      payload: { ...subscription, keys: { p256dh: 'changed', auth: 'changed' } }
    })
    expect(response.statusCode).toBe(409)
    expect((await database.db.selectFrom('push_subscriptions').selectAll().executeTakeFirstOrThrow()).keys).toEqual(subscription.keys)
  })
})
