import { expect, test, type Page, type APIRequestContext } from '@playwright/test'
import { readFile } from 'node:fs/promises'

import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
type ShellFile = { url: string; sha256: string }
type ShellFixture = { id: string; files: ShellFile[]; missingAsset?: boolean }
type ShellManifest = { id: string; files: ShellFile[] }

const origin = 'http://127.0.0.1:3000'
const invalidMarkdown = '# R5 recovery\n\n<script>window.__r5Invalid = true</script>'

test.beforeEach(async ({ request }) => {
  expect((await request.post(`${origin}/test/reset-shell`, { headers: { origin } })).status()).toBe(200)
  expect((await request.post(`${origin}/test/reset`, { headers: { origin } })).status()).toBe(200)
})

async function setup(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('R5 Browser')
  await page.getByLabel('Username').fill('r5-browser')
  await page.getByLabel('Password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await waitControlled(page)
}

async function waitControlled(page: Page) {
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
}

async function signInExisting(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await waitControlled(page)
}

async function addNote(page: Page, title: string, body: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill(body)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
}

async function updateShell(request: APIRequestContext, missingAsset = false): Promise<ShellFixture> {
  const response = await request.post(`${origin}/test/update-shell`, {
    headers: { origin }, data: { missingAsset }
  })
  expect(response.status(), await response.text()).toBe(200)
  return await response.json() as ShellFixture
}

async function requestUpdate(page: Page, request: APIRequestContext, missingAsset = false): Promise<ShellFixture> {
  const shell = await updateShell(request, missingAsset)
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    await registration.update()
  })
  await expect(page.locator('.update-banner')).toBeVisible()
  await expect.poll(() => page.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)
  await assertWaitingShellIsComplete(page, shell)
  return shell
}

async function assertWaitingShellIsComplete(page: Page, shell: ShellFixture) {
  const cacheName = `openkeep-shell-${shell.id}`
  const result = await page.evaluate(async ({ cacheName, files }) => {
    const cache = await caches.open(cacheName)
    const marker = await cache.match('/__openkeep-shell-complete__')
    const missing: string[] = []
    const mismatched: string[] = []
    for (const file of files) {
      const url = new URL(file.url, location.origin).href
      const response = await cache.match(url)
      if (!response) { missing.push(file.url); continue }
      const bytes = await response.arrayBuffer()
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      const actual = [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
      if (actual !== file.sha256) mismatched.push(file.url)
    }
    return { marker: Boolean(marker), missing, mismatched }
  }, { cacheName, files: shell.files })
  expect(result).toEqual({ marker: true, missing: [], mismatched: [] })
}

async function currentShell(page: Page): Promise<ShellManifest> {
  const response = await page.request.get('/sw.js')
  expect(response.ok()).toBe(true)
  const source = await response.text()
  const firstLine = source.split('\n', 1)[0]!.trim()
  const match = /^const shell = (.+?);?$/.exec(firstLine)
  if (!match) throw new Error('The production worker did not expose its first-line shell manifest.')
  return JSON.parse(match[1]!) as ShellManifest
}

async function cacheSnapshot(page: Page, cacheName: string) {
  return await page.evaluate(async (name) => {
    const cache = await caches.open(name)
    const snapshot: Record<string, string> = {}
    for (const request of await cache.keys()) {
      const response = await cache.match(request)
      if (!response) continue
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await response.arrayBuffer()))
      snapshot[new URL(request.url).pathname] = [...digest].map((value) => value.toString(16).padStart(2, '0')).join('')
    }
    return Object.fromEntries(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b)))
  }, cacheName)
}

async function waitForFailedInstall(page: Page) {
  return await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    const failed = new Promise<string>((resolve) => {
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing
        if (!worker) { resolve('missing-installing-worker'); return }
        const changed = () => {
          if (worker.state === 'redundant') resolve(worker.state)
        }
        worker.addEventListener('statechange', changed)
        changed()
      }, { once: true })
    })
    await registration.update()
    return await failed
  })
}

