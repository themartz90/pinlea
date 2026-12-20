import { fillCaptureChecklist } from './ux1-helpers'
import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})

async function signIn(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back/ })).toBeVisible()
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

test.beforeEach(async ({ page }) => {
  await signIn(page)
})

test('creates, edits, recovers invalid source, and reopens a rich text note', async ({ page }) => {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Nákupní seznam')
  await page.locator('.quick-capture').getByRole('button', { name: 'Markdown source', exact: true }).click()
  await page.getByLabel('New note text').fill('# Dnes\n\n**Mléko** 🚀')
  await page.getByRole('button', { name: 'Close capture' }).click()
  const card = page.locator('.note-card').filter({ hasText: 'Nákupní seznam' })
  await expect(card).toBeVisible()
  await card.locator('.note-open').click()

  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('.rich-editor h1')).toHaveText('Dnes')
  await expect(page.locator('.rich-editor strong')).toHaveText('Mléko')
  await page.getByRole('button', { name: 'Markdown source' }).click()
  const source = page.getByLabel('Markdown source editor')
  await expect(source).toHaveValue(/\*\*Mléko\*\*/)
  await source.fill('# Dnes\n\n<script>window.compromised = true</script>')
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Unsupported content')
  await expect(source).toHaveValue(/<script>/)

  await source.fill('# Dnes\n\nMléko a **chléb**')
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Nákupní seznam' })).toBeVisible()
  await page.locator('.note-card').filter({ hasText: 'Nákupní seznam' }).locator('.note-open').click()
  await expect(page.locator('.rich-editor strong')).toHaveText('chléb')
})

