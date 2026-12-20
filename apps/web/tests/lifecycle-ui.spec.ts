import { expect, test, type Page } from '@playwright/test'
import { hoverCard, openPopover, ensureQuickCaptureExpanded } from './ux1-helpers'
async function signIn(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back|Notes/ })).toBeVisible()
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('Martin')
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill('correct-horse-battery-staple')
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else if (await page.getByRole('heading', { name: 'Welcome back' }).isVisible()) {
    await page.getByLabel('Username').fill('martin')
    await page.getByLabel('Password').fill('correct-horse-battery-staple')
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

async function createNote(page: Page, title: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill(`${title} content`)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
}

test('bulk archives, trashes, restores, and purges selected notes', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Bulk one')
  await createNote(page, 'Bulk two')
  await hoverCard(page, 'Bulk one')
  await page.getByRole('checkbox', { name: 'Select Bulk one', exact: true }).check()
  await hoverCard(page, 'Bulk two')
  await page.getByRole('checkbox', { name: 'Select Bulk two', exact: true }).check()
  await page.getByRole('toolbar', { name: 'Selected notes' }).getByRole('button', { name: 'Archive selected notes', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(0)
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(2)

  await hoverCard(page, 'Bulk one')
  await page.getByRole('checkbox', { name: 'Select Bulk one', exact: true }).check()
  await hoverCard(page, 'Bulk two')
  await page.getByRole('checkbox', { name: 'Select Bulk two', exact: true }).check()
  await expect(page.getByRole('toolbar', { name: 'Selected notes' })).toContainText('2 selected')
  await page.getByRole('toolbar', { name: 'Selected notes' }).getByRole('button', { name: 'Trash selected notes' }).click()
  await page.getByRole('button', { name: 'Trash', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(2)
  await expect(page.getByText('Deleted notes are permanently removed after 7 days.')).toBeVisible()
  await hoverCard(page, 'Bulk one')
  await page.getByRole('checkbox', { name: 'Select Bulk one', exact: true }).check()
  await page.getByRole('toolbar', { name: 'Selected notes' }).getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(1)
  await hoverCard(page, 'Bulk two')
  await page.getByRole('checkbox', { name: 'Select Bulk two', exact: true }).check()
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('toolbar', { name: 'Selected notes' }).getByRole('button', { name: 'Purge', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Bulk one' })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Bulk two' })).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Bulk one' })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Bulk two' })).toHaveCount(0)
})

test('preserves insertion order for lifecycle operations with identical timestamps', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Queue order')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.clock.install({ time: new Date() })
  await page.evaluate(() => {
    const ids = ['ffffffff-ffff-4fff-8fff-ffffffffffff', '00000000-0000-4000-8000-000000000000']
    let index = 0
    crypto.randomUUID = () => ids[index++ % ids.length]! as ReturnType<typeof crypto.randomUUID>
  })
  await page.context().setOffline(true)
  await page.locator('.note-card').filter({ hasText: 'Queue order' }).locator('.note-open').click()
  await openPopover(page, 'More note actions')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Move to trash' }).click()
  await page.getByRole('button', { name: 'Trash', exact: true }).click()
  await page.locator('.note-card').filter({ hasText: 'Queue order' }).locator('.note-open').click()
  await page.getByRole('button', { name: 'Restore note' }).click()
  await expect(page.locator('.sync-status')).toContainText('2 pending')
  await page.context().setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.conflict-banner')).toHaveCount(0)
  await page.getByRole('button', { name: 'Notes', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Queue order' })).toBeVisible()
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Queue order' })).toBeVisible()
  await expect(page.locator('.conflict-banner')).toHaveCount(0)
})

test('moves a note manually and preserves the order after reload', async ({ page }) => {
  await signIn(page)
  await createNote(page, 'Manual A')
  await createNote(page, 'Manual B')
  await page.getByLabel('Sort notes').selectOption('manual')
  const titles = page.locator('.note-card .card-title')
  const serverOrder = async () => {
    const response = await page.request.get('/api/v1/search?sort=manual')
    expect(response.ok()).toBe(true)
    return (await response.json()).notes.map((note: { title: string }) => note.title)
  }
  await expect.poll(serverOrder).toEqual(['Manual A', 'Manual B'])
  await expect(titles).toHaveText(['Manual A', 'Manual B'])
  await page.locator('.note-card').filter({ hasText: 'Manual B' }).locator('.note-open').press('Alt+ArrowUp')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(titles).toHaveText(['Manual B', 'Manual A'])
  await expect.poll(serverOrder).toEqual(['Manual B', 'Manual A'])
  await page.reload()
  await expect(titles).toHaveText(['Manual B', 'Manual A'])
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})
