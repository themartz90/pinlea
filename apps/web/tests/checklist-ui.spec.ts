import { fillCaptureChecklist } from './ux1-helpers'
import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'

for (const theme of ['light', 'dark'] as const) {
  test(`checklist actions stay compact and accessible in ${theme} mode`, async ({ browser }) => {
    const phone = theme === 'dark'
    const context = await browser.newContext({ baseURL: 'http://127.0.0.1:5173', viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, isMobile: phone, hasTouch: phone })
    const page = await context.newPage()
    await signIn(page)
    await openPopover(page, 'View options')
    await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click()
    await page.locator('summary[aria-label="View options"]').click()
    await page.getByRole('button', { name: 'New checklist', exact: true }).click()
    await ensureQuickCaptureExpanded(page)
    await page.getByLabel('New note title').fill('Saturday market')
    await fillCaptureChecklist(page, 'Sourdough\nOyster mushrooms\nFlat-leaf parsley\nCoffee beans\nLemons')
    await page.getByRole('button', { name: 'Close capture' }).click()
    await expect(page.getByRole('button', { name: 'Take a note…', exact: true })).toBeVisible()
    const card = page.locator('.note-card').filter({ hasText: 'Saturday market' })
    const opener = card.locator('.note-open')
    if (phone) {
      await opener.tap()
      await expect(card).toHaveClass(/touch-actions-open/)
      await opener.tap()
    } else await opener.click()
    const editor = page.getByRole('dialog', { name: 'Edit checklist' })
    await expect(editor).toBeVisible()
    await expect(editor.locator('.checklist-item-actions')).toHaveCount(0)
    await openPopover(page, 'Color and background')
    await editor.getByRole('button', { name: 'Color Amber', exact: true }).click()
    await page.keyboard.press('Escape')
    await page.getByLabel('Item 1', { exact: true }).click()
    await expect(page.getByLabel('Item 1', { exact: true })).toHaveCSS('outline-style', 'none')
    for (const [name, file] of [['Move item 1', 'grip'], ['Remove item 1', 'remove'], ['Add item', 'add']] as const) {
      const control = editor.getByRole('button', { name, exact: true })
      await control.hover()
      await expect(control).toHaveCSS('background-color', theme === 'dark' ? 'rgba(0, 0, 0, 0.12)' : 'rgba(0, 0, 0, 0.07)')
      if (file !== 'add') { await expect(control).toHaveCSS('border-radius', '50%'); const bounds = await control.boundingBox(); expect(bounds!.width).toBe(bounds!.height) }
      await page.screenshot({ path: `../../data/ux3-polish-${theme}-${file}.png` })
    }
    await openPopover(page, 'More note actions')
    await expect(editor.getByRole('button', { name: /^Move (up|down)$/ })).toHaveCount(0)
    await page.screenshot({ path: `../../data/ux3-polish-${theme}-menu.png` })
    await page.keyboard.press('Escape')
    const handle = editor.getByRole('button', { name: 'Move item 1', exact: true })
    const from = await handle.boundingBox()
    const last = await editor.locator('.checklist-edit-row').last().boundingBox()
    const x = from!.x + from!.width / 2, y = from!.y + from!.height / 2
    const endY = last!.y + last!.height - 6
    const cdp = phone ? await context.newCDPSession(page) : null
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: endY }] })
    } else {
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, endY, { steps: 8 })
    }
    await expect(page.locator('.checklist-drag-preview')).toBeVisible()
    await expect.poll(() => itemValues(page)).toEqual(['Oyster mushrooms', 'Flat-leaf parsley', 'Coffee beans', 'Lemons', 'Sourdough'])
    if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    else await page.mouse.up()
    await expect(page.locator('.checklist-drag-preview')).toHaveCount(0)
    await editor.getByRole('button', { name: 'Move item 5', exact: true }).press('ArrowUp')
    await expect.poll(() => itemValues(page)).toEqual(['Oyster mushrooms', 'Flat-leaf parsley', 'Coffee beans', 'Sourdough', 'Lemons'])
    await editor.getByRole('button', { name: 'Remove item 1', exact: true }).click()
    await expect(page.getByLabel('Item 1', { exact: true })).toHaveValue('Flat-leaf parsley')
    await expect(page.getByLabel('Item 1', { exact: true })).toBeFocused()
    if (!phone) {
      const originalOrder = await itemValues(page)
      const grip = await editor.getByRole('button', { name: 'Move item 1', exact: true }).boundingBox()
      const destination = await editor.locator('.checklist-edit-row').last().boundingBox()
      await page.mouse.move(grip!.x + 10, grip!.y + 10); await page.mouse.down()
      await page.mouse.move(grip!.x + 10, destination!.y + destination!.height - 4, { steps: 5 })
      await expect(page.locator('.checklist-drag-preview')).toBeVisible()
      await page.mouse.move(2, destination!.y + 10); await page.mouse.up()
      await expect.poll(() => itemValues(page)).toEqual(originalOrder)
      await page.mouse.move(grip!.x + 10, grip!.y + 10); await page.mouse.down()
      await page.mouse.move(grip!.x + 10, destination!.y + destination!.height - 4, { steps: 5 })
      await page.keyboard.press('Escape'); await page.mouse.up()
      await expect(editor).toBeVisible()
      await expect.poll(() => itemValues(page)).toEqual(originalOrder)
    }
    const pin = editor.getByRole('button', { name: 'Pin', exact: true })
    const pinBounds = await pin.boundingBox(), toolbar = await editor.locator('.editor-actions').boundingBox()
    expect(pinBounds!.x + pinBounds!.width).toBeGreaterThan(toolbar!.x + toolbar!.width - 12)
    await pin.click()
    await expect(editor.getByRole('button', { name: 'Unpin', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.screenshot({ path: `../../data/checklist-drag-${theme}.png` })
    await page.emulateMedia({ forcedColors: 'active' })
    await page.getByLabel('Item 1', { exact: true }).focus()
    await expect(page.getByLabel('Item 1', { exact: true })).toHaveCSS('outline-style', 'solid')
    await page.getByRole('button', { name: 'Close editor', exact: true }).click()
    await page.keyboard.press('Tab')
    await page.getByLabel('Sort notes').focus()
    await expect(page.getByLabel('Sort notes')).toHaveCSS('outline-style', 'solid')
    await page.emulateMedia({ forcedColors: 'none' })
    await expect(page.getByLabel('Sort notes')).toHaveCSS('outline-style', 'none')
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await page.reload()
    await expect(page.locator('.note-card')).not.toContainText('Oyster mushrooms')
    await context.close()
  })
}

