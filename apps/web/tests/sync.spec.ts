import { expect, test, type Page } from '@playwright/test'
import { openLabelsDialog, openPopover, ensureQuickCaptureExpanded } from './ux1-helpers'
const password = 'correct-horse-battery-staple'

async function signIn(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back|Notes/ })).toBeVisible()
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('Martin')
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else if (await page.getByRole('heading', { name: 'Welcome back' }).isVisible()) {
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

async function createNote(page: Page, title: string, text: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill(text)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
}

async function editNote(page: Page, title: string, text: string) {
  const card = page.locator('.note-card').filter({ has: page.getByText(title, { exact: true }) })
  await card.click()
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(text)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(card).toContainText(text)
}

async function retrySync(page: Page) {
  // Automatic recovery can remove the button between discovery and dispatch.
  // Each caller checks the resulting sync state, including when no click is needed.
  await page.getByRole('button', { name: /^(Retry sync|Sync now)$/ }).first().click({ timeout: 1000 }).catch(() => {})
}

async function localSyncState(page: Page) {
  return page.evaluate(async () => {
    const name = (await indexedDB.databases()).find((item) => item.name?.startsWith('openkeep-account-'))!.name!
    const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result) })
    const tx = db.transaction(['conflicts', 'outbox'], 'readonly')
    const results = await Promise.all(['conflicts', 'outbox'].map((store) => new Promise<unknown[]>((resolve) => {
      const request = tx.objectStore(store).getAll()
      request.onsuccess = () => resolve(request.result)
    })))
    db.close()
    return { conflicts: results[0]!, outbox: results[1]! }
  })
}

test('syncs an offline edit to an isolated second browser profile', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await signIn(pageA)
  await createNote(pageA, 'Shared note', 'Committed before offline')
  await signIn(pageB)
  await expect(pageB.locator('.note-card').filter({ hasText: 'Shared note' })).toBeVisible()

  await contextA.setOffline(true)
  await editNote(pageA, 'Shared note', 'Edited while offline')
  await expect(pageA.locator('.sync-status')).toContainText('1 pending')
  await expect(pageB.locator('.note-card').filter({ hasText: 'Shared note' })).not.toContainText('Edited while offline')
  const started = Date.now()
  await contextA.setOffline(false)
  await expect(pageB.locator('.note-card').filter({ hasText: 'Edited while offline' })).toBeVisible()
  console.log(`CP04 two-profile local sync observation: ${Date.now() - started} ms`)
  await expect(pageA.locator('.sync-status')).toHaveText('Synced')
  await contextA.close()
  await contextB.close()
})

test('preserves both versions and creates a conflict copy', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await signIn(pageA)
  await createNote(pageA, 'Conflict note', 'Base version')
  await signIn(pageB)
  await contextA.setOffline(true)
  await editNote(pageA, 'Conflict note', 'Device A draft')
  await editNote(pageB, 'Conflict note', 'Device B committed')
  await expect(pageB.locator('.sync-status')).toHaveText('Synced')
  await contextA.setOffline(false)
  await expect(pageA.locator('.conflict-banner')).toBeVisible()
  await pageA.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(pageA.locator('.conflict-view')).toContainText('Device A draft')
  await expect(pageA.locator('.conflict-view')).toContainText('Device B committed')
  await pageA.getByRole('button', { name: 'Keep local as a copy' }).click()
  await expect(pageA.locator('.note-card').filter({ hasText: 'Conflict note (conflict copy)' })).toBeVisible()
  await expect(pageA.locator('.note-card').filter({ has: pageA.getByText('Conflict note', { exact: true }) })).toContainText('Device B committed')
  await contextA.close()
  await contextB.close()
})

