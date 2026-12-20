import { expect, test, type Dialog, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
async function setup(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

test.beforeEach(async ({ request }) => {
  const origin = test.info().project.use.baseURL as string
  expect((await request.post('http://127.0.0.1:3000/test/reset-shell', { headers: { origin } })).status()).toBe(200)
  const reset = await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })
  expect(reset.status(), await reset.text()).toBe(200)
})

test('provides manifest, install/copy fallbacks, and an explicit share capture', async ({ page }) => {
  const manifest = await page.request.get('/site.webmanifest')
  expect(manifest.ok()).toBe(true)
  const body = await manifest.json()
  expect(body.display).toBe('standalone')
  expect(body.share_target.action).toBe('/share')
  for (const icon of body.icons) expect((await page.request.get(icon.src)).ok()).toBe(true)
  await setup(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.evaluate(() => {
    const event = Object.assign(new Event('beforeinstallprompt'), { prompt: async () => {}, userChoice: Promise.resolve({ outcome: 'accepted' }) })
    window.dispatchEvent(event)
  })
  await page.getByRole('button', { name: 'Install Pinlea' }).click()
  await expect(page.getByRole('status')).toContainText('Pinlea was installed')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('Denied') } } }))
  await page.getByRole('button', { name: 'Copy app address' }).click()
  await expect(page.getByRole('status')).toContainText('Copy the app address')
  await page.evaluate(() => {
    const form = document.createElement('form')
    form.method = 'POST'
    form.action = '/share'
    form.enctype = 'multipart/form-data'
    for (const [name, value] of Object.entries({ title: 'Shared synthetic', text: 'Shared text', url: 'https://example.com' })) {
      const input = document.createElement('input')
      input.type = 'hidden'
      input.name = name
      input.value = value
      form.append(input)
    }
    document.body.append(form)
    form.submit()
  })
  await expect(page.getByLabel('New note title')).toHaveValue('Shared synthetic')
  await expect(page.getByLabel('New note text')).toContainText('https://example.com')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Shared synthetic' })).toBeVisible()
  expect(page.url()).not.toContain('Shared%20text')
})

test('controls a real service-worker update around pending edits and clears shell caches on sign-out', async ({ page, context }) => {
  await setup(page)
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  const updateShell = await context.request.post('/test/update-shell', { headers: { origin: 'http://127.0.0.1:3000' } })
  expect(updateShell.status()).toBe(200)
  const { id: nextShellId } = await updateShell.json() as { id: string }
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    await registration.update()
  })
  await expect(page.locator('.update-banner')).toBeVisible()
  await context.setOffline(true)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Pending update note')
  await page.getByLabel('New note text').fill('Preserved during update')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('pending')
  await page.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(page.locator('.update-banner')).toContainText('Sync pending changes')
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Pending update note' }).locator('.note-open').click()
  await context.setOffline(true)
  await page.getByLabel('Note title', { exact: true }).fill('Automatic update edit')
  await page.getByRole('button', { name: 'Update Pinlea' }).click()
  await expect(page.locator('.update-banner')).toContainText('Sync pending changes')
  const acceptDialogs = (dialog: Dialog) => void dialog.accept()
  page.on('dialog', acceptDialogs)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.getByRole('button', { name: 'Update Pinlea' }).click()
  await page.waitForFunction(async (id) => (await caches.keys()).includes(`openkeep-shell-${id}`), nextShellId)
  await expect(page.locator('.note-card').filter({ hasText: 'Automatic update edit' })).toBeVisible()
  await openPopover(page, 'Account menu')
  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  page.off('dialog', acceptDialogs)
  expect(await page.evaluate(async () => (await caches.keys()).filter((key) => key.startsWith('openkeep-shell-')))).toEqual([])
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(() => page.evaluate(async (id) => Boolean(await (await caches.open(`openkeep-shell-${id}`)).match('/__openkeep-shell-complete__')), nextShellId)).toBe(true)
  await context.setOffline(true)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Automatic update edit' })).toBeVisible()
  await context.setOffline(false)
})

test('keeps the settings and reminders views accessible in both themes', async ({ page }) => {
  await setup(page)
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') await page.getByRole('button', { name: 'Notes', exact: true }).click()
    await openPopover(page, 'View options')
    await page.getByRole('button', { name: `${theme === 'light' ? 'Light' : 'Dark'} theme` }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
    await page.getByRole('button', { name: 'Reminders', exact: true }).click()
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([])
  }
})