test('gates a real shell activation across tabs and restores an exact invalid editor draft', async ({ page, context, request }) => {
  await setup(page)
  const secondPage = await context.newPage()
  await signInExisting(secondPage)
  await addNote(page, 'R5 dirty editor', 'Committed body')

  await page.locator('.note-card').filter({ hasText: 'R5 dirty editor' }).locator('.note-open').click()
  await page.getByRole('button', { name: 'Markdown source' }).click()
  const source = page.getByLabel('Markdown source editor')
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    Object.assign(window, { restoreR5Storage: () => { IDBObjectStore.prototype.put = put } })
    IDBObjectStore.prototype.put = function (...args) { if (this.name === 'drafts') throw new DOMException('R5 synthetic storage failure', 'QuotaExceededError'); return put.apply(this, args) }
  })
  await source.fill(invalidMarkdown)
  await expect(page.getByRole('alert')).toContainText('R5 synthetic storage failure')
  await expect(source).toHaveValue(invalidMarkdown)

  const shell = await requestUpdate(secondPage, request)
  await secondPage.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(secondPage.locator('.update-banner')).toContainText('resolve any device storage errors in every open tab')
  await expect.poll(() => secondPage.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)
  await expect(page.getByRole('dialog')).toBeVisible()

  await page.evaluate(() => (window as unknown as { restoreR5Storage: () => void }).restoreR5Storage())
  await page.getByRole('button', { name: 'Retry saving', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('preserved on this device')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await context.setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('R5 active quick capture')
  await page.getByLabel('New note text').fill('Automatic capture preserved before update')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await secondPage.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(secondPage.locator('.update-banner')).toContainText(/sync pending/i)
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')

  const navigatedA = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame())
  const navigatedB = secondPage.waitForEvent('framenavigated', (frame) => frame === secondPage.mainFrame())
  await secondPage.getByRole('button', { name: 'Update Pinlea' }).click()
  await Promise.all([navigatedA, navigatedB])
  await expect.poll(() => page.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
  await expect.poll(() => secondPage.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
  await expect(page.locator('.note-card').filter({ hasText: 'R5 dirty editor' })).toBeVisible()

  await page.locator('.note-card').filter({ hasText: 'R5 dirty editor' }).locator('.note-open').click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue(invalidMarkdown)
  await expect(page.getByRole('alert')).toContainText('preserved on this device')
  expect(shell.files.some((file) => file.url === '/assets/r5-replacement.js')).toBe(true)
})

test('keeps pending outbox work gated across tabs until it syncs', async ({ page, context, request }) => {
  await setup(page)
  const secondPage = await context.newPage()
  await signInExisting(secondPage)
  const shell = await requestUpdate(secondPage, request)

  await context.setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('R5 outbox gate')
  await page.getByLabel('New note text').fill('This must sync before update')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('pending')
  await secondPage.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(secondPage.locator('.update-banner')).toContainText(/sync pending|pending changes/i)
  await expect.poll(() => secondPage.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)

  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced', { timeout: 30_000 })
  const navigatedA = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame())
  const navigatedB = secondPage.waitForEvent('framenavigated', (frame) => frame === secondPage.mainFrame())
  await secondPage.getByRole('button', { name: 'Update Pinlea' }).click()
  await Promise.all([navigatedA, navigatedB])
  await expect.poll(() => page.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
  await expect(secondPage.locator('.note-card').filter({ hasText: 'R5 outbox gate' })).toBeVisible()
  await assertWaitingShellIsComplete(page, shell)
})

test('retains the committed shell after a required asset fetch fails and reloads offline', async ({ page, request, context }) => {
  await setup(page)
  await addNote(page, 'R5 offline shell', 'Still available after failed update')
  const shellA = await currentShell(page)
  const cacheA = `openkeep-shell-${shellA.id}`
  const before = await cacheSnapshot(page, cacheA)
  expect(Object.keys(before).length).toBeGreaterThan(0)
  expect(Object.keys(before)).toContain('/__openkeep-shell-complete__')

  const shellB = await updateShell(request, true)
  const result = await waitForFailedInstall(page)
  expect(result).toBe('redundant')
  await expect(page.locator('.update-banner')).toHaveCount(0)
  const rejectedAsset = await page.request.get('/assets/r5-replacement.js')
  expect(rejectedAsset.status()).toBe(404)
  expect(await cacheSnapshot(page, cacheA)).toEqual(before)
  expect(await page.evaluate(async (id) => Boolean(await caches.has(`openkeep-shell-${id}`)), shellB.id)).toBe(false)

  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'R5 offline shell' })).toBeVisible()
  expect(await page.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell ?? null)).toBeNull()
  expect(await cacheSnapshot(page, cacheA)).toEqual(before)
  await context.setOffline(false)
})