test('does not resurrect a note edited offline after remote deletion', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  pageB.on('dialog', (dialog) => dialog.accept())
  await signIn(pageA)
  await createNote(pageA, 'Deleted note', 'Base version')
  await signIn(pageB)
  await contextA.setOffline(true)
  await editNote(pageA, 'Deleted note', 'Offline recovery draft')
  await pageB.locator('.note-card').filter({ hasText: 'Deleted note' }).locator('.note-open').click()
  await openPopover(pageB, 'More note actions')
  await pageB.getByRole('button', { name: 'Move to trash' }).click()
  await expect(pageB.locator('.note-card').filter({ hasText: 'Deleted note' })).toHaveCount(0)
  await contextA.setOffline(false)
  await expect(pageA.locator('.conflict-banner')).toBeVisible()
  await pageA.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(pageA.locator('.conflict-view')).toContainText('Deleted on the server')
  await pageA.getByRole('button', { name: 'Keep local as a copy' }).click()
  await expect(pageA.locator('.note-card').filter({ hasText: 'Deleted note (conflict copy)' })).toBeVisible()
  await expect(pageA.locator('.note-card').filter({ hasText: 'Deleted note' })).toHaveCount(1)
  await contextA.close()
  await contextB.close()
})

test('coordinates multiple tabs through shared local persistence', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Tab note', 'Before tabs')
  const second = await page.context().newPage()
  await signIn(second)
  await page.context().setOffline(true)
  await editNote(page, 'Tab note', 'Shared offline edit')
  await expect(second.locator('.note-card').filter({ hasText: 'Shared offline edit' })).toBeVisible()
  await page.context().setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await second.reload()
  await expect(second.locator('.note-card').filter({ hasText: 'Shared offline edit' })).toBeVisible()
})

test('reconciles expired cursors and restore epochs without clearing pending work', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Epoch base', 'Committed')
  await page.context().setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Pending during recovery')
  await page.getByLabel('New note text').fill('Keep this pending note')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('1 pending')

  await page.request.post('http://127.0.0.1:3000/test/cursor-expiry', { headers: { origin: 'http://127.0.0.1:5173' } })
  await page.evaluate(async () => {
    const databases = await indexedDB.databases()
    const name = databases.find((database) => database.name?.startsWith('openkeep-account-'))?.name
    if (!name) throw new Error('No account database')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const tx = db.transaction('meta', 'readwrite')
    const meta = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const request = tx.objectStore('meta').get('sync')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    meta.cursor = 0
    await new Promise<void>((resolve, reject) => {
      const request = tx.objectStore('meta').put(meta)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
    })
    db.close()
  })
  await page.context().setOffline(false)
  await retrySync(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')

  await page.context().setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Pending after restore')
  await page.getByLabel('New note text').fill('Keep this too')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin: 'http://127.0.0.1:5173' } })
  await page.context().setOffline(false)
  await retrySync(page)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Keep this too')
  await page.getByRole('button', { name: 'Keep local as a copy' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Pending during recovery' })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Pending after restore' })).toBeVisible()
})

test('preserves pending work through authentication expiry and re-login', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await signIn(page)
  await page.context().setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Auth recovery')
  await page.getByLabel('New note text').fill('Still pending after login')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  expect((await page.request.post('http://127.0.0.1:3000/test/expire-session', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await page.context().setOffline(false)
  await retrySync(page)
  await expect(page.locator('.sync-status')).toContainText('Login required')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Auth recovery' })).toBeVisible()
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Auth recovery' })).toBeVisible()
  expect(errors).toEqual([])
})


async function trackLiveSync(page: Page) {
  await page.addInitScript(() => {
    const sources: EventSource[] = []
    const Original = EventSource
    window.EventSource = class extends Original {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options)
        sources.push(this)
        this.onopen = () => { document.body.dataset.streamCount = String(sources.length) }
      }
    }
    window.addEventListener('simulate-resync', () => sources.at(-1)?.dispatchEvent(new MessageEvent('sync-error', {
      data: JSON.stringify({ code: 'STALE_EPOCH' })
    })))
    window.addEventListener('unhandledrejection', () => { document.body.dataset.unhandled = 'yes' })
  })
}

