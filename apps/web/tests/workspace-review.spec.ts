import { expect, test } from '@playwright/test'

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
  await expect(page.getByRole('status')).toContainText('address bar')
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
