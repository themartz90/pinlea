import { expect, test, type Route } from '@playwright/test'
import { navigateTo, openPopover } from './ux1-helpers'

const origin = 'http://127.0.0.1:5173'
test.beforeEach(async ({ page }) => {
  await page.request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })
  await page.goto('/')
  await page.getByLabel('Display name').fill('Review')
  await page.getByLabel('Username').fill('review')
  await page.getByLabel('Password').fill('synthetic-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
})

test('import preview keeps its archive and type until the response arrives', async ({ page }) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }))
  await page.getByRole('button', { name: 'Copy app address' }).click()
  await expect(page.getByRole('status')).toContainText('Copy the app address manually. ' + origin + '/')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/imports/preview?*', async route => {
    await gate
    await route.fulfill({ json: { kind: 'openkeep', total: 1, epoch: 1, digest: 'test', canApply: true, entries: [], warnings: [] }, headers: { 'openkeep-account-id': route.request().headers()['openkeep-account-id']! } })
  })
  const archive = page.getByLabel('ZIP archive')
  await archive.setInputFiles({ name: 'first.zip', mimeType: 'application/zip', buffer: Buffer.from('synthetic') })
  await page.getByRole('button', { name: 'Preview import' }).click()
  await expect(archive).toBeDisabled()
  await expect(page.getByLabel('Import type')).toBeDisabled()
  release()
  await expect(page.getByRole('button', { name: 'Apply import' })).toBeEnabled()
  await archive.setInputFiles({ name: 'second.zip', mimeType: 'application/zip', buffer: Buffer.from('different') })
  await expect(page.getByRole('button', { name: 'Apply import' })).toHaveCount(0)
})

function respond(route: Route, json: unknown) {
  return route.fulfill({ json, headers: { 'openkeep-account-id': route.request().headers()['openkeep-account-id']! } })
}

test('mobile navigation opens Settings at its heading even from a scrolled board', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 })
  for (let i = 0; i < 10; i++) {
    const response = await page.request.post('/api/v1/notes', {
      headers: { origin, 'idempotency-key': crypto.randomUUID() },
      data: { title: 'Board note ' + i, type: 'text', content: { format: 'markdown', value: 'A few lines of text. '.repeat(14) } }
    })
    expect(response.ok()).toBe(true)
  }
  await page.reload()
  await expect(page.locator('.note-card')).toHaveCount(10)
  await navigateTo(page, 'Settings')
  await expect(page.locator('#sessions')).toBeVisible()
  await navigateTo(page, 'Notes')
  await expect(page.locator('.note-card')).toHaveCount(10)
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(200)
  await navigateTo(page, 'Settings')
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeInViewport()
  await expect(page.getByRole('heading', { name: 'Checklist settings', exact: true })).toBeInViewport()
})