for (const manual of [false, true]) {
  test(`a failed live resync reconnects ${manual ? 'after a failed manual retry' : 'automatically'}`, async ({ page }) => {
    await trackLiveSync(page)
    if (manual) await page.clock.install()
    await signIn(page)
    await expect(page.locator('body')).toHaveAttribute('data-stream-count', '1')
    await page.route('**/api/v1/sync/bootstrap', route => route.abort('failed'), { times: 1 })
    let offline = manual
    if (manual) await page.route('**/api/v1/sync/changes?*', route => offline ? route.abort() : route.continue())
    await page.evaluate(() => window.dispatchEvent(new Event('simulate-resync')))
    await expect(page.locator('.sync-message')).toContainText('Sync will retry')
    if (manual) {
      const failure = page.waitForEvent('requestfailed', request => request.url().includes('/sync/changes?'))
      await page.getByRole('button', { name: 'Retry sync' }).click()
      await failure
      await page.clock.fastForward(5100)
      await expect(page.locator('.sync-status')).not.toHaveText('Synced')
      offline = false
    }
    await expect(page.locator('body')).toHaveAttribute('data-stream-count', '2', { timeout: 12_000 })
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await expect(page.locator('body')).not.toHaveAttribute('data-unhandled', 'yes')
  })
}

for (const trigger of ['online', 'manual'] as const) {
  test(`late ${trigger} replay after logout cannot reopen sync or block the next login`, async ({ page }) => {
    await signIn(page)
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await page.evaluate(() => {
      window.addEventListener('unhandledrejection', () => { document.body.dataset.unhandled = 'yes' })
    })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const changes = '**/api/v1/sync/changes?*'
    await page.route(changes, async route => {
      await gate
      await route.abort()
    }, { times: 1 })
    const started = page.waitForRequest(changes)
    if (trigger === 'manual') {
      await page.evaluate(() => window.dispatchEvent(new Event('offline')))
      await page.getByRole('button', { name: 'Retry sync' }).click()
    } else await page.evaluate(() => window.dispatchEvent(new Event('online')))
    const request = await started
    await openPopover(page, 'Account menu')
    await page.getByRole('button', { name: 'Log out' }).click()
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
    const failed = page.waitForEvent('requestfailed', item => item === request)
    release()
    await failed
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await expect(page.locator('body')).not.toHaveAttribute('data-unhandled', 'yes')
  })
}

test('storage read errors while reporting sync status stay recoverable', async ({ page }) => {
  await signIn(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.evaluate(() => {
    const count = IDBObjectStore.prototype.count
    IDBObjectStore.prototype.count = function (...args) {
      if (this.name === 'outbox') throw new DOMException('Synthetic read failure', 'UnknownError')
      return count.apply(this, args)
    }
    window.addEventListener('restore-reads', () => { IDBObjectStore.prototype.count = count })
    window.addEventListener('unhandledrejection', () => { document.body.dataset.unhandled = 'yes' })
    window.dispatchEvent(new Event('offline'))
  })
  await expect(page.locator('.sync-message')).toContainText('read')
  await page.evaluate(() => window.dispatchEvent(new Event('restore-reads')))
  await page.getByRole('button', { name: 'Retry sync' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('body')).not.toHaveAttribute('data-unhandled', 'yes')
})

test('a local dispatch failure leaves the note queued and can be retried', async ({ page }) => {
  await signIn(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'outbox' && args[0]?.status === 'sending') {
        throw new DOMException('Synthetic dispatch failure', 'QuotaExceededError')
      }
      return put.apply(this, args)
    }
    window.addEventListener('restore-writes', () => { IDBObjectStore.prototype.put = put })
    window.addEventListener('unhandledrejection', () => { document.body.dataset.unhandled = 'yes' })
  })
  let sends = 0
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/notes') sends++
  })
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Still on this device')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card')).toContainText('Still on this device')
  await expect(page.locator('.sync-message')).toContainText('browser storage')
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  expect(sends).toBe(0)
  await page.evaluate(() => window.dispatchEvent(new Event('restore-writes')))
  await retrySync(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect(sends).toBe(1)
  await expect(page.locator('body')).not.toHaveAttribute('data-unhandled', 'yes')
  await page.reload()
  await expect(page.locator('.note-card')).toContainText('Still on this device')
})

