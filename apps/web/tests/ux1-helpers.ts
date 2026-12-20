import { expect, type Page } from '@playwright/test'

export async function fillCaptureChecklist(page: Page, text: string) {
  const capture = page.locator('.quick-capture')
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    if (index) await capture.getByRole('button', { name: 'Add item', exact: true }).click()
    await capture.getByLabel(`Item ${index + 1}`, { exact: true }).fill(lines[index]!)
  }
}

/** Open the collapsed capture form when a test is about to enter a new note. */
export async function ensureQuickCaptureExpanded(page: Page) {
  const title = page.getByLabel('New note title')
  await expect.poll(() => page.locator('.quick-capture').evaluate((form) => { const input = form.querySelector<HTMLInputElement>('input[aria-label="New note title"]'); return !input || !input.disabled })).toBe(true)
  if (!(await title.isVisible())) {
    await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  }
}

/** Expand a details-based control group before interacting with its contents. */
export async function openPopover(page: Page, summaryLabel: string) {
  const summary = page.locator('details > summary').filter({ hasText: summaryLabel }).or(page.locator(`details > summary[aria-label="${summaryLabel}"]`))
  const details = summary.locator('xpath=..')
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await summary.click()
  }
}

export async function openLabelsDialog(page: Page) {
  await page.getByRole('button', { name: 'Edit labels', exact: true }).click()
  return page.getByRole('dialog', { name: 'Edit labels' })
}

export async function hoverCard(page: Page, title: string) {
  await page.locator('.note-card').filter({ hasText: title }).hover()
}

export async function navigateTo(page: Page, name: 'Notes' | 'Settings' | 'Reminders' | 'Archive' | 'Trash') {
  const sidebar = page.locator('.workspace > .sidebar')
  await expect(page.getByRole('button', { name: 'Open navigation', exact: true })).toBeVisible()
  if (await sidebar.isVisible()) await sidebar.getByRole('button', { name, exact: true }).click()
  else {
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click()
    await page.getByRole('dialog', { name: 'Navigation', exact: true }).getByRole('button', { name, exact: true }).click()
  }
}
