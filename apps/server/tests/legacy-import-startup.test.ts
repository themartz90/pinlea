import { fork } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { accountStorageBytes, drainFileDeletions } from '../src/media'
import { cleanupImportStorage } from '../src/import-storage'

it('starts above quota, inventories legacy ZIPs durably and leaves cleanup and another account usable', async () => {
  const database = await createTestDatabase()
  const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-over-quota-startup-'))
  let child: ReturnType<typeof fork> | undefined
  try {
    for (const username of ['over-quota', 'healthy']) await createAccount(database.db, { username, displayName: username, password: 'synthetic-startup-password' })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'over-quota').executeTakeFirstOrThrow()
    const archive = Buffer.from(zipSync({ 'Keep/legacy.html': strToU8('<html><body>Retained synthetic source</body></html>') }))
    const ids = [randomUUID(), randomUUID()]
    for (const [index, id] of ids.entries()) {
      await database.db.insertInto('imports').values({ owner_id: owner.id, id, kind: 'takeout', status: 'cancelled', source_state: 'legacy', report: '[]' }).execute()
      await writeFile(join(mediaRoot, `${id}.import${index ? '.upload' : ''}`), archive)
    }
    const socket = createServer()
    socket.listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const address = socket.address() as { port: number }
    await new Promise<void>((resolve) => socket.close(() => resolve()))
    const baseUrl = `http://127.0.0.1:${address.port}`
    child = fork(fileURLToPath(new URL('../src/index.ts', import.meta.url)), [], { execArgv: ['--import', 'tsx'], stdio: 'ignore', env: {
      ...process.env, NODE_ENV: 'development', DATABASE_URL: database.connectionString, HOST: '127.0.0.1', PORT: String(address.port),
      OPENKEEP_BASE_URL: baseUrl, OPENKEEP_COOKIE_SECURE: 'false', OPENKEEP_MEDIA_ROOT: mediaRoot,
      OPENKEEP_MEDIA_QUOTA_BYTES: '1', OPENKEEP_TOKEN_SECRET: 'synthetic-startup-token-secret'
    } })
    await expect.poll(async () => fetch(`${baseUrl}/ready`).then((r) => r.status).catch(() => 0), { timeout: 30_000 }).toBe(200)
    const login = async (username: string) => {
      const response = await fetch(`${baseUrl}/api/v1/auth/login`, { method: 'POST', headers: { origin: baseUrl, 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'synthetic-startup-password' }) })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')!.split(';')[0]!
    }
    const healthyCookie = await login('healthy')
    const save = () => fetch(`${baseUrl}/api/v1/notes`, { method: 'POST', headers: { cookie: healthyCookie, origin: baseUrl, 'content-type': 'application/json', 'idempotency-key': randomUUID() }, body: JSON.stringify({ type: 'text', title: 'Healthy account remains writable', content: { format: 'markdown', value: 'Synthetic' } }) })
    expect((await save()).status).toBe(201)
    const cookie = await login('over-quota')
    const jobs = await (await fetch(`${baseUrl}/api/v1/imports`, { headers: { cookie } })).json() as { imports: Array<{ sourceState: string; retainedSourceBytes: number }> }
    expect(jobs.imports).toHaveLength(2)
    expect(jobs.imports.every((job) => job.sourceState === 'ready' && job.retainedSourceBytes === archive.length)).toBe(true)
    expect(await accountStorageBytes(database.db, owner.id)).toBe(archive.length * 2)
    for (const id of ids) {
      expect(await readFile(join(mediaRoot, `${id}.import`))).toEqual(archive)
      const row = await database.db.selectFrom('imports').select('archive_digest').where('id', '=', id).executeTakeFirstOrThrow()
      expect(row.archive_digest).toBe(createHash('sha256').update(archive).digest('hex'))
    }
    const allocation = await fetch(`${baseUrl}/api/v1/imports?kind=takeout`, { method: 'POST', headers: { cookie, origin: baseUrl, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': randomUUID() }, body: archive })
    expect(allocation.status).toBe(413)
    expect((await allocation.json() as { code: string }).code).toBe('MEDIA_QUOTA_EXCEEDED')
    const discarded = await fetch(`${baseUrl}/api/v1/imports/${ids[0]}/discard-source`, { method: 'POST', headers: { cookie, origin: baseUrl, 'idempotency-key': randomUUID() } })
    expect(discarded.status).toBe(200)
    await database.db.updateTable('imports').set({ source_delete_after: new Date(0) }).where('id', '=', ids[1]!).execute()
    await cleanupImportStorage(database.db)
    expect(await drainFileDeletions(database.db, mediaRoot)).toEqual({ deferred: [] })
    expect(await accountStorageBytes(database.db, owner.id)).toBe(0)
    expect((await save()).status).toBe(201)
  } finally {
    if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited }
    await database.stop()
    await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, 90_000)