test('cancelling logout preserves pending work and confirming it clears this account', async ({ page }) => {
  await signIn(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.route('**/api/v1/notes', route => route.request().method() === 'POST' ? route.abort() : route.continue())
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Local change')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card')).toContainText('Local change')
  const prompts: string[] = []
  page.on('dialog', async dialog => {
    prompts.push(dialog.message())
    if (prompts.length === 4) await dialog.accept()
    else await dialog.dismiss()
  })
  await openPopover(page, 'Account menu')
  const logOut = page.getByRole('button', { name: 'Log out' })
  await logOut.click()
  await expect.poll(() => prompts.length).toBe(2)
  expect(prompts[0]).toContain('Download a local JSON backup')
  expect(prompts[1]).toContain('Clear this account')
  await expect(page.locator('.app-shell')).toHaveJSProperty('inert', false)
  await expect(page.locator('.note-card')).toContainText('Local change')
  await logOut.click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(await page.evaluate(async () => {
    const name = (await indexedDB.databases()).find(entry => entry.name?.startsWith('openkeep-account-'))?.name
    if (!name) return 0
    const db = await new Promise<IDBDatabase>(resolve => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
    })
    const stores = Array.from(db.objectStoreNames)
    const tx = db.transaction(stores)
    const counts = await Promise.all(stores.map(store => new Promise<number>(resolve => {
      const request = tx.objectStore(store).count()
      request.onsuccess = () => resolve(request.result)
    })))
    db.close()
    return counts.reduce((total, count) => total + count, 0)
  })).toBe(0)
})

test('a late edit in another tab survives logout and is only synced by its own account', async ({ page }) => {
  await signIn(page)
  expect((await page.request.post('http://127.0.0.1:3000/test/create-account', { headers: { origin: 'http://127.0.0.1:5173' } })).ok()).toBe(true)
  const second = await page.context().newPage()
  await signIn(second)
  await expect(second.locator('.sync-status')).toHaveText('Synced')
  let release!: () => void
  let notify!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const loggedOut = new Promise<void>(resolve => { notify = resolve })
  await page.route('**/api/v1/auth/logout', async route => {
    const response = await route.fetch()
    notify()
    await delayed
    await route.fulfill({ response })
  }, { times: 1 })
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await loggedOut
  try {
    await second.route('**/api/v1/notes', route => route.request().method() === 'POST' ? route.abort() : route.continue())
    await ensureQuickCaptureExpanded(second)
    await second.getByLabel('New note title').fill('Edited during logout')
    await second.getByRole('button', { name: 'Close capture' }).click()
    await expect(second.locator('.note-card')).toContainText('Edited during logout')
    await second.close()
    await expect.soft(page.locator('.app-shell')).toHaveJSProperty('inert', true)
  } finally { release() }
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await expect.soft(page.getByRole('alert')).toContainText('Sign back in')
  await page.getByLabel('Username').fill('other')
  await page.getByLabel('Password').fill('synthetic-other-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card')).toHaveCount(0)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await signIn(page)
  await expect(page.locator('.note-card')).toContainText('Edited during logout')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
})

