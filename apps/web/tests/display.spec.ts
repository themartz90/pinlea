import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
import AxeBuilder from '@axe-core/playwright'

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

async function openCard(page: Page, title: string) {
  const opener = page.locator('.note-card').filter({ hasText: title }).locator('.note-open')
  if (test.info().project.name === 'mobile') {
    await opener.tap()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await opener.tap()
  } else {
    await opener.click()
  }
}

async function createNote(page: Page, title: string, text: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill(text)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.getByRole('button', { name: 'Close capture' })).toHaveCount(0)
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
}

test('switches masonry, equal-height grid, and list layouts with persistent device preferences', async ({ page }) => {
  await signIn(page)
  const project = test.info().project.name
  await createNote(page, `Short display ${project}`, 'Short')
  await createNote(page, `Long display ${project}`, 'A longer preview\n'.repeat(40))

  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Aligned grid view' }).click()
  const grid = page.locator('.notes-grid.grid')
  await expect(grid).toBeVisible()
  const cards = page.locator('.note-card')
  const heights = await cards.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height))
  expect(new Set(heights).size).toBe(1)
  expect(heights[0]).toBeGreaterThan(0)
  expect(await cards.first().locator('.note-open').evaluate((element) => getComputedStyle(element).overflowY)).toBe('hidden')

  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'List view', exact: true }).click()
  const positions = await page.locator('.note-card').evaluateAll((elements) => elements.map((element) => ({
    x: element.getBoundingClientRect().x,
    width: element.getBoundingClientRect().width
  })))
  expect(new Set(positions.map((position) => position.x)).size).toBe(1)
  expect(new Set(positions.map((position) => position.width)).size).toBe(1)

  await page.reload()
  await openPopover(page, 'View options')
  await expect(page.getByRole('button', { name: 'List view', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Masonry view' }).click()
  await expect(page.locator('.notes-grid.masonry')).toHaveCSS('display', 'grid')
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Compact', exact: true }).click()
  await page.reload()
  await openPopover(page, 'View options')
  await expect(page.getByRole('button', { name: 'Compact', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Aligned grid view' }).click()
  const compactHeight = await page.locator('.note-card').first().evaluate((element) => element.getBoundingClientRect().height)
  expect(compactHeight).toBeLessThan(heights[0]!)
})

test('applies named colors, original backgrounds, and persistent light/dark/system themes', async ({ page }) => {
  const title = `Appearance ${test.info().project.name}`
  await signIn(page)
  await createNote(page, title, 'Readable in both themes')
  await openCard(page, title)
  await openPopover(page, 'Color and background')
  await page.getByRole('button', { name: 'Color Ocean', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Color Ocean', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Subtle dots', exact: true }).click()
  if (test.info().project.name === 'mobile') {
    const panel = await page.locator('.appearance-controls').boundingBox()
    const close = await page.getByRole('button', { name: 'Close editor', exact: true }).boundingBox()
    expect(panel!.y).toBeGreaterThan(close!.y + close!.height)
    await page.screenshot({ path: '../../data/ux1-validation/mobile-appearance.png' })
  }
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toHaveAttribute('data-color', 'ocean')
  await expect(page.locator('.note-card').filter({ hasText: title })).toHaveAttribute('data-background', 'dots')

  const themeSaved = page.waitForResponse((response) => response.url().endsWith('/api/v1/me/preferences') && response.request().method() === 'PATCH' && response.ok())
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Dark theme', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await themeSaved
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.emulateMedia({ colorScheme: 'dark' })
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'System theme', exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('supports keyboard, reduced motion, narrow zoom, and accessibility scans in both themes', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Accessibility fixture', 'Visible for reduced motion')
  await page.keyboard.press('Tab')
  await expect(page.locator(':focus-visible')).toBeVisible()
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Aligned grid view' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Aligned grid view' })).toHaveAttribute('aria-pressed', 'true')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(page.locator('.note-card').first()).toHaveCSS('transition-duration', '0s')

  const light = await new AxeBuilder({ page }).analyze()
  expect(light.violations).toEqual([])
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: 'Dark theme', exact: true }).click()
  const dark = await new AxeBuilder({ page }).analyze()
  expect(dark.violations).toEqual([])

  await page.setViewportSize({ width: 640, height: 900 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})


test('contains and restores focus in the note dialog and keeps the open dialog accessible', async ({ page }) => {
  const title = `Keyboard dialog ${test.info().project.name}`
  await signIn(page)
  await createNote(page, title, 'Focus stays in the editor')
  const card = page.locator('.note-card').filter({ hasText: title })
  const id = await card.getAttribute('data-note-id')
  await openCard(page, title)
  const dialog = page.getByRole('dialog', { name: 'Edit note' })
  await expect(dialog).toBeVisible()
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true)
  for (let index = 0; index < 28; index += 1) await page.keyboard.press('Tab')
  expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')))).toBe(true)
  const results = await new AxeBuilder({ page }).analyze()
  expect(results.violations).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate(() => document.activeElement?.closest('.note-card')?.getAttribute('data-note-id'))).toBe(id)
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})

test('note controls follow keyboard focus and text history', async ({ page }) => {
  await signIn(page)
  await ensureQuickCaptureExpanded(page)
  const undo = page.getByRole('button', { name: 'Undo', exact: true })
  const redo = page.getByRole('button', { name: 'Redo', exact: true })
  const body = page.locator('.ProseMirror')
  await expect(undo).toBeDisabled()
  await expect(redo).toBeDisabled()
  await body.fill('Keep this sentence')
  await undo.click()
  await expect(body).toHaveText('')
  await expect(undo).toBeDisabled()
  await redo.click()
  await expect(body).toHaveText('Keep this sentence')
  await expect(redo).toBeDisabled()
  await page.getByLabel('Close capture').click()
  const card = page.locator('.note-card')
  const opener = card.locator('.note-open')
  for (const key of ['Enter', 'Space']) {
    await opener.focus()
    await page.keyboard.press(key)
    await expect(page.getByRole('dialog', { name: 'Edit note' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  if (test.info().project.name === 'mobile') await opener.tap()
  else await card.hover()
  const palette = card.locator('.card-color-menu')
  await palette.locator('summary').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await expect(palette.locator('.color-swatch').first()).toBeFocused()
  await palette.locator('.background-swatch').last().focus()
  await page.keyboard.press('Tab')
  await expect(card.locator('.card-reminder-menu summary')).toBeFocused()
  await expect(palette).not.toHaveAttribute('open', '')
})