test('the label dialog reports a failed save and closes when its label is opened', async ({ page }) => {
  await navigateTo(page, 'Settings')
  await page.getByRole('button', { name: 'Edit labels' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit labels' })
  await page.route('**/api/v1/labels', route => route.fulfill({
    status: 503, json: { message: 'Label unavailable.' }
  }), { times: 1 })
  const input = dialog.getByLabel('New label')
  await input.fill('Shopping')
  await dialog.getByRole('button', { name: 'Add label' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Label unavailable.')
  await expect(input).toHaveValue('Shopping')
  await dialog.getByRole('button', { name: 'Add label' }).click()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Shopping', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Shopping' })).toBeVisible()
})

test('a long display name fits the account menu without moving its buttons off screen', async ({ page }) => {
  await navigateTo(page, 'Settings')
  const name = 'A'.repeat(80)
  await page.getByLabel('Display name').fill(name)
  await page.getByRole('button', { name: 'Save display name' }).click()
  await expect(page.getByLabel('Account menu')).toHaveAttribute('title', name)
  await page.setViewportSize({ width: 320, height: 640 })
  await openPopover(page, 'Account menu')
  const menu = page.locator('.account-popover .popover-panel')
  expect(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  await expect(menu.getByRole('button', { name: 'Log out' })).toBeInViewport()
})

test('changing a password keeps the current session and signs out the others', async ({ page, browser }) => {
  const second = await browser.newContext()
  try {
    expect((await second.request.post(origin + '/api/v1/auth/login', {
      headers: { origin }, data: { username: 'review', password: 'synthetic-password' }
    })).ok()).toBe(true)
    await page.goto('/settings#account')
    const sessions = page.locator('.session-row')
    await expect(sessions).toHaveCount(2)
    const account = page.locator('#account')
    await account.getByLabel('Display name').fill('Review again')
    await account.getByRole('button', { name: 'Save display name' }).click()
    await expect(account.getByText('Display name updated.')).toBeVisible()
    await account.getByLabel('Current password').fill('synthetic-password')
    await account.getByLabel('New password', { exact: true }).fill('new-synthetic-password')
    await account.getByLabel('Confirm new password').fill('not-the-same-password')
    const change = account.getByRole('button', { name: 'Change password' })
    await change.click()
    await expect(account.getByRole('alert')).toHaveText('New passwords do not match.')
    await expect(sessions).toHaveCount(2)
    await account.getByLabel('Confirm new password').fill('new-synthetic-password')
    await change.click()
    await expect(account.getByText('Password updated. Other sessions were signed out.')).toBeVisible()
    await expect(sessions).toHaveCount(1)
    await expect(sessions).toContainText('Current session')
    expect((await second.request.get(origin + '/api/v1/me')).status()).toBe(401)
    await page.reload()
    await expect(account.getByLabel('Display name')).toHaveValue('Review again')
  } finally { await second.close() }
})

test('a failed logout stays visible in the account menu on Settings', async ({ page }) => {
  await page.route('**/api/v1/auth/logout', route => route.fulfill({
    status: 503, json: { message: 'Logout unavailable.' }
  }))
  await page.goto('/settings#account')
  await openPopover(page, 'Account menu')
  const menu = page.locator('.account-popover')
  await menu.getByRole('button', { name: 'Log out' }).click()
  await expect(menu.getByRole('alert')).toContainText('Logout unavailable.')
  await expect(menu.getByRole('button', { name: 'Log out' })).toBeEnabled()
})

test('a full device cache cannot replace a live sign-in with an older identity', async ({ page }) => {
  await page.evaluate(() => {
    const key = 'openkeep-current-user'
    const cached = JSON.parse(localStorage.getItem(key)!)
    localStorage.setItem(key, JSON.stringify({ ...cached, id: crypto.randomUUID(), displayName: 'Earlier user' }))
  })
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'openkeep-current-user') throw new DOMException('Storage full', 'QuotaExceededError')
      write.call(this, key, value)
    }
  })
  await page.reload()
  await expect(page.getByLabel('Account menu')).toHaveAttribute('title', 'Review')
  expect(await page.evaluate(() => localStorage.getItem('openkeep-current-user') === null)).toBe(true)
  await navigateTo(page, 'Settings')
  const choice = page.getByRole('main').getByLabel('New items')
  await choice.selectOption('top')
  await expect(choice).toBeEnabled()
  await expect(page.locator('#checklists').getByRole('alert')).toHaveCount(0)
  await page.reload()
  await expect(choice).toHaveValue('top')
})

test('the board remains usable when device preferences cannot be stored', async ({ page }) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'openkeep-device-preferences') throw new DOMException('Storage full', 'QuotaExceededError')
      write.call(this, key, value)
    }
  })
  await page.reload()
  await expect(page.getByRole('button', { name: 'Take a note…' })).toBeVisible()
  await openPopover(page, 'View options')
  const list = page.getByRole('button', { name: 'List view' })
  await list.click()
  await expect(list).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.view-options').getByRole('alert')).toContainText('this tab')
})