async function signIn(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back|Notes/ })).toBeVisible()
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('Martin')
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill('correct-horse-battery-staple')
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else if (await page.getByRole('heading', { name: 'Welcome back' }).isVisible()) {
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill('correct-horse-battery-staple')
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

async function itemValues(page: Page) {
  return page.locator('.checklist-editor .checklist-edit-row textarea').evaluateAll((inputs) =>
    inputs.map((input) => (input as HTMLTextAreaElement).value))
}

test('moves, nests, inserts, and reorders checklist items with persisted settings', async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'New checklist', exact: true }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Advanced checklist')
  await fillCaptureChecklist(page, 'Alpha\nBeta')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await openPopover(page, 'View options')
  await expect(page.getByRole('heading', { name: 'Checklist settings' })).toBeVisible()
  await page.getByLabel('New items').selectOption('after-current')
  await page.locator('.note-card').filter({ hasText: 'Advanced checklist' }).locator('.note-open').click()

  const editor = page.getByRole('dialog', { name: 'Edit checklist' })
  await editor.getByRole('checkbox', { name: 'Check Alpha', exact: true }).check()
  expect(await itemValues(page)).toEqual(['Beta', 'Alpha'])
  await page.getByRole('button', { name: 'Move item 2', exact: true }).press('ArrowRight')
  await page.getByLabel('Item 1', { exact: true }).focus()
  await page.getByRole('button', { name: 'Add item', exact: true }).click()
  await page.getByLabel('Item 2', { exact: true }).fill('Gamma')
  await page.getByRole('button', { name: 'Move item 2', exact: true }).press('ArrowUp')
  expect(await itemValues(page)).toEqual(['Gamma', 'Beta', 'Alpha'])
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await page.locator('.note-card').filter({ hasText: 'Advanced checklist' }).locator('.note-open').click()
  expect(await itemValues(page)).toEqual(['Gamma', 'Beta', 'Alpha'])
  await expect(editor.getByRole('checkbox', { name: 'Check Alpha', exact: true })).toBeChecked()
  await expect(editor.locator('.checklist-editor').getByRole('checkbox')).toHaveCount(3)
})


test('moves a checked parent together with its child without invalidating the checklist', async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'New checklist', exact: true }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Parent movement')
  await fillCaptureChecklist(page, 'Parent\nChild\nOther')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Parent movement' }).locator('.note-open').click()
  await page.getByRole('button', { name: 'Move item 2', exact: true }).press('ArrowRight')
  await page.getByRole('dialog', { name: 'Edit checklist' }).getByRole('checkbox', { name: 'Check Parent', exact: true }).check()
  expect(await itemValues(page)).toEqual(['Other', 'Child', 'Parent'])
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await page.locator('.note-card').filter({ hasText: 'Parent movement' }).locator('.note-open').click()
  expect(await itemValues(page)).toEqual(['Other', 'Child', 'Parent'])
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})
