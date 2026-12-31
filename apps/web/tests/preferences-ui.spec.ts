import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { navigateTo, openPopover } from './ux1-helpers'

const origin = 'http://127.0.0.1:5173'

test.beforeEach(async ({ page }) => {
  expect((await page.request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).ok()).toBe(true)
  expect((await page.request.post('/api/v1/auth/setup', {
    headers: { origin },
    data: { displayName: 'Checklist tester', username: 'martin', password: 'correct-horse-battery-staple' }
  })).ok()).toBe(true)
})

async function seedList(page: Page, length = 42) {
  const checklist = Array.from({ length }, (_, i) => ({ id: `row-${i}`, text: `Task ${i + 1}`, checked: i === length - 1, parentId: null }))
  const created = await page.request.post('/api/v1/notes', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data: { title: 'Packing list', type: 'checklist', checklist, color: 'amber' }
  })
  expect(created.status()).toBe(201)
}

async function openList(page: Page, touch = false) {
  await seedList(page)
  await page.goto('/')
  const card = page.locator('.note-card').filter({ hasText: 'Packing list' })
  const open = card.locator('.note-open')
  if (touch) {
    await open.tap()
    await open.tap()
  } else await open.click()
  const editor = page.getByRole('dialog', { name: 'Edit checklist' })
  await expect(editor).toBeVisible()
  return editor
}

test('a full checklist stays editable and Enter cannot add an unsavable item', async ({ page }) => {
  await seedList(page, 1000)
  await page.goto('/')
  await page.locator('.note-card .note-open').click()
  const editor = page.getByRole('dialog', { name: 'Edit checklist' })
  const rows = editor.locator('.checklist-edit-row')
  const field = rows.nth(515).getByRole('textbox')
  await field.fill('Keep this edit')
  await field.press('Enter')
  await expect(field).toBeFocused()
  await expect(rows).toHaveCount(1000)
  await expect(editor.getByRole('button', { name: 'Add item', exact: true })).toBeDisabled()
  await expect(editor.getByText('Remove an item before adding another.', { exact: false }).first()).toBeInViewport()
  await rows.nth(516).getByRole('button', { name: 'Remove item 517' }).click()
  await expect(rows).toHaveCount(999)
  await field.press('Enter')
  await expect(rows).toHaveCount(1000)
  await expect(rows.nth(998).getByRole('textbox')).toBeFocused()
  await page.keyboard.type('Final item')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await page.locator('.note-card .note-open').click()
  await expect(rows).toHaveCount(1000)
  await expect(field).toHaveValue('Keep this edit')
  await expect(rows.nth(998).getByRole('textbox')).toHaveValue('Final item')
  const completed = editor.locator('[data-item-id="row-999"] input[type=checkbox]')
  await expect(completed).toBeChecked()
  await completed.press('Space')
  await expect(completed).not.toBeChecked()
  await expect(completed).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
})

test('an oversized checklist item is marked in place without truncating the draft', async ({ page }) => {
  const editor = await openList(page)
  const item = editor.locator('.checklist-edit-row textarea').first()
  const pasted = 'a'.repeat(5001)
  await item.fill(pasted)
  await expect(item).toHaveValue(pasted)
  await expect(item).toHaveAttribute('aria-invalid', 'true')
  await expect(item).toHaveAccessibleDescription(/5,000 characters/)
  await expect(editor.getByRole('alert')).toContainText('Shorten the highlighted checklist item')
  await expect(editor.getByRole('alert')).toContainText('preserved on this device')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await page.reload()
  await page.getByRole('button', { name: 'Review preserved edit: Packing list' }).click()
  await expect(item).toHaveValue(pasted)
  await item.fill('Shortened')
  await expect(item).not.toHaveAttribute('aria-invalid', 'true')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card')).toContainText('Shortened')
})