test('import progress resumes after a dropped response without starting a second import', async ({ page }) => {
  const job = {
    id: 'existing', status: 'running', total: 3, progress: 1, sourceState: 'deleted', report: [], error: null
  }
  await page.route('**/api/v1/imports', route => respond(route, { imports: [job] }))
  let polls = 0
  await page.route('**/api/v1/imports/existing', route => ++polls === 1
    ? route.fulfill({ status: 503, json: { message: 'Progress temporarily unavailable.' } })
    : respond(route, { ...job, status: 'succeeded', progress: 3 }))
  await page.goto('/settings#import')
  await page.getByLabel('Previous imports').selectOption('existing')
  const section = page.locator('#import')
  await expect(section.getByRole('alert')).toContainText('Progress temporarily unavailable.')
  await expect(section.locator('.import-progress')).toContainText('succeeded: 3/3', { timeout: 8000 })
  await expect(section.getByRole('alert')).toHaveCount(0)
  expect(polls).toBe(2)
})

test('a started import stays selectable while history loads or the progress request fails', async ({ page }) => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const prior = { id: 'previous', status: 'succeeded', progress: 1, total: 1, sourceState: 'deleted', report: [], error: null }
  await page.route('**/api/v1/imports', async route => {
    await held
    await respond(route, { imports: [prior] })
  })
  await page.route('**/api/v1/imports/preview?*', route => respond(route, {
    kind: 'openkeep', total: 2, epoch: 1, digest: 'abc', canApply: true, entries: [], warnings: []
  }))
  let starts = 0
  await page.route(/\/api\/v1\/imports\?/, route => {
    starts++
    return respond(route, { id: 'newjob', status: 'queued', total: 2, warnings: [] })
  })
  let progressAvailable = false
  await page.route('**/api/v1/imports/newjob', route => progressAvailable
    ? respond(route, { ...prior, id: 'newjob', progress: 2, total: 2 })
    : route.fulfill({ status: 503, json: { message: 'Progress unavailable.' } }))
  await page.goto('/settings#import')
  const archive = page.getByLabel('ZIP archive')
  const upload = { name: 'one.zip', mimeType: 'application/zip', buffer: Buffer.from('archive') }
  await archive.setInputFiles(upload)
  await page.getByRole('button', { name: 'Preview import' }).click()
  await page.getByRole('button', { name: 'Apply import' }).click()
  try {
    await expect(page.locator('#import').getByRole('alert')).toContainText('Progress unavailable.')
  } finally { release() }
  const previous = page.getByLabel('Previous imports')
  await expect(previous).toHaveValue('newjob')
  await expect(previous.locator('option')).toHaveCount(3)
  await archive.setInputFiles({ ...upload, name: 'two.zip' })
  await expect(previous).toHaveValue('')
  progressAvailable = true
  await previous.selectOption('newjob')
  await expect(page.locator('.import-progress')).toContainText('succeeded: 2/2')
  expect(starts).toBe(1)
})

test('failed settings lists show a retry action instead of an empty state', async ({ page }) => {
  let restored = false
  for (const list of ['tokens', 'sessions', 'imports']) {
    await page.route('**/api/v1/' + list, route => restored ? route.continue() : route.fulfill({
      status: 503, json: { message: 'Unavailable ' + list }
    }))
  }
  await page.goto('/settings')
  await expect(page.locator('.settings-page').getByRole('alert')).toHaveCount(3)
  restored = true
  for (const id of ['api-tokens', 'sessions', 'import']) {
    const section = page.locator('#' + id)
    await expect(section.getByRole('alert')).toContainText('Unavailable')
    await expect(section.getByText(/^No active/)).toHaveCount(0)
    await section.getByRole('button', { name: /Retry/ }).click()
    await expect(section.getByRole('alert')).toHaveCount(0)
  }
  await expect(page.getByText('No active tokens.')).toBeVisible()
  await expect(page.getByText('Current session')).toBeVisible()
})

