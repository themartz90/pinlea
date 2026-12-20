import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded } from './ux1-helpers'

const password = 'correct-horse-battery-staple'

test('reopens the production app and local notes after a cold offline reload', async ({ page, context }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Offline shell')
  await page.getByLabel('New note text').fill('Available without a network')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect.poll(async () => {
    const response = await page.request.get('/api/v1/search?q=Offline%20shell')
    const body = await response.json()
    if (!response.ok()) throw new Error(JSON.stringify(body))
    return body.notes.length
  }).toBe(1)
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  await page.reload()
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  const hasCachedAssets = await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    const keys = await caches.keys()
    const key = keys.find((name) => name.startsWith('openkeep-shell-'))
    if (!key) return false
    const requests = await (await caches.open(key)).keys()
    return requests.some((request) => request.url.includes('/assets/'))
  })
  expect(hasCachedAssets).toBe(true)

  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Offline shell' })).toBeVisible()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Created offline')
  await page.getByLabel('New note text').fill('Persisted locally')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Created offline' })).toBeVisible()
  await expect(page.locator('.sync-status')).toContainText('1 pending')

  const reopened = await context.newPage()
  await reopened.goto('/')
  await expect(reopened.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(reopened.locator('.note-card').filter({ hasText: 'Created offline' })).toBeVisible()
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')

  const remoteContext = await context.browser()!.newContext()
  const remote = await remoteContext.newPage()
  await remote.goto('/')
  await remote.getByLabel('Username').fill('martin')
  await remote.getByLabel('Password').fill(password)
  await remote.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(remote.locator('.note-card').filter({ hasText: 'Offline shell' })).toBeVisible()
  await remote.locator('.note-card').filter({ hasText: 'Offline shell' }).locator('.note-open').click()
  await remote.locator('.ProseMirror').click()
  await remote.keyboard.press('ControlOrMeta+End')
  await remote.keyboard.type(' Remote update after reconnect')
  await remote.getByRole('button', { name: 'Close editor' }).click()
  await expect(remote.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.note-card').filter({ hasText: 'Offline shell' })).toContainText('Remote update after reconnect')
  await remoteContext.close()
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:3000' } })).status()).toBe(200)
})
