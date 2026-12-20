import { chromium, expect, test } from '@playwright/test'

test('asks the service worker to show a foreground reminder on the board without a device push subscription', async ({ page }) => {
  const origin = test.info().project.use.baseURL as string
  const request = page.request
  expect((await request.post('/test/reset', { headers: { origin } })).ok()).toBe(true)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'Notification', { configurable: true, value: class { static permission = 'granted' } })
    ServiceWorkerRegistration.prototype.showNotification = async function (_title, options) {
      document.documentElement.dataset.reminderTag = options?.tag
    }
  })
  await page.goto('/')
  await page.getByLabel('Display name').fill('Reminder tester')
  await page.getByLabel('Username').fill('reminder-tester')
  await page.getByLabel('Password').fill('synthetic-password')
  const baseline = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/notifications' && response.ok())
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await baseline
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  const subscriptions = await request.get('/api/v1/push/subscriptions')
  expect(subscriptions.ok()).toBe(true)
  expect((await subscriptions.json()).subscriptions).toHaveLength(0)
  const headers = () => ({ origin, 'idempotency-key': crypto.randomUUID() })
  const note = await request.post('/api/v1/notes', { headers: headers(), data: { type: 'text', title: 'Paper order', content: { format: 'markdown', value: 'Choose paper' } } })
  expect(note.ok()).toBe(true)
  const created = await request.post('/api/v1/reminders', { headers: headers(), data: { noteId: (await note.json()).id, localDateTime: '2020-01-01T09:00', timeZone: 'UTC' } })
  expect(created.ok()).toBe(true)
  const { id } = await created.json()
  expect((await (await request.post('/test/process-reminders', { headers: { origin } })).json()).processed).toBe(1)
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-reminder-tag', `openkeep-${id}-2020-01-01T09:00:00.000Z`, { timeout: 22_000 })
})

test('delivers a real browser Web Push notification when supported', async () => {
  test.skip(process.env.OPENKEEP_REAL_PUSH !== '1', 'Explicit real-push check; requires a browser platform that permits Web Push subscriptions')
  test.setTimeout(120_000)
  const origin = test.info().project.use.baseURL as string
  const context = await chromium.launchPersistentContext(test.info().outputPath('profile'), { headless: true, baseURL: origin })
  const page = await context.newPage()
  const request = context.request
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).status()).toBe(200)
  await page.context().grantPermissions(['notifications'], { origin })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await page.getByRole('button', { name: 'Reminders', exact: true }).click()
  await page.getByRole('button', { name: 'Enable notifications' }).click()
  await expect(page.getByRole('status')).toContainText('push notifications are enabled', { timeout: 60000 })
  const subscriptions = await (await request.get('/api/v1/push/subscriptions')).json()
  expect(subscriptions.subscriptions).toHaveLength(1)

  const note = await request.post('/api/v1/notes', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data: { type: 'text', title: 'Real push synthetic note', content: { format: 'markdown', value: 'Synthetic' } }
  })
  const noteId = (await note.json()).id
  await request.post('/api/v1/reminders', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data: { noteId, localDateTime: '2020-01-01T09:00', timeZone: 'UTC' }
  })
  expect(await (await request.post('http://127.0.0.1:3000/test/process-reminders', { headers: { origin } })).json()).toEqual({ ok: true, processed: 1 })
  expect(await (await request.post('http://127.0.0.1:3000/test/process-push', { headers: { origin } })).json()).toEqual({ ok: true, processed: 1 })
  await expect.poll(async () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    return (await registration.getNotifications()).length
  }), { timeout: 60000 }).toBeGreaterThan(0)
  await context.close()
})