test('reminder lists distinguish failure from empty and clear errors on recovery', async ({ page }) => {
  await page.clock.install()
  let restored = false
  for (const list of ['reminders?all=false', 'notifications']) {
    await page.route('**/api/v1/' + list, route => restored ? route.continue() : route.fulfill({
      status: 503, json: { message: 'Unavailable ' + list }
    }))
  }
  await page.goto('/reminders')
  const panel = page.locator('.reminders-page')
  await expect(panel.getByText(/^Unavailable/)).toHaveCount(2)
  await expect(panel.getByText(/^No (upcoming reminders|notifications)/)).toHaveCount(0)
  restored = true
  await page.clock.fastForward(15_000)
  await expect(panel.getByText('No upcoming reminders.')).toBeVisible()
  await expect(panel.getByText('No notifications.')).toBeVisible()
  await expect(panel.getByText(/^Unavailable/)).toHaveCount(0)
})

test('a late poll cannot redisplay a dismissed notification on a narrow phone', async ({ page }) => {
  const item = { id: 'abc', title: 'R'.repeat(160), occurrenceAt: '2025-01-01T10:00:00Z', readAt: null }
  await page.clock.install()
  await page.setViewportSize({ width: 320, height: 640 })
  await page.route('**/api/v1/notifications', route => respond(route, { notifications: [item] }))
  await page.route('**/api/v1/notifications/abc', route => respond(route, { ...item, dismissedAt: item.occurrenceAt }))
  await page.goto('/reminders')
  const row = page.locator('.notification-row')
  await expect(row).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  let release!: (route: Route) => void
  const held = new Promise<Route>(resolve => { release = resolve })
  await page.route('**/api/v1/notifications', release)
  await page.clock.fastForward(15_000)
  const late = await held
  await row.getByRole('button', { name: 'Dismiss' }).click()
  await expect(row).toHaveCount(0)
  const delivered = page.waitForResponse('**/api/v1/notifications')
  await respond(late, { notifications: [item] })
  await (await delivered).finished()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(row).toHaveCount(0)
})

test('editing a reminder preserves its cadence and shows the time in its named zone', async ({ page }) => {
  const headers = () => ({ origin, 'idempotency-key': crypto.randomUUID() })
  const note = await page.request.post('/api/v1/notes', { headers: headers(), data: { type: 'text', title: 'Paper order', content: { format: 'markdown', value: 'Compare swatches' } } })
  expect(note.ok()).toBe(true)
  const { id } = await note.json()
  const response = await page.request.post('/api/v1/reminders', { headers: headers(), data: { noteId: id, localDateTime: '2034-05-01T10:30', timeZone: 'Pacific/Honolulu', recurrence: { frequency: 'weekly', interval: 3 } } })
  expect(response.ok()).toBe(true)
  await page.reload()
  const card = page.locator('.note-card')
  await card.hover()
  await page.locator('.card-reminder-menu summary').click()
  await expect(page.getByLabel('Repeat interval')).toHaveValue('3')
  await page.getByLabel('Reminder date and time').fill('2034-05-01T11:30')
  await page.getByRole('button', { name: 'Update reminder' }).click()
  await expect.poll(async () => (await (await page.request.get('/api/v1/reminders')).json()).reminders[0].localDateTime).toContain('11:30')
  const saved = (await (await page.request.get('/api/v1/reminders')).json()).reminders[0]
  expect(saved.recurrence).toEqual({ frequency: 'weekly', interval: 3 })
  await page.getByRole('button', { name: 'Reminders', exact: true }).click()
  const expected = await page.evaluate(reminder => new Date(reminder.nextAt).toLocaleString(undefined, { timeZone: reminder.timeZone }), saved)
  await expect(page.locator('.reminder-row')).toContainText(expected)
})
