import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: test.info().project.use.baseURL as string } })).status()).toBe(200)
})

test('draws, undoes, saves, reopens, and moves editable strokes', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Drawing note')
  await page.getByLabel('New note text').fill('Editable drawing')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Drawing note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Add drawing', exact: true }).click()
  const canvas = page.getByLabel('Drawing canvas')
  await canvas.scrollIntoViewIfNeeded()
  const bounds = await canvas.boundingBox()
  if (!bounds) throw new Error('Canvas has no bounds')
  const x = bounds.x + bounds.width * 0.2
  const y = bounds.y + bounds.height * 0.3
  await canvas.dispatchEvent('pointerdown', { pointerId: 1, clientX: x, clientY: y, bubbles: true, pressure: 0.5 })
  await canvas.dispatchEvent('pointermove', { pointerId: 1, clientX: x + 40, clientY: y + 30, bubbles: true, pressure: 0.5 })
  await canvas.dispatchEvent('pointerup', { pointerId: 1, clientX: x + 40, clientY: y + 30, bubbles: true })
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Redo', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const id = await page.locator('.note-card').filter({ hasText: 'Drawing note' }).getAttribute('data-note-id')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => {
    const latest = await (await page.request.get(`/api/v1/notes/${id}`)).json()
    return latest.drawing !== null
  }).toBe(true)
  const first = await (await page.request.get(`/api/v1/notes/${id}`)).json()
  expect(first.drawing.strokes).toHaveLength(1)
  expect(first.attachmentIds.length).toBeGreaterThan(0)

  await page.locator('.note-card').filter({ hasText: 'Drawing note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Edit drawing', exact: true }).click()
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Select', exact: true }).click()
  await canvas.scrollIntoViewIfNeeded()
  const updatedBounds = (await canvas.boundingBox())!
  const points = first.drawing.strokes[0].points
  await canvas.click({ position: {
    x: (points[0].x + points[1].x) / 2 * updatedBounds.width / first.drawing.width,
    y: (points[0].y + points[1].y) / 2 * updatedBounds.height / first.drawing.height
  } })
  await expect(page.getByRole('button', { name: 'Delete selected' })).toBeEnabled()
  await canvas.focus()
  await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).drawing.strokes[0].points[0].x).toBe(points[0].x + 1)
})