test('preserving a draft does not restart masonry measurement for unchanged cards', async ({ page }) => {
  const editor = await openList(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.notes-grid.masonry .note-card')
  const observation = await card.evaluateHandle(element => {
    const observe = ResizeObserver.prototype.observe
    let restarts = 0
    ResizeObserver.prototype.observe = function (target, options) {
      if (target === element) restarts++
      return observe.call(this, target, options)
    }
    return () => { ResizeObserver.prototype.observe = observe; return restarts }
  })
  await editor.getByLabel('Note title', { exact: true }).fill('T'.repeat(1001))
  await expect(editor.getByRole('alert')).toContainText('Shorten the title')
  await expect(page.locator('.preserved-edits button')).toHaveCount(1)
  await expect(card).toHaveCount(1)
  expect(await observation.evaluate(stop => stop())).toBe(0)
  await observation.dispose()
  const span = () => card.evaluate(element => Number(element.parentElement?.style.getPropertyValue('--masonry-span')))
  const initial = await span()
  expect(initial).toBeGreaterThan(0)
  const corrected = 'A longer packing list for a week of hiking in the mountains with friends'
  await editor.getByLabel('Note title', { exact: true }).fill(corrected)
  await expect(page.locator('.preserved-edits')).toHaveCount(0)
  await expect(card.locator('.card-title')).toHaveText(corrected)
  await expect.poll(span).toBeGreaterThan(initial)
})

test('a pasted title over the limit stays intact and can be corrected in place', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 })
  const editor = await openList(page)
  const title = editor.getByLabel('Note title', { exact: true })
  const pasted = 'T'.repeat(1001)
  await title.fill(pasted)
  await expect(title).toHaveValue(pasted)
  await expect(title).toHaveAccessibleDescription(/1,000 characters/)
  await expect(editor.getByRole('alert')).toContainText('Shorten the title')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(editor).toHaveCount(0)
  await page.reload()
  const review = page.getByRole('button', { name: /^Review preserved edit:/ })
  await expect(review).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await review.click()
  await expect(title).toHaveValue(pasted)
  const corrected = '📌'.repeat(1000)
  await title.fill(corrected)
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await expect(editor.getByRole('alert')).toHaveCount(0)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await expect(page.locator('.note-card .card-title')).toHaveText(corrected)
})

test('checking successive items keeps the current part of a long checklist in view', async ({ page }) => {
  const editor = await openList(page)
  const check = (n: number) => editor.getByRole('checkbox', { name: `Check Task ${n}`, exact: true })
  await check(15).scrollIntoViewIfNeeded()
  const top = await editor.evaluate(element => element.scrollTop)
  await check(15).click()
  await expect(check(16)).toBeFocused()
  await page.keyboard.press('Space')
  await expect(check(17)).toBeFocused()
  await expect(check(17)).toBeInViewport()
  expect(await editor.evaluate(element => element.scrollTop)).toBeCloseTo(top, 0)
  await editor.getByRole('button', { name: '3 completed items' }).click()
  await check(17).click()
  await expect(editor.getByRole('button', { name: '4 completed items' })).toHaveAttribute('aria-expanded', 'false')
  await expect(check(18)).toBeFocused()
  await editor.getByRole('button', { name: 'Close editor' }).click()
  await page.locator('.note-open').click()
  await expect(check(15)).toBeChecked()
  await expect(check(17)).toBeChecked()
})

