import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded } from './ux1-helpers'

test('surfaces local storage quota failure without sending an unsaved note', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back/ })).toBeVisible()
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('Martin')
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else {
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException('Synthetic storage quota failure', 'QuotaExceededError')
    }
  })
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Quota failure')
  await page.getByLabel('New note text').fill('This must not be reported as saved')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.quick-capture').getByRole('alert').filter({ hasText: /quota|space|storage|device/i }).first()).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Quota failure' })).toHaveCount(0)
  await expect(page.getByLabel('New note text')).toHaveText('This must not be reported as saved')
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})
