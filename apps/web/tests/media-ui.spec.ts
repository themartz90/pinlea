import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
import sharp from 'sharp'

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: test.info().project.use.baseURL as string } })).status()).toBe(200)
})

test('retries an image upload without changing text and renders it after reopening', async ({ page }) => {
  await page.addInitScript(() => window.addEventListener('error', event => {
    if (event.message.includes('ResizeObserver')) document.documentElement.dataset.resizeError = event.message
  }))
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Image note')
  await page.getByLabel('New note text').fill('Text stays intact')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Image note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')

  let intercepted = false
  await page.route('**/api/v1/uploads/*/content', async (route) => {
    if (intercepted) return route.continue()
    intercepted = true
    await route.abort('failed')
  })
  const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 40, g: 120, b: 80, alpha: 1 } } }).png().toBuffer()
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: image })
  await expect(page.getByRole('alert')).toContainText('The note text is unchanged')
  await page.unroute('**/api/v1/uploads/*/content')
  await page.getByRole('button', { name: 'Retry image upload' }).click()
  await expect(page.locator('.media-edit-row img')).toBeVisible()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-media img')).toBeVisible()
  await page.locator('.note-card').filter({ hasText: 'Image note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await expect(page.locator('.media-edit-row img')).toBeVisible()
  await page.getByRole('button', { name: 'Remove image' }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-media')).toHaveCount(0)
  await expect(page.locator('html')).not.toHaveAttribute('data-resize-error', /.+/)
})

test('retries finalization after a committed response is lost', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Finalization retry')
  await page.getByLabel('New note text').fill('Text survives')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Finalization retry' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  let intercepted = false
  await page.route('**/api/v1/uploads/*/complete', async (route) => {
    if (intercepted) return route.continue()
    intercepted = true
    await route.fetch()
    await route.abort('failed')
  })
  const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 40, g: 120, b: 80, alpha: 1 } } }).png().toBuffer()
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'retry.png', mimeType: 'image/png', buffer: image })
  await expect(page.getByRole('alert')).toContainText('The note text is unchanged')
  await page.unroute('**/api/v1/uploads/*/complete')
  await page.getByRole('button', { name: 'Retry image upload' }).click()
  await expect(page.locator('.media-edit-row img')).toBeVisible()
  await page.getByRole('button', { name: 'Close editor' }).click()
  const id = await page.locator('.note-card').filter({ hasText: 'Finalization retry' }).getAttribute('data-note-id')
  await expect.poll(async () => {
    const response = await page.request.get(`/api/v1/notes/${id}`)
    if (response.status() === 404) return 0
    expect(response.ok()).toBe(true)
    const note = await response.json()
    return note.attachmentIds.length
  }).toBe(1)
})
