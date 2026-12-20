import { expect, test, type Route } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'

test.beforeEach(async ({ request }) => {
  const origin = test.info().project.use.baseURL as string
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).status()).toBe(200)
})

test('schedules, delivers, snoozes, completes, and handles denied notification permission', async ({ page, request }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Reminder browser note')
  await page.getByLabel('New note text').fill('Remember the milk')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Reminder browser note' }).locator('.note-open').click()
  await openPopover(page, 'History and reminders')
  await page.getByLabel('Reminder date and time').fill('2020-01-01T09:00')
  await page.getByLabel('Reminder time zone').fill('Europe/Prague')
  await page.getByLabel('Reminder recurrence').selectOption('daily')
  await page.getByRole('button', { name: 'Set reminder' }).click()
  await expect(page.locator('.reminder-controls')).toContainText('scheduled')
  await page.getByRole('button', { name: 'Close editor' }).click()
  const origin = test.info().project.use.baseURL as string
  const processed = await request.post('http://127.0.0.1:3000/test/process-reminders', { headers: { origin } })
  expect(processed.status(), (await processed.body()).toString()).toBe(200)
  expect(await processed.json()).toEqual({ ok: true, processed: 1 })
  await page.reload()
  await page.getByRole('button', { name: 'Reminders', exact: true }).click()
  await expect(page.locator('.reminder-row')).toHaveCount(1)
  await expect(page.locator('.notification-row')).toHaveCount(1)
  await page.getByRole('button', { name: 'Mark read' }).click()
  await expect(page.locator('.notification-row')).toContainText('Read')
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await expect(page.locator('.notification-row')).toHaveCount(0)
  await page.getByRole('button', { name: 'Snooze 10 minutes', exact: true }).click()
  await expect(page.locator('.reminder-row')).toHaveCount(1)
  await page.getByRole('button', { name: 'Complete', exact: true }).click()
  await expect(page.locator('.reminder-row')).toHaveCount(0)
  await page.evaluate(() => { Notification.requestPermission = async () => 'denied' })
  await page.getByRole('button', { name: 'Enable notifications' }).click()
  await expect(page.getByRole('status')).toContainText('Notification permission was denied')
})

test('locks only the pending reminder and ignores an older poll after completion', async ({ page }) => {
  const origin = test.info().project.use.baseURL as string
  const headers = () => ({ origin, 'idempotency-key': crypto.randomUUID() })
  expect((await page.request.post('/api/v1/auth/setup', { headers: { origin }, data: {
    displayName: 'Reminder tester', username: 'reminder-tester', password: 'synthetic-password'
  } })).status()).toBe(201)
  for (const title of ['Pick up prints', 'Buy paper']) {
    const note = await page.request.post('/api/v1/notes', { headers: headers(), data: { type: 'text', title } })
    expect(note.ok()).toBe(true)
    const reminder = await page.request.post('/api/v1/reminders', { headers: headers(), data: {
      noteId: (await note.json()).id, localDateTime: '2031-02-01T10:00', timeZone: 'UTC'
    } })
    expect(reminder.ok()).toBe(true)
  }
  await page.clock.install()
  await page.goto('/')
  await page.getByRole('button', { name: 'Reminders', exact: true }).click()
  const first = page.locator('.reminder-row').filter({ hasText: 'Pick up prints' })
  const second = page.locator('.reminder-row').filter({ hasText: 'Buy paper' })
  const snooze = first.getByRole('button', { name: 'Snooze 10 minutes' })
  const complete = first.getByRole('button', { name: 'Complete' })
  await expect(first).toBeVisible()
  let holdPoll!: (route: Route) => void
  const polled = new Promise<Route>(resolve => { holdPoll = resolve })
  await page.route('**/api/v1/reminders?all=false', holdPoll)
  await page.clock.fastForward(15_000)
  const poll = await polled
  const oldList = await poll.fetch()
  let holdSnooze!: (route: Route) => void
  const snoozed = new Promise<Route>(resolve => { holdSnooze = resolve })
  await page.route('**/api/v1/reminders/*/snooze', holdSnooze)
  await snooze.click()
  const pending = await snoozed
  const acknowledgement = await pending.fetch()
  expect(acknowledgement.ok()).toBe(true)
  await expect(snooze).toBeDisabled()
  await expect(complete).toBeDisabled()
  const otherComplete = second.getByRole('button', { name: 'Complete' })
  await page.route('**/api/v1/reminders/*/close', route => route.fulfill({ status: 503,
    json: { code: 'TEMPORARY_FAILURE', message: 'Please retry this reminder.' } }), { times: 1 })
  await otherComplete.click()
  await expect(page.getByText('Please retry this reminder.')).toBeVisible()
  await expect(otherComplete).toBeEnabled()
  await pending.fulfill({ response: acknowledgement })
  await expect(complete).toBeEnabled()
  await complete.click()
  await expect(first).toHaveCount(0)
  await expect(second.getByRole('status')).toHaveText('Please retry this reminder.')
  const delivered = page.waitForResponse(response => response.url().endsWith('/reminders?all=false'))
  await poll.fulfill({ response: oldList })
  await (await delivered).finished()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(first).toHaveCount(0)
  await otherComplete.click()
  await expect(second).toHaveCount(0)
  await expect(page.getByText('Please retry this reminder.')).toHaveCount(0)
})