test.describe('phone', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } })

  test('a long title in history leaves the date and restore button visible', async ({ page }) => {
    const title = 'Specimen' + 'B'.repeat(280)
    const created = await page.request.post('/api/v1/notes', {
      headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title }
    })
    expect(created.status()).toBe(201)
    const note = await created.json()
    const updated = await page.request.patch(`/api/v1/notes/${note.id}`, {
      headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { title: 'Second version' }
    })
    expect(updated.ok()).toBe(true)
    await page.goto('/')
    const open = page.locator('.note-card .note-open')
    await open.tap()
    await open.tap()
    await page.getByLabel('History and reminders', { exact: true }).tap()
    await page.getByRole('button', { name: 'History', exact: true }).tap()
    const panel = page.locator('.editor-section[open] .popover-panel')
    await expect(panel).toContainText(title)
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expect(panel.locator('time')).toBeInViewport()
    const restore = panel.getByRole('button', { name: 'Restore revision 1' })
    await expect(restore).toBeInViewport()
    await restore.tap()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.note-card .card-title')).toHaveText(title)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })

  test('the image picker stays usable without widening the board', async ({ page }) => {
    await page.goto('/')
    const picker = page.getByLabel('New image note')
    await picker.focus()
    await expect(picker).toBeFocused()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    const choosing = page.waitForEvent('filechooser')
    await page.locator('.capture-image').tap()
    await (await choosing).setFiles([])
    expect(await page.evaluate(() => window.scrollX)).toBe(0)
  })

  test('aligned cards fit all six actions, complete rows and a correct remaining count', async ({ page }) => {
    await seedList(page)
    await page.goto('/')
    await openPopover(page, 'View options')
    await page.getByRole('button', { name: 'Aligned grid view' }).tap()
    await page.getByRole('button', { name: 'Compact', exact: true }).tap()
    await page.getByLabel('View options', { exact: true }).tap()
    const card = page.locator('.note-card')
    await page.setViewportSize({ width: 360, height: 750 })
    const checks = card.locator('.card-checklist').getByRole('checkbox')
    await expect(checks.first()).toBeVisible()
    const before = await checks.count()
    await card.locator('.note-open').tap()
    const actions = card.locator('.card-actions')
    await expect(actions).toHaveCSS('opacity', '1')
    await expect.poll(() => checks.count()).toBeLessThan(before)
    for (const width of [360, 331, 390, 568, 768, 320]) {
      await page.setViewportSize({ width, height: 750 })
      await expect.poll(() => card.evaluate(element => {
        const frame = element.getBoundingClientRect()
        const buttons = [...element.querySelectorAll('.card-actions > button, .card-actions > details > summary')]
        return buttons.filter(button => {
          const box = button.getBoundingClientRect()
          return box.width >= 32 && box.height >= 32 && box.left >= frame.left && box.right <= frame.right && box.bottom <= frame.bottom
        }).length
      }), { message: 'Actions in a ' + width + 'px viewport' }).toBe(6)
      const list = card.locator('.card-checklist')
      await expect.poll(() => list.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1)
      const shown = await list.getByRole('checkbox').count()
      expect(shown).toBeGreaterThan(0)
      await expect(list.getByRole('button')).toHaveText('+' + (42 - shown) + ' more items')
    }
    await actions.locator('.card-label-menu summary').tap()
    await expect(actions.locator('.card-label-menu .popover-panel')).toBeInViewport()
    await page.keyboard.press('Escape')
    await page.getByRole('heading', { name: 'Notes', exact: true }).tap()
    await expect(actions).toBeHidden()
    const last = await checks.last().getAttribute('aria-label')
    await checks.last().tap()
    await expect(card.getByRole('checkbox', { name: last!, exact: true })).toHaveCount(0)
    await card.locator('.checklist-more').tap()
    const editor = page.getByRole('dialog', { name: 'Edit checklist' })
    await expect(editor).toBeVisible()
    await expect(editor.getByRole('checkbox', { name: last!, exact: true })).toBeChecked()
  })

  test('tapping a checkbox keeps the following row under the finger', async ({ page }) => {
    const editor = await openList(page, true)
    const check = (n: number) => editor.getByRole('checkbox', { name: `Check Task ${n}`, exact: true })
    await check(15).scrollIntoViewIfNeeded()
    const top = (await check(15).boundingBox())!.y
    await check(15).tap()
    await expect(check(16)).toBeFocused()
    await expect(editor.getByText('Saved on device', { exact: true }).first()).toBeVisible()
    expect((await check(16).boundingBox())!.y).toBeCloseTo(top, 0)
    await check(16).tap()
    await expect(check(17)).toBeFocused()
    expect((await check(17).boundingBox())!.y).toBeCloseTo(top, 0)
  })
})

test('Tab leaves an item when it cannot be indented further', async ({ page }) => {
  const editor = await openList(page)
  const first = editor.getByLabel('Item 1', { exact: true })
  await first.press('Tab')
  await expect(editor.getByRole('button', { name: 'Remove item 1', exact: true })).toBeFocused()
  const second = editor.getByLabel('Item 2', { exact: true })
  await second.press('Tab')
  await expect(second).toBeFocused()
  await second.press('Shift+Tab')
  await expect(second).toBeFocused()
  await second.press('Shift+Tab')
  await expect(editor.getByRole('checkbox', { name: 'Check Task 2', exact: true })).toBeFocused()
})

test('checklist choices are visible in View options and Settings and stay in sync', async ({ page }) => {
  await page.goto('/')
  await openPopover(page, 'View options')
  const quick = page.locator('.view-options')
  await expect(quick.getByLabel('New items')).toBeVisible()
  await quick.getByLabel('New items').selectOption('top')
  await page.keyboard.press('Escape')
  await navigateTo(page, 'Settings')
  const settings = page.getByRole('main')
  await expect(settings.getByLabel('New items')).toHaveValue('top')
  await settings.getByLabel('New items').selectOption('after-current')
  const move = settings.getByLabel('Move checked items down')
  await move.uncheck()
  await expect(move).toBeEnabled()
  await page.reload()
  await expect(settings.getByLabel('New items')).toHaveValue('after-current')
  await expect(move).not.toBeChecked()
  await openPopover(page, 'View options')
  await expect(quick.getByLabel('New items')).toHaveValue('after-current')
  await expect(quick.getByLabel('Move checked items down')).not.toBeChecked()
})

