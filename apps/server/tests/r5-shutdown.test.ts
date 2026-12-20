import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../src/app'

it('closes an active SSE stream and finishes its database work before app shutdown completes', async () => {
  const database = await createTestDatabase(); const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r5-shutdown-'))
  const origin = 'http://127.0.0.1:5173'
  const app = await buildApp({ db: database.db, config: { port: 0, host: '127.0.0.1', baseUrl: origin, databaseUrl: database.connectionString,
    cookieSecure: false, tokenSecret: 'synthetic-r5-shutdown-secret', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot, staticRoot: null } })
  const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const base = `http://127.0.0.1:${address.port}`
    const setup = await fetch(`${base}/api/v1/auth/setup`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'shutdown', displayName: 'Shutdown fixture', password: 'synthetic-shutdown-password' }) })
    expect(setup.status).toBe(201)
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!
    const stream = await fetch(`${base}/api/v1/sync/events?epoch=1&after=0`, { headers: { cookie }, signal: controller.signal })
    expect(stream.status).toBe(200)
    const reader = stream.body!.getReader(); await reader.read()
    const closing = app.close()
    const result = await Promise.race([closing.then(() => 'closed'), new Promise<string>((resolve) => { timer = setTimeout(() => resolve('blocked'), 2500) })])
    controller.abort(); await reader.cancel().catch(() => {}); await closing
    expect(result).toBe('closed')
  } finally {
    if (timer) clearTimeout(timer); controller.abort(); await app.close(); await database.stop()
    await rm(mediaRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}, 30000)
