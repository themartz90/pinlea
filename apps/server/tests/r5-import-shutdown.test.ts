import { mkdtemp, rm } from 'node:fs/promises'
import type * as FileSystem from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { strToU8, zipSync } from 'fflate'
import { expect, it, vi } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../src/app'
import { startImport } from '../src/import'

const boundary = vi.hoisted(() => ({ entered: undefined as (() => void) | undefined, held: undefined as Promise<void> | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FileSystem>()
  return { ...fs, readFile: async (...args: any[]) => {
    if (String(args[0]).endsWith('.import') && boundary.held) { boundary.entered?.(); await boundary.held }
    return (fs.readFile as (...values: any[]) => Promise<unknown>)(...args)
  } }
})

it.each(['start', 'retry'] as const)('drains an accepted HTTP import %s held at its source read before app shutdown finishes', async (mode) => {
  const database = await createTestDatabase()
  const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r5-import-close-'))
  const origin = 'http://127.0.0.1:5173'
  const app = await buildApp({ db: database.db, config: { port: 0, host: '127.0.0.1', baseUrl: origin, databaseUrl: database.connectionString,
    cookieSecure: false, tokenSecret: 'synthetic-r5-import-close', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot, staticRoot: null } })
  let release!: () => void; let entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  boundary.entered = entered; boundary.held = new Promise<void>((resolve) => { release = resolve })
  let jobId: string | undefined
  try {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const base = `http://127.0.0.1:${address.port}`
    const setup = await fetch(`${base}/api/v1/auth/setup`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'import-close', displayName: 'Import close', password: 'synthetic-import-close-password' }) })
    expect(setup.status).toBe(201)
    const owner = await setup.json() as { user: { id: string } }
    const cookie = setup.headers.get('set-cookie')!.split(';')[0]!
    const archive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({ format: 'openkeep-export', version: 2,
      notes: [{ id: randomUUID(), type: 'text', title: 'Accepted import shutdown', document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } } }] })) }))
    if (mode === 'retry') {
      const staged = await startImport(database.db, owner.user.id, 'openkeep', archive, mediaRoot, false)
      jobId = staged.id
      await database.db.updateTable('imports').set({ status: 'failed' }).where('id', '=', jobId).execute()
    }
    const accepted = await fetch(`${base}/api/v1/imports${mode === 'retry' ? `/${jobId}/retry` : '?kind=openkeep'}`, { method: 'POST',
      headers: { origin, cookie, 'idempotency-key': randomUUID(), 'sync-epoch': '1', ...(mode === 'start' ? { 'content-type': 'application/zip' } : {}) },
      ...(mode === 'start' ? { body: archive } : {}) })
    expect(accepted.status).toBe(mode === 'start' ? 201 : 200)
    jobId = (await accepted.json() as { id: string }).id
    await ready
    let closed = false
    const closing = app.close().then(() => { closed = true })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const closedWhileHeld = closed
    release(); boundary.held = undefined
    await closing
    await vi.waitFor(async () => {
      expect((await database.db.selectFrom('imports').select('status').where('id', '=', jobId!).executeTakeFirstOrThrow()).status).toBe('succeeded')
    }, { timeout: 5000 })
    expect(closedWhileHeld).toBe(false)
    expect(await database.db.selectFrom('notes').select('id').where('owner_id', '=', owner.user.id).execute()).toHaveLength(1)
  } finally {
    release(); boundary.held = undefined; boundary.entered = undefined
    if (jobId) await vi.waitFor(async () => {
      expect((await database.db.selectFrom('imports').select('status').where('id', '=', jobId!).executeTakeFirstOrThrow()).status).not.toBe('running')
    }, { timeout: 5000 })
    await app.close(); await database.stop()
    await rm(mediaRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}, 30000)
