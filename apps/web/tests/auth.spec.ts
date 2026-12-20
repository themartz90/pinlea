import { expect, test } from '@playwright/test'
import { openPopover } from './ux1-helpers'

test('creates the owner, logs out, and logs in again', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await openPopover(page, 'Account menu')
  await expect(page.locator('.account-popover strong')).toHaveText('Martin')

  await openPopover(page, 'Account menu')

  await page.getByRole('button', { name: 'Log out' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('incorrect-password')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('username or password is incorrect')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})