test('a later login in another tab survives delayed cache cleanup', async ({ page }) => {
  await signIn(page)
  expect((await page.request.post('http://127.0.0.1:3000/test/create-account', { headers: { origin: 'http://127.0.0.1:5173' } })).ok()).toBe(true)
  await page.evaluate(() => {
    const keys = caches.keys.bind(caches)
    caches.keys = async () => {
      document.body.dataset.cleaning = 'yes'
      await new Promise(resolve => window.addEventListener('finish-cleanup', resolve, { once: true }))
      return keys()
    }
  })
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-cleaning', 'yes')
  const second = await page.context().newPage()
  try {
    await second.goto('/')
    await second.getByLabel('Username').fill('other')
    await second.getByLabel('Password').fill('synthetic-other-password')
    await second.getByRole('button', { name: 'Log in', exact: true }).click()
    await expect(second.locator('.sync-status')).toHaveText('Synced')
  } finally { await page.evaluate(() => window.dispatchEvent(new Event('finish-cleanup'))) }
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  expect(await second.evaluate(() => JSON.parse(localStorage.getItem('openkeep-current-user') ?? 'null')?.username)).toBe('other')
  await createNote(second, 'New account', 'Synced after cleanup')
  await second.close()
})

test('keeps local notes isolated across account switches', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Martin private', 'Only Martin account')
  expect((await page.request.post('http://127.0.0.1:3000/test/create-account', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.getByLabel('Username').fill('other')
  await page.getByLabel('Password').fill('synthetic-other-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Martin private' })).toHaveCount(0)
  await createNote(page, 'Other private', 'Only other account')
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Martin private' })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Other private' })).toHaveCount(0)
})


test('requires an explicit decision for an edit made before a server restore', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Restore conflict', 'Restored base version')
  await page.context().setOffline(true)
  await editNote(page, 'Restore conflict', 'Old device edit')
  expect((await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await page.context().setOffline(false)
  await retrySync(page)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Old device edit')
  await expect(page.locator('.conflict-view')).toContainText('Restored base version')
  await page.getByRole('button', { name: 'Keep server', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Restore conflict' })).toContainText('Restored base version')
})

test('preserves legacy numeric and prior UUID outboxes for explicit reconciliation across two restores', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Lineage base', 'Committed base text')
  const epochs: Array<string | number> = []
  for (const round of [1, 2]) {
    const snapshot = await (await page.request.get('/api/v1/sync/bootstrap')).json()
    epochs.push(snapshot.epoch)
    if (round === 1) expect(snapshot.epoch).toBe(1)
    else expect(typeof snapshot.epoch).toBe('string')
    await page.context().setOffline(true)
    await editNote(page, 'Lineage base', `Offline edited text ${round}`)
    await ensureQuickCaptureExpanded(page)
    await page.getByLabel('New note title').fill(`Offline capture ${round}`)
    await page.getByLabel('New note text').fill(`Offline captured text ${round}`)
    await page.getByRole('button', { name: 'Close capture' }).click()
    await expect(page.locator('.sync-status')).toContainText('2 pending')
    if (round === 1) await page.evaluate(async () => {
      const name = (await indexedDB.databases()).find((item) => item.name?.startsWith('openkeep-account-'))!.name!
      const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result) })
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('outbox', 'readwrite')
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
        const request = tx.objectStore('outbox').getAll()
        request.onsuccess = () => { for (const operation of request.result) { delete operation.epoch; tx.objectStore('outbox').put(operation) } }
      })
      db.close()
    })
    expect((await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
    await page.context().setOffline(false)
    await retrySync(page)
    await expect(page.locator('.conflict-banner')).toBeVisible()
    await expect.poll(async () => (await localSyncState(page)).conflicts.length).toBe(2)
    expect((await localSyncState(page)).outbox).toHaveLength(0)
    const restored = await (await page.request.get('/api/v1/sync/bootstrap')).json()
    expect(restored.epoch).not.toBe(snapshot.epoch)
    expect(restored.notes.find((note: { title: string }) => note.title === 'Lineage base').plainText).toBe('Committed base text')
    expect(restored.notes.some((note: { title: string }) => note.title === `Offline capture ${round}`)).toBe(false)
    await page.reload()
    await expect(page.locator('.conflict-banner')).toBeVisible()
    await expect.poll(async () => (await localSyncState(page)).conflicts.length).toBe(2)
    await page.getByRole('button', { name: 'Compare conflict' }).click()
    for (let remaining = 2; remaining > 0; remaining -= 1) {
      await expect(page.locator('.conflict-view')).toContainText(`text ${round}`)
      await page.getByRole('button', { name: 'Keep local as a copy' }).click()
      if (remaining > 1) await expect.poll(async () => (await localSyncState(page)).conflicts.length).toBe(1)
    }
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await expect(page.locator('.note-card').filter({ hasText: `Offline capture ${round} (conflict copy)` })).toContainText(`Offline captured text ${round}`)
  }
  expect(epochs[0]).not.toBe(epochs[1])
})

