import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded } from './ux1-helpers'

test('keeps a stale tab and its pending work bound to the original account', async ({ browser }) => {
  const context = await browser.newContext()
  const a = await context.newPage()
  await a.goto('/')
  await a.request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })
  await a.reload()
  await a.getByLabel('Display name').fill('Synthetic Alpha')
  await a.getByLabel('Username').fill('alpha')
  await a.getByLabel('Password').fill('synthetic-alpha-password')
  await a.getByRole('button', { name: 'Create owner account' }).click()
  await expect(a.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(a.locator('.sync-status')).toHaveText('Synced')
  const alpha = await a.evaluate(() => JSON.parse(localStorage.getItem('openkeep-current-user')!).id as string)
  await ensureQuickCaptureExpanded(a)
  await a.getByLabel('New note title').fill('Alpha pending draft')
  await a.getByLabel('New note text').fill('Original account text survives the switch')
  await a.request.post('http://127.0.0.1:3000/test/create-account', { headers: { origin: 'http://127.0.0.1:5173' } })
  await a.request.post('http://127.0.0.1:3000/test/expire-session', { headers: { origin: 'http://127.0.0.1:5173' } })

  const b = await context.newPage()
  await b.goto('/')
  await b.getByLabel('Username').fill('other')
  await b.getByLabel('Password').fill('synthetic-other-password')
  await b.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(b.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(a.locator('.sync-status')).toContainText('Login required')
  await expect(a.getByText('The account changed in another tab. Pending work remains here for the original account.')).toBeVisible()
  await expect(a.getByLabel('New note text')).toHaveText('Original account text survives the switch')
  await a.getByRole('button', { name: 'Close capture' }).click()
  await expect(a.locator('.note-card').filter({ hasText: 'Alpha pending draft' })).toBeVisible()
  await expect(b.locator('.note-card')).toHaveCount(0)
  const rejected = await a.request.post('/api/v1/notes', {
    headers: { origin: 'http://127.0.0.1:5173', 'openkeep-account-id': alpha, 'idempotency-key': crypto.randomUUID() },
    data: { type: 'text', title: 'Must never reach Bravo' }
  })
  expect(rejected.status()).toBe(409)
  const bravoNotes = await b.request.get('/api/v1/sync/bootstrap')
  expect((await bravoNotes.json()).notes).toHaveLength(0)

  await a.reload()
  await expect(a.locator('.note-card')).toHaveCount(0)
  // Reauthenticate without deleting Alpha's original IndexedDB or outbox.
  await b.request.post('/api/v1/auth/login', { headers: { origin: 'http://127.0.0.1:5173' }, data: { username: 'alpha', password: 'synthetic-alpha-password' } })
  await b.reload()
  await expect(b.locator('.note-card').filter({ hasText: 'Alpha pending draft' })).toBeVisible()
  await expect(b.locator('.sync-status')).toHaveText('Synced')
  const restored = await b.request.get('/api/v1/sync/bootstrap')
  expect((await restored.json()).notes).toMatchObject([{ title: 'Alpha pending draft', plainText: 'Original account text survives the switch' }])
  await context.close()
})