test('link preview save failures appear next to the switch and restore the saved choice', async ({ page }) => {
  await page.goto('/settings')
  await page.route('**/me/preferences', route => route.abort())
  const section = page.getByRole('region', { name: 'Link previews' })
  const choice = section.getByRole('checkbox')
  await choice.click()
  await expect(section.getByRole('alert')).toBeVisible()
  await expect(choice).not.toBeChecked()
  await expect(page.locator('#import').getByRole('alert')).toHaveCount(0)
})

test('a stale preference refreshes the account without replacing another device’s change', async ({ page }) => {
  await page.goto('/')
  await openPopover(page, 'View options')
  const { user } = await (await page.request.get('/api/v1/me')).json()
  const response = await page.request.patch('/api/v1/me/preferences', {
    headers: { origin, 'if-match': `"${user.preferencesRevision}"`, 'idempotency-key': crypto.randomUUID() },
    data: { ...user.preferences, checklistNewItem: 'top' }
  })
  expect(response.ok()).toBe(true)
  await page.getByRole('button', { name: 'Dark theme', exact: true }).click()
  const panel = page.locator('.view-options')
  await expect(panel.getByRole('alert')).toContainText('changed')
  await expect(panel.getByLabel('New items')).toHaveValue('top')
  await expect(panel.getByRole('button', { name: 'System theme' })).toHaveAttribute('aria-pressed', 'true')
  const saved = page.waitForResponse(response => response.url().endsWith('/me/preferences') && response.ok())
  await panel.getByRole('button', { name: 'Dark theme', exact: true }).click()
  await saved
  await expect(panel.getByRole('alert')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await openPopover(page, 'View options')
  await expect(panel.getByLabel('New items')).toHaveValue('top')
})

test('searching from Settings updates the route and Back returns to Settings', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.locator('#account')).toBeVisible()
  await page.getByPlaceholder('Search your notes').fill('pasta')
  await expect(page.getByRole('heading', { name: 'Search', exact: true })).toBeVisible()
  await expect(page).toHaveURL(origin + '/')
  await page.goBack()
  await expect(page.locator('#account')).toBeVisible()
})

test('masonry measures complete cards after changing the column count', async ({ page }) => {
  for (let i = 0; i < 12; i++) {
    const response = await page.request.post('/api/v1/notes', {
      headers: { origin, 'idempotency-key': crypto.randomUUID() },
      data: { title: 'Card ' + i, type: 'text', content: { format: 'markdown', value: 'Notes for the weekend. '.repeat(i + 1) } }
    })
    expect(response.ok()).toBe(true)
  }
  await page.addInitScript(() => window.addEventListener('error', event => {
    if (event.message.includes('ResizeObserver')) document.documentElement.dataset.resizeError = event.message
  }))
  await page.goto('/')
  const cards = page.locator('.masonry .note-card')
  await expect(cards).toHaveCount(12)
  for (const width of [1440, 1480, 1010, 720, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(() => cards.evaluateAll(elements => elements.every(element => {
      const gap = Number.parseFloat(getComputedStyle(element).getPropertyValue('--note-gap'))
      const span = Number(element.parentElement!.style.getPropertyValue('--masonry-span'))
      return span === Math.ceil(element.getBoundingClientRect().height + gap)
    }))).toBe(true)
  }
  await expect(page.locator('html')).not.toHaveAttribute('data-resize-error', /.+/)
})

test('narrow boards keep the title intact and completed items legible', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.emulateMedia({ colorScheme: 'dark' })
  expect((await page.request.post('/api/v1/notes', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data: { title: 'Market', type: 'checklist', color: 'amber', checklist: [{ id: 'a', text: 'Apples', checked: true, parentId: null }] }
  })).status()).toBe(201)
  await page.goto('/')
  const heading = page.getByRole('heading', { name: 'Notes', exact: true })
  expect(await heading.evaluate(element => element.clientHeight / parseFloat(getComputedStyle(element).fontSize))).toBeLessThan(2)
  await expect(page.locator('.card-checklist .checked span').filter({ hasText: 'Apples' })).toBeVisible()
  const report = await new AxeBuilder({ page }).include('.card-checklist').withRules(['color-contrast']).analyze()
  expect(report.violations).toEqual([])
})