test('orders trash after a pending create whose acknowledgement was lost', async ({ page }) => {
  await signIn(page)
  expect((await page.request.post('http://127.0.0.1:3000/test/drop-next-note-response', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Create then delete')
  await page.getByLabel('New note text').fill('Must not reappear')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  page.on('dialog', (dialog) => dialog.accept())
  await page.locator('.note-card').filter({ hasText: 'Create then delete' }).locator('.note-open').click()
  await openPopover(page, 'More note actions')
  await page.getByRole('button', { name: 'Move to trash' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const retry = page.getByRole('button', { name: 'Retry sync' })
  const now = page.getByRole('button', { name: 'Sync now' })
  if (await retry.isVisible()) await retry.evaluate((button: HTMLButtonElement) => button.click()).catch(() => {})
  else if (await now.isVisible()) await now.evaluate((button: HTMLButtonElement) => button.click()).catch(() => {})
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Create then delete' })).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Create then delete' })).toHaveCount(0)
})


test('does not rebase a stale tab over another tab’s acknowledged edit', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Stale tab', 'Base content')
  const second = await page.context().newPage()
  await signIn(second)
  await page.locator('.note-card').filter({ hasText: 'Stale tab' }).locator('.note-open').click()
  await second.locator('.note-card').filter({ hasText: 'Stale tab' }).locator('.note-open').click()

  await second.locator('.ProseMirror').click()
  await second.keyboard.press('ControlOrMeta+A')
  await second.keyboard.type('Second tab committed')
  await second.getByRole('button', { name: 'Close editor' }).click()
  await expect(second.getByRole('dialog')).toHaveCount(0)
  await expect(second.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Stale tab' })).toContainText('Second tab committed')

  await page.locator('.ProseMirror').click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type('First tab stale draft')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('First tab stale draft')
  await expect(page.locator('.conflict-view')).toContainText('Second tab committed')
})

test('replays an earlier concurrent event after acknowledging a local write', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await signIn(pageA)
  await createNote(pageA, 'Concurrent remote', 'Original remote text')
  await createNote(pageA, 'Concurrent local', 'Original local text')
  await signIn(pageB)

  let releaseReplay!: () => void
  const replayGate = new Promise<void>((resolve) => { releaseReplay = resolve })
  let markReplayStarted!: () => void
  const replayStarted = new Promise<void>((resolve) => { markReplayStarted = resolve })
  await pageA.route('**/api/v1/sync/changes?*', async (route) => {
    markReplayStarted()
    await replayGate
    await route.continue()
  })

  await editNote(pageB, 'Concurrent remote', 'Committed remotely before local acknowledgement')
  await replayStarted
  await editNote(pageA, 'Concurrent local', 'Committed locally after remote edit')
  await expect(pageA.locator('.sync-status')).toHaveText('Synced')
  releaseReplay()

  await expect(pageA.locator('.note-card').filter({ hasText: 'Concurrent remote' })).toContainText('Committed remotely before local acknowledgement')
  await contextA.close()
  await contextB.close()
})

test('automatically recovers when the initial server outage ends without an offline event', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await signIn(pageA)
  await createNote(pageA, 'Outage recovery', 'Available after recovery')
  await pageA.route('**/api/v1/sync/{bootstrap,changes*}', (route) => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'TEST_OUTAGE', message: 'Synthetic outage' })
  }))
  await pageA.reload()
  await expect(pageA.locator('.sync-message')).toContainText('Sync will retry')
  await pageA.unroute('**/api/v1/sync/{bootstrap,changes*}')
  await signIn(pageB)
  await expect(pageA.locator('.sync-status')).toHaveText('Synced', { timeout: 15_000 })
  await editNote(pageB, 'Outage recovery', 'Remote edit after outage')
  await expect(pageA.locator('.note-card').filter({ hasText: 'Outage recovery' })).toContainText('Remote edit after outage')
  await contextA.close()
  await contextB.close()
})

