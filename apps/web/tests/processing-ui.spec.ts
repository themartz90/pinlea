import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
import sharp from 'sharp'

test.beforeEach(async ({ request }) => {
  const origin = test.info().project.use.baseURL as string
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).status()).toBe(200)
})

test('queues, cancels, retries, completes, and syncs extracted text without changing the note', async ({ page, request }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('OCR note')
  await page.getByLabel('New note text').fill('Authored text remains')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'OCR note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 40, g: 120, b: 80, alpha: 1 } } }).png().toBuffer()
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'ocr.png', mimeType: 'image/png', buffer: image })
  await expect(page.locator('.media-edit-row img')).toBeVisible()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await page.locator('.note-card').filter({ hasText: 'OCR note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByLabel('Processing language').selectOption('ces')
  const row = page.locator('.processing-row')
  await row.getByRole('button', { name: 'Extract image text' }).click()
  await expect(row).toContainText('OCR: queued')
  await row.getByRole('button', { name: 'Cancel processing' }).click()
  await expect(row).toContainText('OCR: cancelled')
  let statusFailures = 0
  await page.route('**/api/v1/jobs?*', async route => {
    if (statusFailures === 0) {
      statusFailures += 1
      await route.abort('failed')
    } else await route.continue()
  })
  await row.getByRole('button', { name: 'Retry processing' }).click()
  await expect(row).toContainText('OCR: queued')
  const origin = test.info().project.use.baseURL as string
  await expect.poll(async () => {
    const response = await request.post('http://127.0.0.1:3000/test/complete-next-job', { headers: { origin } })
    return (await response.json()).ok
  }).toBe(true)
  await expect(row.getByText('View extracted text')).toBeVisible({ timeout: 10000 })
  expect(statusFailures).toBe(1)
  await row.getByText('View extracted text').click()
  await expect(row).toContainText('Synthetic synced derivation')
  await expect(page.locator('.rich-editor')).toContainText('Authored text remains')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await page.getByRole('searchbox', { name: 'Search notes' }).fill('derivation')
  await expect(page.locator('.note-card').filter({ hasText: 'OCR note' })).toBeVisible({ timeout: 10000 })
})