test('checklist options in the editor work without losing the open note', async ({ page }) => {
  const editor = await openList(page)
  const settings = editor.getByLabel('Checklist settings', { exact: true })
  await expect(settings).toBeVisible()
  await settings.press('Enter')
  const position = editor.getByLabel('New items')
  await position.selectOption('after-current')
  await expect(position).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(position).toBeHidden()
  await expect(settings).toBeFocused()
  await editor.getByLabel('Item 2', { exact: true }).press('Enter')
  await expect(editor.getByLabel('Item 3', { exact: true })).toBeFocused()
  await page.keyboard.type('Next stop')
  await expect(editor.getByLabel('Item 4', { exact: true })).toHaveValue('Task 3')
  await editor.getByRole('button', { name: 'Close editor' }).click()
  await openPopover(page, 'View options')
  await expect(page.locator('.view-options').getByLabel('New items')).toHaveValue('after-current')
})

test('refreshing stale checklist settings leaves a profile edit intact', async ({ page }) => {
  await page.goto('/settings')
  const name = page.getByLabel('Display name')
  await name.fill('An unsaved name')
  const { user } = await (await page.request.get('/api/v1/me')).json()
  expect((await page.request.patch('/api/v1/me', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { displayName: 'Updated elsewhere' }
  })).ok()).toBe(true)
  expect((await page.request.patch('/api/v1/me/preferences', {
    headers: { origin, 'if-match': `"${user.preferencesRevision}"`, 'idempotency-key': crypto.randomUUID() },
    data: { ...user.preferences, checklistNewItem: 'top' }
  })).ok()).toBe(true)
  const section = page.locator('#checklists')
  await section.getByLabel('Move checked items down').uncheck()
  await expect(section.getByRole('alert')).toContainText('changed')
  await expect(section.getByLabel('New items')).toHaveValue('top')
  await expect(name).toHaveValue('An unsaved name')
})

test('the board honors a new checklist order while its preference is saving', async ({ page }) => {
  await seedList(page)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/me/preferences', async route => {
    await held
    await route.continue()
  })
  await page.goto('/')
  await openPopover(page, 'View options')
  const grouping = page.locator('.view-options').getByLabel('Move checked items down')
  await grouping.uncheck()
  await expect(grouping).toBeDisabled()
  await page.getByLabel('View options', { exact: true }).click()
  const card = page.locator('.card-checklist')
  const first = card.getByRole('checkbox', { name: 'Check Task 1', exact: true })
  try {
    await first.click()
    await expect(first).toBeChecked()
  } finally { release() }
  await expect(grouping).toBeEnabled()
  await expect(first).toBeChecked()
  await expect(card.getByRole('checkbox').first()).toHaveAccessibleName('Check Task 1')
  await page.reload()
  await expect(card.getByRole('checkbox').first()).toHaveAccessibleName('Check Task 1')
  await expect(first).toBeChecked()
})

test('tabbing out of a settings menu closes it without taking focus back', async ({ page }) => {
  const editor = await openList(page)
  await editor.getByLabel('Checklist settings', { exact: true }).press('Enter')
  const menu = editor.locator('.checklist-settings')
  await menu.getByLabel('Move checked items down').press('Tab')
  await expect(editor.getByRole('button', { name: 'Close editor' })).toBeFocused()
  await expect(menu).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  await page.getByLabel('View options', { exact: true }).press('Enter')
  const quick = page.locator('.view-options')
  await quick.getByLabel('Move checked items down').press('Tab')
  await expect(page.getByLabel('Account menu', { exact: true })).toBeFocused()
  await expect(quick).toBeHidden()
})

test('a pending setting does not trap Escape or drop a second choice', async ({ page }) => {
  const editor = await openList(page)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/me/preferences', async route => {
    await held
    await route.continue()
  })
  const settings = editor.getByLabel('Checklist settings', { exact: true })
  await settings.click()
  const position = editor.getByLabel('New items')
  await position.focus()
  await position.selectOption('top')
  await expect(position).toBeDisabled()
  const grouping = editor.getByLabel('Move checked items down')
  await grouping.uncheck()
  await expect(grouping).toBeDisabled()
  await page.keyboard.press('Escape')
  release()
  await expect(position).toBeHidden()
  await expect(settings).toBeFocused()
  await settings.click()
  await expect(grouping).toBeEnabled()
  await page.reload()
  await navigateTo(page, 'Settings')
  await expect(page.getByRole('main').getByLabel('New items')).toHaveValue('top')
  await expect(page.getByRole('main').getByLabel('Move checked items down')).not.toBeChecked()
})

