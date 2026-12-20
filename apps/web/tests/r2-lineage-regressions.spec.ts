import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded } from './ux1-helpers'

const origin = 'http://127.0.0.1:5173'
async function setup(page: Page) {
  await page.goto('/')
  await page.getByLabel('Display name').fill('Lineage fixture')
  await page.getByLabel('Username').fill('lineage-owner')
  await page.getByLabel('Password').fill('synthetic-lineage-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}
async function capture(page: Page, title: string, body: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill(body)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
}
async function edit(page: Page, title: string, body: string) {
  await page.locator('.note-card').filter({ has: page.getByText(title, { exact: true }) }).locator('.note-open').click()
  await page.locator('.ProseMirror').fill(body)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}
async function stored(page: Page) {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).find((item) => item.name?.startsWith('openkeep-account-'))!.name!
    const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result) })
    const stores = ['meta', 'notes', 'outbox', 'conflicts', 'remoteNotes', 'summaries', 'drafts', 'remoteTombstones']
    const tx = db.transaction(stores, 'readonly')
    const values = await Promise.all(stores.map((store) => new Promise<unknown[]>((resolve) => {
      const request = tx.objectStore(store).getAll()
      request.onsuccess = () => resolve(request.result)
    })))
    db.close()
    return { meta: values[0] as Array<{ epoch: string | number }>, notes: values[1]!, outbox: values[2]!, conflicts: values[3]!, remoteNotes: values[4]!, summaries: values[5]!, drafts: values[6]!, remoteTombstones: values[7]! }
  })
}
test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).status()).toBe(200)
})

test('does not let an old bootstrap replace the lineage and pending work installed by another tab', async ({ page: a, context }) => {
  await a.addInitScript(() => {
    const sources: EventSource[] = []
    ;(window as unknown as { lineageSources: EventSource[] }).lineageSources = sources
    const Original = EventSource
    window.EventSource = class extends Original {
      constructor(url: string | URL, options?: EventSourceInit) { super(url, options); sources.push(this) }
    }
  })
  await setup(a)
  await capture(a, 'Shared lineage base', 'Committed base')
  await expect(a.locator('.sync-status')).toHaveText('Synced')
  const b = await context.newPage()
  await b.goto('/')
  await expect(b.locator('.note-card').filter({ hasText: 'Shared lineage base' })).toBeVisible()
  let release!: () => void
  let captured!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const ready = new Promise<void>((resolve) => { captured = resolve })
  await a.evaluate(() => { for (const source of (window as unknown as { lineageSources: EventSource[] }).lineageSources) source.close() })
  await a.route('**/api/v1/sync/changes*', (route) => route.abort())
  let bootstrapRequests = 0
  await a.route('**/api/v1/sync/bootstrap', async (route) => {
    bootstrapRequests += 1
    const response = await route.fetch()
    captured()
    await held
    await route.fulfill({ response })
  })
  await a.evaluate(async () => {
    const syncPath = '/src/sync.ts'
    const localPath = '/src/local.ts'
    const { SyncManager } = await import(syncPath)
    const { openAccountDatabase } = await import(localPath)
    const id = JSON.parse(localStorage.getItem('openkeep-current-user')!).id
    const manager = new SyncManager(openAccountDatabase(id))
    ;(window as unknown as { lineageBootstrap: Promise<void> }).lineageBootstrap = manager.bootstrap()
  })
  await ready
  expect((await b.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin } })).status()).toBe(200)
  await b.evaluate(async () => {
    const syncPath = '/src/sync.ts'; const localPath = '/src/local.ts'
    const { SyncManager } = await import(syncPath)
    const { openAccountDatabase } = await import(localPath)
    const id = JSON.parse(localStorage.getItem('openkeep-current-user')!).id
    await new SyncManager(openAccountDatabase(id)).bootstrap()
  })
  await expect.poll(async () => typeof (await stored(b)).meta[0]?.epoch).toBe('string')
  await context.setOffline(true)
  await edit(b, 'Shared lineage base', 'New-lineage pending edit')
  await ensureQuickCaptureExpanded(b)
  await b.getByLabel('New note title').fill('New-lineage pending capture')
  await b.getByLabel('New note text').fill('Do not overwrite this')
  await b.getByRole('button', { name: 'Close capture' }).click()
  await expect.poll(async () => (await stored(b)).outbox.length).toBe(2)
  const queued = await stored(b)
  expect(queued.notes).toHaveLength(2)
  expect(queued.summaries).toHaveLength(2)
  await expect(b.locator('.note-card').filter({ hasText: 'New-lineage pending capture' })).toBeVisible()
  await expect(b.locator('.sync-status')).toContainText('2 pending')
  const before = await stored(b)
  expect(bootstrapRequests).toBe(1)
  release()
  await a.evaluate(async () => { await (window as unknown as { lineageBootstrap: Promise<void> }).lineageBootstrap })
  expect(await stored(a)).toEqual(before)
  expect(before.conflicts).toHaveLength(0)
  expect(before.outbox).toHaveLength(2)
  await context.setOffline(false)
  await expect(b.locator('.sync-status')).toHaveText('Synced', { timeout: 15_000 })
  const server = await (await b.request.get('/api/v1/sync/bootstrap')).json()
  expect(server.notes).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: 'Shared lineage base', plainText: 'New-lineage pending edit' }),
    expect.objectContaining({ title: 'New-lineage pending capture', plainText: 'Do not overwrite this' })
  ]))
})

test('syncs a first capture made before the first bootstrap without a restore conflict', async ({ page }) => {
  let release!: () => void
  let captured!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const ready = new Promise<void>((resolve) => { captured = resolve })
  await page.route('**/api/v1/sync/bootstrap', async (route) => {
    const response = await route.fetch()
    captured()
    await held
    await route.fulfill({ response })
  })
  await setup(page)
  await ready
  expect((await stored(page)).meta).toHaveLength(0)
  await capture(page, 'First capture before bootstrap', 'Fresh unrestored account')
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  release()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect((await stored(page)).conflicts).toHaveLength(0)
  expect((await (await page.request.get('/api/v1/sync/bootstrap')).json()).notes).toMatchObject([{ title: 'First capture before bootstrap' }])
})

test('saves post-restore edits and explicit recovery copies with a clock years behind', async ({ page, context }) => {
  await setup(page)
  await capture(page, 'Skewed clock base', 'Original text')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.clock.setFixedTime(new Date('2020-01-01T00:00:00Z'))
  await context.setOffline(true)
  await edit(page, 'Skewed clock base', 'Preserved pre-restore edit')
  expect((await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin } })).status()).toBe(200)
  await context.setOffline(false)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Preserved pre-restore edit')
  await page.getByRole('button', { name: 'Keep local as a copy' }).click()
  await expect(page.locator('.conflict-banner')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await edit(page, 'Skewed clock base', 'Current-lineage slow-clock edit')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await expect(page.locator('.note-card').filter({ has: page.getByText('Skewed clock base', { exact: true }) })).toContainText('Current-lineage slow-clock edit')
  await expect(page.locator('.note-card').filter({ hasText: 'Skewed clock base (conflict copy)' })).toContainText('Preserved pre-restore edit')
  expect((await stored(page)).outbox).toHaveLength(0)
  expect((await stored(page)).conflicts).toHaveLength(0)
})
