import { expect, test } from '@playwright/test'

test.beforeEach(async ({ request }) => {
  const origin = test.info().project.use.baseURL as string
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).status()).toBe(200)
})

test('creates, uses, and revokes a scoped personal API token', async ({ page, request }) => {
  await page.goto('/')
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Account password').fill('correct-horse-battery-staple')
  await expect(page.getByLabel('Account password')).toHaveValue('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create token' }).click()
  const secret = await page.getByLabel('One-time token').inputValue()
  expect(secret.length).toBeGreaterThan(30)
  const created = await request.post('/api/v1/notes', {
    headers: { authorization: `Bearer ${secret}`, 'idempotency-key': crypto.randomUUID() },
    data: { type: 'text', title: 'Token API note', content: { format: 'markdown', value: 'Scoped API content' } }
  })
  expect(created.status()).toBe(201)
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Revoke Pinlea Clipper' }).click()
  await expect(page.getByRole('status')).toContainText('Token revoked')
  await expect(page.getByLabel('One-time token')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Create token' })).toBeEnabled()
  const rejected = await request.post('/api/v1/notes', {
    headers: { authorization: `Bearer ${secret}`, 'idempotency-key': crypto.randomUUID() },
    data: { type: 'text', title: 'Must not be created', content: { format: 'markdown', value: '' } }
  })
  expect(rejected.status()).toBe(401)
})
