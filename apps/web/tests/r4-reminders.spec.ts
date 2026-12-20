import { expect, test } from '@playwright/test'
import { openPopover } from './ux1-helpers'

const origin = 'http://127.0.0.1:5173'
test('scheduled one-shot and repeat changes converge through replay and indexed board filtering', async ({ page, request, context }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).ok()).toBe(true)
  await page.goto('/')
  await page.getByLabel('Display name').fill('Reminder fixture'); await page.getByLabel('Username').fill('r4-reminders')
  await page.getByLabel('Password').fill('synthetic-reminder-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  const ids: string[] = []
  for (const title of ['One-shot fixture', 'Repeat fixture']) {
    const created = await page.request.post('/api/v1/notes', { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title, content: { format: 'markdown', value: 'Synthetic reminder note' } } })
    expect(created.status()).toBe(201); ids.push((await created.json()).id)
  }
  const reminders: string[] = []
  for (const [index, id] of ids.entries()) {
    const scheduled = await page.request.post('/api/v1/reminders', { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { noteId: id, localDateTime: '1950-01-01T09:00', timeZone: 'UTC', ...(index ? { recurrence: { frequency: 'daily', interval: 1 } } : {}) } })
    expect(scheduled.status()).toBe(201); reminders.push((await scheduled.json()).id)
  }
  await openPopover(page, 'Filter notes')
  const filter = page.getByLabel('Reminder filter')
  await filter.selectOption('yes')
  await expect(page.locator('.note-card')).toHaveCount(2)
  await context.setOffline(true)
  expect((await request.post('http://127.0.0.1:3000/test/process-reminders', { headers: { origin } })).ok()).toBe(true)
  await context.setOffline(false)
  await expect(page.locator('.note-card')).toHaveCount(1)
  await expect(page.locator('.note-card')).toContainText('Repeat fixture')
  const api = await (await page.request.get('/api/v1/search?reminder=true')).json()
  expect(api.notes.map((note: { id: string }) => note.id)).toEqual([ids[1]])
  const active = await (await page.request.get('/api/v1/reminders?all=true')).json()
  expect(active.reminders.every((row: { revision: number }) => row.revision === 2)).toBe(true)
  const stale = await page.request.post(`/api/v1/reminders/${reminders[1]}/close`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { status: 'completed' } })
  expect(stale.status()).toBe(412)
  const closed = await page.request.post(`/api/v1/reminders/${reminders[1]}/close`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"2"' }, data: { status: 'completed' } })
  expect(closed.status()).toBe(200)
  await expect(page.locator('.note-card')).toHaveCount(0)
  await page.reload(); await openPopover(page, 'Filter notes')
  await page.getByLabel('Reminder filter').selectOption('yes')
  await expect(page.locator('.note-card')).toHaveCount(0)
  expect((await (await page.request.get('/api/v1/search?reminder=true')).json()).notes).toHaveLength(0)
})
