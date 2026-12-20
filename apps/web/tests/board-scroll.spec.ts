import { test, expect } from '@playwright/test'

test('a background note update preserves the scroll position among unpinned cards', async ({ page }) => {
  const origin = 'http://127.0.0.1:5173'
  await page.request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })
  await page.goto('/')
  await page.getByLabel('Display name').fill('Scroll tester')
  await page.getByLabel('Username').fill('tester')
  await page.getByLabel('Password').fill('synthetic-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  async function seed(i: number) {
    const response = await page.request.post('/api/v1/notes', { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', pinned: i < 4, title: 'Sample ' + i, content: { format: 'markdown', value: 'Paper and ink samples. '.repeat(30) } } })
    expect(response.ok()).toBe(true)
  }
  for (let i = 0; i < 16; i++) await seed(i)
  await expect(page.locator('.note-card')).toHaveCount(16)
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const before = await page.evaluate(() => window.scrollY)
  expect(before).toBeGreaterThan(600)
  await seed(16)
  await expect(page.locator('.note-card')).toHaveCount(17)
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThanOrEqual(before - 10)
})