test('Archive and an identically named label have distinct destinations on desktop and phone', async ({ page }) => {
  const created = await page.request.post('/api/v1/labels', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { name: 'Archive' }
  })
  expect(created.ok()).toBe(true)
  await page.goto('/')
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 640 })
    if (width === 320) await page.getByRole('button', { name: 'Open navigation', exact: true }).click()
    const navigation = width === 320 ? page.getByRole('dialog', { name: 'Navigation' }) : page.locator('.workspace > .sidebar')
    await expect(navigation.locator('[data-label-id]')).toBeVisible()
    await expect(navigation.getByRole('button', { name: 'Archive', exact: true })).toHaveCount(1)
    await navigation.getByRole('button', { name: 'Archive (label)', exact: true }).click()
    await expect(page).toHaveURL(/\/label\//)
    await expect(page.getByRole('heading', { name: 'Archive (label)', exact: true })).toBeVisible()
    await expect(page.locator('.board')).toHaveAttribute('data-search-state', 'active')
    await navigateTo(page, 'Archive')
    await expect(page).toHaveURL(/\/archive$/)
    await expect(page.getByRole('heading', { name: 'Archive', exact: true })).toBeVisible()
    await expect(page.locator('.board')).toHaveAttribute('data-search-state', 'archived')
    await navigateTo(page, 'Notes')
  }
})

test('clearing a label updates its URL and a failed search does not suggest an empty account', async ({ page }) => {
  const created = await page.request.post('/api/v1/labels', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { name: 'Recipes' }
  })
  expect(created.ok()).toBe(true)
  await page.goto('/')
  await page.getByRole('button', { name: 'Recipes (label)', exact: true }).click()
  await expect(page).toHaveURL(/\/label\//)
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await expect(page).toHaveURL(origin + '/')
  await page.getByRole('searchbox').fill('pasta')
  await expect(page.getByRole('heading', { name: 'No matching notes' })).toBeVisible()
})

test('Copy app address points to the board and install prompt failures are recoverable', async ({ page }) => {
  await page.goto('/settings#app-install')
  const app = page.locator('#app-install')
  await expect(app).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (url: string) => { document.body.dataset.copiedAddress = url }
    } })
    window.dispatchEvent(Object.assign(new Event('beforeinstallprompt'), {
      prompt: async () => { throw new Error('Already used') }
    }))
  })
  await app.getByRole('button', { name: 'Copy app address' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-copied-address', origin + '/')
  await app.getByRole('button', { name: 'Install Pinlea' }).click()
  await expect(app.getByRole('status')).toContainText('Add to Home Screen')
})

test('settings navigation tracks its destination on desktop and a phone', async ({ page }) => {
  await page.goto('/settings')
  const nav = page.getByRole('navigation', { name: 'Settings sections' })
  const account = nav.getByRole('link', { name: 'Account' })
  await account.click()
  await expect(account).toHaveAttribute('aria-current', 'location')
  await page.setViewportSize({ width: 360, height: 720 })
  await nav.getByRole('combobox').selectOption('import')
  await expect(page).toHaveURL(/settings#import$/)
  await page.reload()
  await expect(nav.getByRole('combobox')).toHaveValue('import')
  await expect(page.getByRole('heading', { name: 'Import', exact: true })).toBeInViewport()
  expect((await page.locator('#import').boundingBox())!.y).toBeGreaterThan((await nav.boundingBox())!.y + (await nav.boundingBox())!.height)
  await page.goBack()
  await expect(nav.getByRole('combobox')).toHaveValue('account')
  await page.setViewportSize({ width: 1280, height: 1366 })
  const imports = nav.getByRole('link', { name: 'Import', exact: true })
  await imports.click()
  await expect(imports).toHaveAttribute('aria-current', 'location')
  const tokens = nav.getByRole('link', { name: 'API tokens' })
  await tokens.click()
  await expect(tokens).toHaveAttribute('aria-current', 'location')
})

test('a long checklist row wraps on a phone without changing its text or the Enter shortcut', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const editor = await openList(page)
  const first = editor.getByLabel('Item 1', { exact: true })
  const text = 'Fresh vegetables for Saturday, including tomatoes, peppers and courgettes.'
  await first.fill(text)
  await expect.poll(() => first.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await first.evaluate(el => el.clientHeight)).toBeGreaterThan(44)
  await first.press('Enter')
  await expect(editor.getByLabel('Item 42', { exact: true })).toBeFocused()
  await editor.getByRole('button', { name: 'Close editor' }).click()
  await page.locator('.note-open').click()
  await expect(first).toHaveValue(text)
})