test('sends the previous epoch before a direct mutation is reconciled', async ({ page }) => {
  await signIn(page)
  const epochLabels = await openLabelsDialog(page)
  await epochLabels.getByLabel('New label', { exact: true }).fill('Epoch label')
  await epochLabels.getByRole('button', { name: 'Add label' }).click()
  await expect(epochLabels.getByRole('button', { name: 'Delete Epoch label', exact: true })).toBeVisible()
  let releaseBootstrap!: () => void
  const bootstrapGate = new Promise<void>((resolve) => { releaseBootstrap = resolve })
  let markBootstrapStarted!: () => void
  const bootstrapStarted = new Promise<void>((resolve) => { markBootstrapStarted = resolve })
  await page.route('**/api/v1/sync/bootstrap', async (route) => {
    markBootstrapStarted()
    await bootstrapGate
    await route.continue()
  })
  expect((await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await bootstrapStarted
  page.once('dialog', (dialog) => dialog.accept())
  await epochLabels.getByRole('button', { name: 'Delete Epoch label', exact: true }).click()
  await expect(page.locator('.error')).toContainText('server was restored')
  await expect(epochLabels.getByRole('button', { name: 'Epoch label', exact: true })).toBeVisible()
  await epochLabels.getByRole('button', { name: 'Close labels' }).click()
  releaseBootstrap()
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})


test('reconciles a pending label edit when another device deletes the label', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const pageA = await contextA.newPage()
  const pageB = await contextB.newPage()
  await signIn(pageA)
  const sharedLabels = await openLabelsDialog(pageA)
  await sharedLabels.getByLabel('New label', { exact: true }).fill('Shared label')
  await sharedLabels.getByRole('button', { name: 'Add label' }).click()
  await sharedLabels.getByRole('button', { name: 'Close labels' }).click()
  await createNote(pageA, 'Pending label edit', 'Base text')
  await expect(pageA.locator('.sync-status')).toHaveText('Synced')
  await pageA.locator('.note-card').filter({ hasText: 'Pending label edit' }).locator('.note-open').click()
  await contextA.setOffline(true)
  await openPopover(pageA, 'Edit note labels')
  await pageA.getByRole('dialog').getByRole('checkbox', { name: 'Shared label', exact: true }).click()
  await pageA.getByRole('button', { name: 'Close editor' }).click()
  await expect(pageA.locator('.sync-status')).toContainText('1 pending')
  await signIn(pageB)
  const remoteLabels = await openLabelsDialog(pageB)
  pageB.once('dialog', (dialog) => dialog.accept())
  await remoteLabels.getByRole('button', { name: 'Delete Shared label', exact: true }).click()
  await expect(remoteLabels.getByRole('button', { name: 'Shared label', exact: true })).toHaveCount(0)
  await remoteLabels.getByRole('button', { name: 'Close labels' }).click()
  await contextA.setOffline(false)
  await retrySync(pageA)
  await expect(pageA.locator('.sync-status')).toHaveText('Synced')
  await expect(pageA.locator('.conflict-banner')).toHaveCount(0)
  await expect(pageA.locator('.note-card').filter({ hasText: 'Pending label edit' })).toBeVisible()
  await contextA.close()
  await contextB.close()
})