test('restages the waiting build after real sign-in and reopens offline after natural activation', async ({ page, context, request }) => {
  await setup(page)
  await addNote(page, 'Natural update recovery', 'Survives the last controlled tab closing')
  const shell = await requestUpdate(page, request)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  await page.getByLabel('Username').fill('r5-browser')
  await page.getByLabel('Password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(() => page.evaluate(async (id) => Boolean(await (await caches.open(`openkeep-shell-${id}`)).match('/__openkeep-shell-complete__')), shell.id)).toBe(true)
  await assertWaitingShellIsComplete(page, shell)
  const waiting = (await Promise.all(context.serviceWorkers().map(async (worker) => ({ worker, id: await worker.evaluate('shell.id') })))).find((value) => value.id === shell.id)!.worker
  await page.close()
  await expect.poll(() => waiting.evaluate('!self.registration.waiting && self.registration.active?.state === "activated"')).toBe(true)
  await context.setOffline(true)
  const reopened = await context.newPage()
  await reopened.goto('/')
  await expect(reopened.locator('.note-card').filter({ hasText: 'Natural update recovery' })).toBeVisible()
  expect(await reopened.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
})

test('keeps sign-out cache cleanup after the waiting worker activates without a new sign-in', async ({ page, context, request }) => {
  await setup(page)
  const shell = await requestUpdate(page, request)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  const waiting = (await Promise.all(context.serviceWorkers().map(async (worker) => ({ worker, id: await worker.evaluate('shell.id') })))).find((value) => value.id === shell.id)!.worker
  await page.close()
  await expect.poll(() => waiting.evaluate('!self.registration.waiting && self.registration.active?.state === "activated"')).toBe(true)
  expect(await waiting.evaluate('caches.keys()')).toEqual([])
})

test('naturally restages an authenticated replacement when an older page only warms the active worker', async ({ page, context, request }) => {
  await setup(page)
  await addNote(page, 'Older page update', 'Replacement owns its offline shell')
  const shell = await requestUpdate(page, request)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.evaluate(() => {
    const post = ServiceWorker.prototype.postMessage
    ServiceWorker.prototype.postMessage = function (data, ...rest) {
      if (data?.type === 'warm-openkeep-shell') {
        void navigator.serviceWorker.ready.then((registration) => { if (registration.active) post.call(registration.active, data) })
      } else post.call(this, data, ...(rest as [StructuredSerializeOptions]))
    }
  })
  await page.getByLabel('Username').fill('r5-browser')
  await page.getByLabel('Password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect(await page.evaluate((id) => caches.has(`openkeep-shell-${id}`), shell.id)).toBe(false)
  const waiting = (await Promise.all(context.serviceWorkers().map(async (worker) => ({ worker, id: await worker.evaluate('shell.id') })))).find((value) => value.id === shell.id)!.worker
  await page.close()
  await expect.poll(() => waiting.evaluate('!self.registration.waiting && self.registration.active?.state === "activated"')).toBe(true)
  await context.setOffline(true)
  const reopened = await context.newPage()
  await reopened.goto('/')
  await expect(reopened.locator('.note-card').filter({ hasText: 'Older page update' })).toBeVisible()
  expect(await reopened.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
})

test('opens a complete replacement offline while a dirty tab keeps the old worker active', async ({ page, context, request }) => {
  await setup(page)
  await addNote(page, 'Offline second tab', 'Committed note before the update')
  const shell = await requestUpdate(page, request)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  await page.getByLabel('Username').fill('r5-browser')
  await page.getByLabel('Password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(() => page.evaluate(async (id) => Boolean(await (await caches.open(`openkeep-shell-${id}`)).match('/__openkeep-shell-complete__')), shell.id)).toBe(true)
  await assertWaitingShellIsComplete(page, shell)
  await page.locator('.note-card').filter({ hasText: 'Offline second tab' }).locator('.note-open').click()
  await context.setOffline(true)
  await page.locator('.ProseMirror').fill('Exact unsaved text in the original tab')
  await expect(page.locator('.sync-status')).toContainText('pending')
  await page.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(page.locator('.update-banner')).toContainText('Sync pending changes')
  await context.setOffline(true)
  const opened = await context.newPage()
  await opened.goto('/')
  await expect(opened.locator('.note-card').filter({ hasText: 'Offline second tab' })).toContainText('Exact unsaved text in the original tab')
  expect(await opened.evaluate(() => (window as Window & { __r5Shell?: string }).__r5Shell)).toBe('B')
  await expect(page.locator('.ProseMirror')).toHaveText('Exact unsaved text in the original tab')
  await expect(opened.locator('.update-banner')).toBeVisible()
  await opened.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(opened.locator('.update-banner')).toContainText('Sync pending changes')
  expect(await page.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)
  await context.setOffline(false)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await opened.getByRole('button', { name: 'Update Pinlea' }).click()
  await page.waitForFunction(() => (window as Window & { __r5Shell?: string }).__r5Shell === 'B')
  await expect(page.locator('.note-card').filter({ hasText: 'Offline second tab' })).toContainText('Exact unsaved text in the original tab')
  const saved = (await (await page.request.get('/api/v1/notes')).json()).notes
  expect(saved).toHaveLength(1)
  expect(saved[0].plainText).toBe('Exact unsaved text in the original tab')
})

test('refuses stale activation after sign-out and recovers a missing shell after signing back in', async ({ page, context, request }) => {
  await setup(page)
  await addNote(page, 'Explicit activation recovery', 'Committed before signing out')
  const second = await context.newPage(); await signInExisting(second)
  const shell = await requestUpdate(second, request)
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  await second.evaluate(() => {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (['prepare-openkeep-update', 'confirm-openkeep-update'].includes(event.data?.type)) {
        event.stopImmediatePropagation()
        event.ports[0]?.postMessage({ ready: false })
      }
    }, { capture: true })
  })
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(second.locator('.update-banner')).toContainText('Sync pending changes')
  expect(await page.evaluate(() => caches.keys())).toEqual([])
  expect(await second.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)
  await page.getByLabel('Username').fill('r5-browser')
  await page.getByLabel('Password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(() => page.evaluate(async (id) => Boolean(await (await caches.open(`openkeep-shell-${id}`)).match('/__openkeep-shell-complete__')), shell.id)).toBe(true)
  await second.reload()
  await expect(second.locator('.sync-status')).toHaveText('Synced')
  await page.evaluate(async () => { for (const key of await caches.keys()) await caches.delete(key) })
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await page.waitForFunction(() => (window as Window & { __r5Shell?: string }).__r5Shell === 'B')
  await second.waitForFunction(() => (window as Window & { __r5Shell?: string }).__r5Shell === 'B')
  await assertWaitingShellIsComplete(second, shell)
  await expect(second.locator('.note-card').filter({ hasText: 'Explicit activation recovery' })).toContainText('Committed before signing out')
})

test('keeps an uncertain image retry in a clean editor until retry and save release the update', async ({ page, context, request }) => {
  await setup(page)
  await addNote(page, 'Image handoff', 'Committed clean editor')
  const second = await context.newPage(); await signInExisting(second)
  await page.locator('.note-card').filter({ hasText: 'Image handoff' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  const completions: string[] = []
  await page.route('**/api/v1/uploads/*/complete', async (route) => {
    completions.push(route.request().headers()['idempotency-key']!)
    if (completions.length === 1) { await route.fetch(); await route.abort('failed') }
    else await route.continue()
  })
  const bytes = await readFile('public/icons/icon-192.png')
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'handoff.png', mimeType: 'image/png', buffer: bytes })
  await expect(page.getByRole('button', { name: 'Retry image upload' })).toBeVisible()
  await requestUpdate(second, request)
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(second.locator('.update-banner')).toContainText('Sync pending changes')
  await expect(page.getByRole('button', { name: 'Retry image upload' })).toBeVisible()
  await page.getByRole('button', { name: 'Retry image upload' }).click()
  await expect(page.locator('.media-edit-row img')).toBeVisible()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect(completions).toHaveLength(2); expect(completions[1]).toBe(completions[0])
  const note = (await (await page.request.get('/api/v1/notes')).json()).notes.find((value: { title: string }) => value.title === 'Image handoff')
  expect(note.attachmentIds).toHaveLength(1)
  expect(await (await page.request.get(`/api/v1/attachments/${note.attachmentIds[0]}`)).body()).toEqual(bytes)
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await second.waitForFunction(() => (window as Window & { __r5Shell?: string }).__r5Shell === 'B')
})

for (const action of ['Copy token', 'Dismiss token']) test(`keeps a one-time token in memory until ${action} releases a cross-tab update`, async ({ page, context, request }) => {
  await setup(page)
  const second = await context.newPage(); await signInExisting(second)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Account password').fill('r5-browser-synthetic-password')
  await page.getByRole('button', { name: 'Create token', exact: true }).click()
  await expect(page.getByLabel('One-time token')).toBeVisible()
  await requestUpdate(second, request)
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(second.locator('.update-banner')).toContainText('Sync pending changes')
  await expect(page.getByLabel('One-time token')).toBeVisible()
  expect(await page.evaluate(async () => {
    const secret = (document.querySelector('[aria-label="One-time token"]') as HTMLTextAreaElement).value
    if ([localStorage, sessionStorage].some((store) => Object.values(store).some((value) => value.includes(secret)))) return false
    for (const entry of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve) => { const req = indexedDB.open(entry.name!); req.onsuccess = () => resolve(req.result) })
      try { for (const name of db.objectStoreNames) {
        const values = await new Promise<unknown[]>((resolve) => { const req = db.transaction(name).objectStore(name).getAll(); req.onsuccess = () => resolve(req.result) })
        if (JSON.stringify(values).includes(secret)) return false
      } } finally { db.close() }
    }
    return true
  })).toBe(true)
  if (action === 'Copy token') {
    await page.evaluate(() => {
      const state = { called: false, release: undefined as (() => void) | undefined }
      Object.assign(window, { r5Copy: state })
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => {
        if (value !== (document.querySelector('[aria-label="One-time token"]') as HTMLTextAreaElement).value) throw new Error('Wrong copy value')
        state.called = true
        await new Promise<void>((resolve) => { state.release = resolve })
      } } })
    })
  }
  await page.getByRole('button', { name: action, exact: true }).click()
  if (action === 'Copy token') {
    await expect.poll(() => page.evaluate(() => (window as Window & { r5Copy?: { called: boolean } }).r5Copy?.called)).toBe(true)
    await second.getByRole('button', { name: 'Update Pinlea' }).click()
    await expect(second.locator('.update-banner')).toContainText('Sync pending changes')
    await expect(page.getByLabel('One-time token')).toBeVisible()
    await page.evaluate(() => (window as Window & { r5Copy?: { release?: () => void } }).r5Copy?.release?.())
  }
  await expect(page.getByLabel('One-time token')).toHaveCount(0)
  await second.getByRole('button', { name: 'Update Pinlea' }).click()
  await second.waitForFunction(() => (window as Window & { __r5Shell?: string }).__r5Shell === 'B')
})
