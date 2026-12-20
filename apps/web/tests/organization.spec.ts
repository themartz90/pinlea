import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, openLabelsDialog, openPopover } from './ux1-helpers'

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

test('creates, assigns, renames, filters, searches offline, and deletes labels', async ({ page, context }) => {
  await signIn(page)
  const labelsDialog = await openLabelsDialog(page)
  await labelsDialog.getByLabel('New label', { exact: true }).fill('Práce')
  await page.getByRole('button', { name: 'Add label' }).click()
  await labelsDialog.getByRole('button', { name: 'Close labels' }).click()
  await expect(page.getByRole('button', { name: 'Práce', exact: true })).toBeVisible()

  await ensureQuickCaptureExpanded(page)

  await page.getByLabel('New note title').fill('Organized note')
  await page.getByLabel('New note text').fill('Příliš žluťoučký kůň')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Organized note' }).locator('.note-open').click()
  await openPopover(page, 'Edit note labels')
  await page.getByRole('dialog').getByRole('checkbox', { name: 'Práce', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: 'Práce', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Organized note' })).toBeVisible()
  const labelId = await page.getByRole('button', { name: 'Práce', exact: true }).getAttribute('data-label-id')
  await expect.poll(async () => {
    const response = await page.request.get('/api/v1/search?q=Příliš&labelId=' + labelId)
    expect(response.status()).toBe(200)
    return (await response.json()).notes.map((note: { title: string }) => note.title)
  }).toContain('Organized note')

  const editLabels = await openLabelsDialog(page)
  await editLabels.getByRole('button', { name: 'Rename Práce', exact: true }).click()
  await editLabels.getByLabel('New name for Práce', { exact: true }).fill('Osobní')
  await editLabels.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editLabels.getByRole('button', { name: 'Osobní', exact: true })).toBeVisible()
  await editLabels.getByRole('button', { name: 'Close labels' }).click()
  await context.setOffline(true)
  await page.getByRole('searchbox', { name: 'Search notes' }).fill('Příliš')
  await expect(page.locator('.note-card').filter({ hasText: 'Organized note' })).toBeVisible()
  await expect(page.getByText('Searching this device’s downloaded notes.')).toBeVisible()
  await context.setOffline(false)

  const deleteLabels = await openLabelsDialog(page)
  page.once('dialog', (dialog) => dialog.accept())
  await deleteLabels.getByRole('button', { name: 'Delete Osobní', exact: true }).click()
  await deleteLabels.getByRole('button', { name: 'Close labels' }).click()
  await expect(page.getByRole('button', { name: 'Osobní', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Clear search', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Organized note' })).toBeVisible()
})

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})
