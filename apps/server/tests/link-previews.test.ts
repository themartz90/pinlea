import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import { createPreviewService } from '../src/link-previews'
import type { FetchedPreview } from '../src/preview-fetch'
import type { ServerConfig } from '../src/config'

const fetcher = vi.hoisted(() => vi.fn())
vi.mock('../src/preview-fetch', () => ({ fetchLinkPreview: fetcher }))
const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-preview-password'
const config: ServerConfig = { port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false, tokenSecret: 'synthetic-preview-secret', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null }
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: Awaited<ReturnType<typeof buildApp>>
let cookie: string, ownerId: string, noteId: string, epoch: string
const result: FetchedPreview = { title: 'Synthetic site', description: 'Local fixture', image: Buffer.from([255, 216, 255, 217]), status: 'ready' }
beforeAll(async () => { database = await createTestDatabase() })
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  fetcher.mockReset().mockResolvedValue(result)
  app = await buildApp({ db: database.db, config }); await app.ready()
  await createAccount(database.db, { username: 'preview', displayName: 'Preview', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'preview', password } })
  cookie = String(login.headers['set-cookie']).split(';')[0]!
  ownerId = login.json().user.id
  const created = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': crypto.randomUUID() }, payload: { type: 'text', title: 'Link', content: { format: 'markdown', value: 'https://example.com/' } } })
  expect(created.statusCode).toBe(201); noteId = created.json().id; epoch = String(created.json().epoch)
})
afterEach(async () => { await app.close() })
afterAll(async () => { await database.stop() })
const headers = () => ({ origin, cookie, 'sync-epoch': epoch })
const post = () => app.inject({ method: 'POST', url: `/api/v1/notes/${noteId}/link-preview`, headers: headers() })
async function consent(enabled = true) { await database.db.updateTable('users').set({ preferences: { theme: 'system', layout: 'masonry', density: 'comfortable', linkPreviews: enabled }, preferences_revision: sql`preferences_revision + 1` }).where('id', '=', ownerId).execute() }
it('defaults off; GET never fetches; enabled POST caches once without changing note revision', async () => {
  expect((await post()).statusCode).toBe(403); expect(fetcher).not.toHaveBeenCalled()
  await consent()
  expect((await app.inject({ url: `/api/v1/notes/${noteId}/link-preview`, headers: headers() })).json()).toEqual({ preview: null })
  expect(fetcher).not.toHaveBeenCalled()
  const first = await post(); expect(first.statusCode).toBe(200); expect(first.json().preview.title).toBe('Synthetic site')
  expect((await post()).json()).toEqual(first.json()); expect(fetcher).toHaveBeenCalledTimes(1)
  const image = await app.inject({ url: `/api/v1/notes/${noteId}/link-preview/image`, headers: headers() })
  expect(image.statusCode).toBe(200); expect(image.headers['content-type']).toBe('image/jpeg'); expect(image.headers['cache-control']).toContain('no-store')
  expect((await database.db.selectFrom('notes').select('revision').where('id', '=', noteId).executeTakeFirstOrThrow()).revision).toBe(1)
})
it('denies foreign notes, changed account binding, stale epochs and write-only capture tokens before fetching', async () => {
  await consent()
  const other = await createAccount(database.db, { username: 'other', displayName: 'Other', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
  const otherCookie = String(login.headers['set-cookie']).split(';')[0]!
  expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${noteId}/link-preview`, headers: { ...headers(), cookie: otherCookie } })).statusCode).toBe(404)
  expect((await app.inject({ url: `/api/v1/notes/${noteId}/link-preview/image?accountId=${other.id}`, headers: headers() })).statusCode).toBe(409)
  expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${noteId}/link-preview`, headers: { ...headers(), 'sync-epoch': '999' } })).statusCode).toBe(409)
  const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { ...headers(), 'idempotency-key': crypto.randomUUID() }, payload: { name: 'Capture only', password, scopes: ['notes:write'] } })
  expect(token.statusCode).toBe(201)
  expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${noteId}/link-preview`, headers: { authorization: `Bearer ${token.json().secret}`, 'sync-epoch': epoch } })).statusCode).toBe(403)
  expect(fetcher).not.toHaveBeenCalled()
})
it.each(['url', 'trash', 'consent', 'epoch', 'purge'])('invalidates cache on %s', async change => {
  await consent(); expect((await post()).statusCode).toBe(200)
  if (change === 'url') await database.db.updateTable('notes').set({ plain_text: 'https://other.example/' }).where('id', '=', noteId).execute()
  if (change === 'trash') await database.db.updateTable('notes').set({ trashed_at: new Date() }).where('id', '=', noteId).execute()
  if (change === 'consent') await consent(false)
  if (change === 'epoch') await database.db.updateTable('owner_streams').set({ sync_epoch: 'restored' }).where('owner_id', '=', ownerId).execute()
  if (change === 'purge') await database.db.deleteFrom('notes').where('id', '=', noteId).execute()
  expect(await database.db.selectFrom('link_previews').selectAll().execute()).toEqual([])
})
it.each(['consent', 'url', 'epoch'])('rejects a stale in-flight result after %s changes', async change => {
  await consent()
  let release!: (value: FetchedPreview) => void
  const held = new Promise<FetchedPreview>(resolve => { release = resolve })
  const loader = vi.fn(() => held)
  const pending = createPreviewService(database.db, loader)(ownerId, noteId, { epoch })
  await vi.waitFor(() => expect(loader).toHaveBeenCalled())
  if (change === 'consent') await consent(false)
  if (change === 'url') await database.db.updateTable('notes').set({ plain_text: 'https://changed.example/' }).where('id', '=', noteId).execute()
  if (change === 'epoch') await database.db.updateTable('owner_streams').set({ sync_epoch: 'restored' }).where('owner_id', '=', ownerId).execute()
  release(result)
  await expect(pending).rejects.toThrow()
  expect(await database.db.selectFrom('link_previews').selectAll().execute()).toEqual([])
})
it('caches unavailable metadata rather than repeatedly contacting a failing website', async () => {
  await consent(); fetcher.mockResolvedValue({ ...result, image: null, status: 'unavailable' })
  expect((await post()).json().preview.status).toBe('unavailable')
  await post(); expect(fetcher).toHaveBeenCalledTimes(1)
})

it('GET exposes stale negative cache as a miss, allowing a later POST to refresh it', async () => {
  await consent(); fetcher.mockResolvedValueOnce({ ...result, status: 'unavailable', image: null })
  expect((await post()).json().preview.status).toBe('unavailable')
  await database.db.updateTable('link_previews').set({ fetched_at: new Date(Date.now() - 2 * 86400000) }).execute()
  expect((await app.inject({ url: `/api/v1/notes/${noteId}/link-preview`, headers: headers() })).json()).toEqual({ preview: null })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect((await post()).json().preview.status).toBe('ready'); expect(fetcher).toHaveBeenCalledTimes(2)
})

it('does not let a slow unavailable result replace a concurrently published ready preview', async () => {
  await consent()
  let release!: (value: FetchedPreview) => void
  const slow = new Promise<FetchedPreview>(resolve => { release = resolve })
  const loader = vi.fn().mockImplementationOnce(() => slow).mockResolvedValueOnce(result)
  const create = createPreviewService(database.db, loader)
  const pending = create(ownerId, noteId, { epoch })
  await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1))
  expect((await create(ownerId, noteId, { epoch })).status).toBe('ready')
  release({ ...result, status: 'unavailable', image: null })
  expect((await pending).status).toBe('ready')
  expect((await database.db.selectFrom('link_previews').selectAll().executeTakeFirstOrThrow()).status).toBe('ready')
})