test('creates and edits a structured checklist', async ({ page }) => {
  const longItem = 'x'.repeat(5000)
  await page.getByRole('button', { name: 'New checklist', exact: true }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Úkoly')
  await fillCaptureChecklist(page, `Koupit chléb\nZavolat mamince\n${longItem}`)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Úkoly' }).locator('.note-open').click()
  await expect(page.getByRole('textbox', { name: 'Item 1', exact: true })).toHaveValue('Koupit chléb')
  await expect(page.getByRole('textbox', { name: 'Item 3', exact: true })).toHaveValue(longItem)
  await page.getByRole('dialog', { name: 'Edit checklist' }).getByRole('checkbox', { name: 'Check Koupit chléb' }).check()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await page.locator('.note-card').filter({ hasText: 'Úkoly' }).locator('.note-open').click()
  await expect(page.getByRole('dialog', { name: 'Edit checklist' }).getByRole('checkbox', { name: 'Check Koupit chléb' })).toBeChecked()
})

test('converts an exact task-list source draft and preserves pinning/archive behavior', async ({ page }) => {
  await ensureQuickCaptureExpanded(page)
  let releaseCreate!: () => void
  const heldCreate = new Promise<void>(resolve => { releaseCreate = resolve })
  await page.route('**/api/v1/notes', async route => {
    if (route.request().method() === 'POST') await heldCreate
    await route.continue()
  })
  await page.getByLabel('New note title').fill('Konverze')
  await page.getByLabel('New note text').fill('Původní text')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Konverze' }).locator('.note-open').click()
  await page.getByRole('button', { name: 'Markdown source' }).click()
  await page.getByLabel('Markdown source editor').fill('- [ ] Parent\n  - [x] Child')
  await openPopover(page, 'More note actions')
  await page.getByRole('button', { name: 'Convert to checklist' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const card = page.locator('.note-card').filter({ hasText: 'Konverze' })
  await expect(card.locator('.card-checklist').getByRole('checkbox')).toHaveCount(2)
  await card.locator('.note-open').click()
  await expect(page.getByRole('textbox', { name: 'Item 1', exact: true })).toHaveValue('Parent')
  await expect(page.getByRole('textbox', { name: 'Item 2', exact: true })).toHaveValue('Child')
  const itemIds = await page.locator('[data-item-id]').evaluateAll(rows => rows.map(row => row.getAttribute('data-item-id')))
  const conversion = page.waitForResponse(response => response.url().endsWith('/convert-to-checklist'))
  releaseCreate()
  const committed = await conversion
  expect(committed.status()).toBe(200)
  expect((await committed.json()).checklist.map((item: { id: string }) => item.id)).toEqual(itemIds)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await openPopover(page, 'More note actions')
  await page.getByRole('button', { name: 'Pin', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.locator('.section-label').filter({ hasText: 'Pinned' })).toBeVisible()
  await page.locator('.note-card').filter({ hasText: 'Konverze' }).locator('.note-open').click()
  await openPopover(page, 'More note actions')
  await page.getByRole('dialog').getByRole('button', { name: 'Archive', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Konverze' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Konverze' })).toBeVisible()
})

test('keeps automatic edits locally when the server save fails', async ({ page }) => {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Draft protection')
  await page.getByLabel('New note text').fill('Committed text')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Draft protection' }).locator('.note-open').click()
  await page.route('**/api/v1/notes/*', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    await route.fulfill({
      status: 500, contentType: 'application/json',
      body: JSON.stringify({ code: 'TEST_FAILURE', message: 'Synthetic save failure', retryable: true })
    })
  })
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Local draft')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.note-card').filter({ hasText: 'Local draft' })).toBeVisible()
  await expect(page.locator('.sync-message')).toContainText('Changes are safe on this device')
  await page.unroute('**/api/v1/notes/*')
  await page.getByRole('button', { name: 'Retry sync' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Draft protection' }).locator('.note-open').click()
  await expect(page.locator('.rich-editor')).toContainText('Local draft')
})

test('keeps automatic edits when closing the editor and reordering on the board', async ({ page }) => {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('First note')
  await page.getByLabel('New note text').fill('First body')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.getByRole('button', { name: 'Take a note…', exact: true })).toBeVisible()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Second note')
  await page.getByLabel('New note text').fill('Second body')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.getByRole('button', { name: 'Take a note…', exact: true })).toBeVisible()
  await page.locator('.note-card').filter({ hasText: 'First note' }).locator('.note-open').click()
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Unsaved draft')

  await openPopover(page, 'More note actions')
  await expect(page.getByRole('button', { name: 'Move down', exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.locator('.ProseMirror')).toContainText('Unsaved draft')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await page.locator('.note-card').filter({ hasText: 'First note' }).locator('.note-open').press('Alt+ArrowDown')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.note-card').last()).toContainText('First note')
  await expect(page.locator('.note-card').last()).toContainText('Unsaved draft')
})

test('deduplicates quick capture when the committed response is lost', async ({ page }) => {
  expect((await page.request.post('http://127.0.0.1:3000/test/drop-next-note-response', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Only once')
  await page.getByLabel('New note text').fill('Do not duplicate this note')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  const retry = page.getByRole('button', { name: 'Retry sync' })
  if (await retry.isVisible()) await retry.evaluate((button: HTMLButtonElement) => button.click())
  else await page.getByRole('button', { name: 'Sync now' }).evaluate((button: HTMLButtonElement) => button.click())
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Only once' })).toHaveCount(1)
})

test('bootstraps the complete local working set beyond 100 notes', async ({ page }) => {
  const create = async (title: string) => {
    const response = await page.request.post('/api/v1/notes', {
      headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID() },
      data: { type: 'text', title, content: { format: 'markdown', value: title } }
    })
    expect(response.status()).toBe(201)
  }
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const initialCount = await page.locator('.note-card').count()
  await create('Pagination sentinel')
  for (let index = 0; index < 100; index += 1) await create(`Page filler ${index}`)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await expect(page.locator('.note-card')).toHaveCount(100)
  await page.getByRole('button', { name: 'Load more notes', exact: true }).click()
  await expect(page.locator('.note-card')).toHaveCount(initialCount + 101)
  await expect(page.locator('.note-card').filter({ hasText: 'Pagination sentinel' })).toBeVisible()
})
