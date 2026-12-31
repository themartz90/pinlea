import { expect, test, type Page } from '@playwright/test'
import { openLabelsDialog, openPopover, ensureQuickCaptureExpanded } from './ux1-helpers'
import type { OutboxOperation } from '../src/local'

const password = 'synthetic-r3-browser-password'
test.beforeEach(async ({ request }) => { expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).ok()).toBe(true) })

async function signIn(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back|Notes/ })).toBeVisible()
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('R3 fixture')
    await page.getByLabel('Username').fill('r3-fixture')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else if (await page.getByRole('heading', { name: 'Welcome back' }).isVisible()) {
    await page.getByLabel('Username').fill('r3-fixture')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

async function capture(page: Page, title: string, body: string) {
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note text').fill(body)
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
}

async function outbox(page: Page) {
  return page.evaluate(async () => {
    const user = JSON.parse(localStorage.getItem('openkeep-current-user')!)
    const db = await new Promise<IDBDatabase>((resolve) => { const request = indexedDB.open(`openkeep-account-${user.id}`); request.onsuccess = () => resolve(request.result) })
    const rows = await new Promise<OutboxOperation[]>((resolve) => {
      const request = db.transaction('outbox').objectStore('outbox').getAll()
      request.onsuccess = () => resolve(request.result)
    })
    db.close()
    return rows
  })
}


async function localContains(page: Page, text: string) {
  await expect.poll(() => page.evaluate(async (expected) => {
    const path = '/src/local.ts'; const { openAccountDatabase } = await import(path)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const rows = [...await db.notes.toArray(), ...await db.drafts.toArray()]; db.close()
    return JSON.stringify(rows).includes(expected)
  }, text)).toBe(true)
}

for (const theme of ['light', 'dark'] as const) test(`round 3 recovery copy is usable in ${theme} theme`, async ({ page }, testInfo) => {
  await page.setViewportSize(theme === 'light' ? { width: 1280, height: 900 } : { width: 390, height: 844 })
  await signIn(page)
  await capture(page, 'Recovery source', 'Server stays intact')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await openPopover(page, 'View options')
  await page.getByRole('button', { name: `${theme === 'dark' ? 'Dark' : 'Light'} theme`, exact: true }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
  await page.locator('summary[aria-label="View options"]').click()
  await page.evaluate(async () => {
    const localPath = '/src/local.ts'; const recoveryPath = '/src/queueRecovery.ts'
    const { openAccountDatabase } = await import(localPath); const { queueRecoveryDraft } = await import(recoveryPath)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const note = (await db.notes.toArray())[0]!
    await db.drafts.put(queueRecoveryDraft({ accountId: db.accountId, epoch: (await db.meta.get('sync'))!.epoch, operationId: crypto.randomUUID(), noteId: note.id,
      kind: 'update', payload: { title: 'Recovered later edit', pinned: true, content: { format: 'markdown', value: 'Exact recovered body  \n' } }, baseRevision: note.revision,
      queuedAt: note.updatedAt, queueOrder: 1, status: 'pending', dispatched: false }, note, 'Review this preserved edit and save it as a copy.'))
    db.close()
  })
  await page.getByRole('button', { name: 'Review preserved edit: Recovered later edit', exact: true }).click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue('Exact recovered body  \n')
  await page.getByLabel('Note title', { exact: true }).fill('Reviewed recovery copy')
  await expect(page.getByText('Draft saved on this device.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await page.getByRole('button', { name: 'Review preserved edit: Reviewed recovery copy', exact: true }).click()
  await expect(page.getByText('Review this preserved edit and save it as a copy.', { exact: true })).toBeVisible()
  const button = page.getByRole('button', { name: 'Save recovery as a copy', exact: true })
  await button.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath(`recovery-${theme}.png`), fullPage: true })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await button.focus(); await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const notes = (await (await page.request.get('/api/v1/search?q=Reviewed%20recovery%20copy')).json()).notes
  expect(notes).toHaveLength(1)
  expect(notes[0]).toMatchObject({ title: 'Reviewed recovery copy', plainText: 'Exact recovered body', pinned: true })
  const original = (await (await page.request.get('/api/v1/search?q=Recovery%20source')).json()).notes
  expect(original[0]).toMatchObject({ title: 'Recovery source', plainText: 'Server stays intact', revision: 1 })
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Reviewed recovery copy' })).toBeVisible()
})

test('recovers automatic capture after abrupt page closure', async ({ page, context }) => {
  await signIn(page)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Automatic capture')
  await page.getByLabel('New note text').fill('Exact captured content čaj')
  await localContains(page, 'Exact captured content čaj')
  await page.close({ runBeforeUnload: false })
  const reopened = await context.newPage(); await reopened.goto('/')
  await expect(reopened.locator('.note-card').filter({ hasText: 'Automatic capture' })).toContainText('Exact captured content čaj')
})


test('round 4 explicitly copies an aged recovery through the real API', async ({ page }) => {
  await signIn(page)
  await capture(page, 'Aged recovery original', 'Original stays intact')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.evaluate(async () => {
    const localPath = '/src/local.ts'; const recoveryPath = '/src/queueRecovery.ts'
    const { openAccountDatabase } = await import(localPath); const { queueRecoveryDraft } = await import(recoveryPath)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const note = (await db.notes.toArray())[0]!
    await db.drafts.put(queueRecoveryDraft({ accountId: db.accountId, epoch: (await db.meta.get('sync'))!.epoch, operationId: crypto.randomUUID(), noteId: note.id,
      kind: 'update', payload: { title: 'Aged recovery copy', content: { format: 'markdown', value: 'Recovered after forty days' } }, baseRevision: note.revision,
      queuedAt: new Date(Date.now() - 40 * 86400_000).toISOString(), queueOrder: 1, status: 'rejected', dispatched: true }, note, 'Review the retained request.'))
    db.close()
  })
  await page.getByRole('button', { name: 'Review preserved edit: Aged recovery copy', exact: true }).click()
  const decidedAt = Date.now()
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/notes')
  await page.getByRole('button', { name: 'Save recovery as a copy', exact: true }).click()
  const response = await created
  expect(response.status()).toBe(201)
  expect(Date.parse((await response.request().headerValue('operation-queued-at'))!)).toBeGreaterThan(decidedAt - 5000)
  const copy = await response.json()
  expect(copy).toMatchObject({ title: 'Aged recovery copy', plainText: 'Recovered after forty days' })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Aged recovery copy' })).toBeVisible()
  const original = (await (await page.request.get('/api/v1/search?q=Aged%20recovery%20original')).json()).notes[0]
  expect(original).toMatchObject({ title: 'Aged recovery original', plainText: 'Original stays intact', revision: 1 })
  expect(await outbox(page)).toHaveLength(0)
})

for (const [name, raw] of [
  ['task', '- [ ] Original task'],
  ['unsupported', '  ### Unsupported heading\r\n<div>literal HTML</div>\n\n- [x] Original task  \n'],
  ['checklist-base', '  - [ ] Historical task  \r\n\n### Exact raw heading\n<div>not rendered</div>  \n']
] as const) test(`round 4 copies original raw conversion through the real API: ${name}`, async ({ page }, testInfo) => {
  await page.setViewportSize(name === 'task' ? { width: 1280, height: 900 } : { width: 390, height: 844 })
  await signIn(page)
  await capture(page, 'Corrected original', 'Original text base')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const base = (await (await page.request.get('/api/v1/search?q=Corrected%20original')).json()).notes[0]
  const corrected = await page.request.post(`/api/v1/notes/${base.id}/convert-to-checklist`, { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { source: '- [x] Corrected task' } })
  expect(corrected.ok()).toBe(true)
  const correctedNote = await corrected.json()
  await expect(page.locator('.note-card').filter({ hasText: 'Corrected original' })).toContainText('Corrected task')
  if (name === 'unsupported') {
    await openPopover(page, 'View options')
    await page.getByRole('button', { name: 'Dark theme', exact: true }).click()
    await page.locator('summary[aria-label="View options"]').click()
  }
  await page.evaluate(async ({ base, raw }) => {
    const localPath = '/src/local.ts'; const recoveryPath = '/src/queueRecovery.ts'
    const { openAccountDatabase } = await import(localPath); const { queueRecoveryDraft } = await import(recoveryPath)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    await db.drafts.put(queueRecoveryDraft({ accountId: db.accountId, epoch: (await db.meta.get('sync'))!.epoch, operationId: crypto.randomUUID(), noteId: base.id,
      kind: 'convert', payload: { source: raw, metadata: { title: 'Original raw conversion' } }, baseRevision: base.revision,
      queuedAt: new Date(Date.now() - 40 * 86400_000).toISOString(), queueOrder: 1, status: 'rejected', dispatched: true }, base, 'Raw source from the rejected conversion.'))
    db.close()
  }, { base: name === 'checklist-base' ? { ...correctedNote, revision: 0 } : base, raw })
  await page.getByRole('button', { name: 'Review preserved edit: Original raw conversion', exact: true }).click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue(raw.replace(/\r\n/g, '\n'))
  if (name === 'checklist-base') {
    await expect(page.getByLabel('Item 1', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Save note', exact: true })).toHaveCount(0)
    await expect(page.locator('details.editor-more button').filter({ hasText: 'Convert to checklist' })).toHaveCount(0)
  }
  // Textareas normalize CRLF on editing. An untouched recovery must retain the stored source.
  const copyAction = page.getByRole('button', { name: 'Save raw source as a text note', exact: true })
  await expect(copyAction).toBeVisible()
  await expect(page.getByText('The copy keeps the source exactly as text, without applying Markdown formatting.', { exact: true })).toBeVisible()
  await copyAction.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath(`raw-source-${name}.png`), fullPage: true })
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/notes')
  await copyAction.focus(); await page.keyboard.press('Enter')
  const response = await created
  expect(response.status()).toBe(201)
  const copy = await response.json()
  expect(copy).toMatchObject({ type: 'text', title: 'Original raw conversion', checklist: null })
  expect(response.request().postDataJSON()).toMatchObject({ type: 'text', content: { format: 'json' } })
  expect(response.request().postDataJSON()).not.toHaveProperty('checklist')
  expect(copy.document.document.content[0]).toMatchObject({ type: 'codeBlock', content: [{ type: 'text', text: raw }] })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect(await outbox(page)).toHaveLength(0)
  await page.reload()
  await page.locator('.note-card').filter({ hasText: 'Original raw conversion' }).locator('.note-open').click()
  expect(await page.locator('.ProseMirror pre code').textContent()).toBe(raw)
  const original = await (await page.request.get(`/api/v1/notes/${base.id}`)).json()
  expect(original).toMatchObject({ title: 'Corrected original', type: 'checklist', revision: 2, checklist: [{ text: 'Corrected task', checked: true }] })
})

test('round 5 ordinary checklist recovery stays a checklist when copied', async ({ page }) => {
  await signIn(page)
  await capture(page, 'Checklist original', 'Text base')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const base = (await (await page.request.get('/api/v1/search?q=Checklist%20original')).json()).notes[0]
  const converted = await page.request.post(`/api/v1/notes/${base.id}/convert-to-checklist`, { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { source: '- [x] Original checklist task' } })
  expect(converted.ok()).toBe(true)
  const checklist = await converted.json()
  await page.evaluate(async (note) => {
    const localPath = '/src/local.ts'; const recoveryPath = '/src/queueRecovery.ts'
    const { openAccountDatabase } = await import(localPath); const { queueRecoveryDraft } = await import(recoveryPath)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    await db.drafts.put(queueRecoveryDraft({ accountId: db.accountId, epoch: (await db.meta.get('sync'))!.epoch, operationId: crypto.randomUUID(), noteId: note.id,
      kind: 'update', payload: { title: 'Recovered checklist copy', checklist: [{ ...note.checklist[0], text: 'Recovered checklist task', checked: false }] }, baseRevision: note.revision,
      queuedAt: note.updatedAt, queueOrder: 1, status: 'pending', dispatched: false }, note, 'Review the recovered checklist.'))
    db.close()
  }, checklist)
  await page.getByRole('button', { name: 'Review preserved edit: Recovered checklist copy', exact: true }).click()
  await expect(page.getByLabel('Item 1', { exact: true })).toHaveValue('Recovered checklist task')
  await expect(page.getByLabel('Markdown source editor')).toHaveCount(0)
  await openPopover(page, 'More note actions')
  await expect(page.getByRole('button', { name: 'Convert to text' })).toBeDisabled()
  await expect(page.getByText('Save a copy to convert the recovered checklist to text.')).toBeVisible()
  await page.keyboard.press('Escape')
  const created = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/notes')
  await page.getByRole('button', { name: 'Save recovery as a copy', exact: true }).click()
  const response = await created
  expect(response.status()).toBe(201)
  expect(response.request().postDataJSON()).not.toHaveProperty('content')
  const copy = await response.json()
  expect(copy).toMatchObject({ type: 'checklist', title: 'Recovered checklist copy', checklist: [{ text: 'Recovered checklist task', checked: false }] })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Recovered checklist copy' })).toContainText('Recovered checklist task')
  expect(await (await page.request.get(`/api/v1/notes/${base.id}`)).json()).toMatchObject({ type: 'checklist', revision: 2, checklist: [{ text: 'Original checklist task', checked: true }] })
})

test('keeps edited title, color and background when converting the raw editor source', async ({ page }) => {
  await signIn(page)
  await capture(page, 'Metadata conversion base', 'Original text')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Metadata conversion base' }).locator('.note-open').click()
  await page.getByLabel('Note title', { exact: true }).fill('Metadata after conversion')
  await openPopover(page, 'Color and background')
  await page.getByRole('button', { name: 'Color Mint', exact: true }).click()
  await page.getByRole('button', { name: 'Subtle dots', exact: true }).click()
  await page.locator('summary[aria-label="Color and background"]').click()
  await page.getByRole('button', { name: 'Markdown source', exact: true }).click()
  await page.getByLabel('Markdown source editor').fill('- [ ] Metadata task')
  await openPopover(page, 'More note actions')
  await page.getByRole('button', { name: 'Convert to checklist', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await (await page.request.get('/api/v1/search?q=Metadata%20after%20conversion')).json()).notes[0]?.type).toBe('checklist')
  const notes = (await (await page.request.get('/api/v1/search?q=Metadata%20after%20conversion')).json()).notes
  expect(notes[0]).toMatchObject({ title: 'Metadata after conversion', color: 'mint', background: 'dots', type: 'checklist' })
})

test('persists an erased automatic capture without resurrecting its text', async ({ page }) => {
  await signIn(page); await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note text').fill('Capture that will be erased')
  const card = page.locator('.note-card')
  await expect(card).toContainText('Capture that will be erased')
  await page.getByLabel('New note text').fill('')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.getByRole('region', { name: 'New note', exact: true })).toHaveCount(0)
  await page.reload(); await ensureQuickCaptureExpanded(page)
  await expect(page.getByLabel('New note text')).toHaveText('')
  await expect(card).toContainText('Empty note')
})


test('keeps the next capture independent after finishing an automatic capture', async ({ page }) => {
  await signIn(page); await capture(page, 'First capture', 'First text')
  await capture(page, 'Second capture', 'Independent next capture')
  await expect(page.locator('.note-card')).toHaveCount(2)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Second capture' })).toContainText('Independent next capture')
  await expect(page.locator('.note-card').filter({ hasText: 'First capture' })).toContainText('First text')
})


test('finishing one capture does not consume another tab capture', async ({ page, context }) => {
  await signIn(page); await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('First tab capture')
  await page.getByLabel('New note text').fill('Original capture')
  await localContains(page, 'Original capture')
  const second = await context.newPage(); await second.goto('/'); await ensureQuickCaptureExpanded(second)
  await second.getByLabel('New note title').fill('Second tab capture')
  await second.getByLabel('New note text').fill('Newer tab content')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await second.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(second.locator('.note-card').filter({ hasText: 'Second tab capture' })).toContainText('Newer tab content')
  await expect(second.locator('.note-card').filter({ hasText: 'First tab capture' })).toContainText('Original capture')
})


test('submits a recovered capture once while distinct recovered proposals survive', async ({ page, context }) => {
  await signIn(page); await ensureQuickCaptureExpanded(page)
  await page.locator('.quick-capture').getByRole('button', { name: 'Markdown source', exact: true }).click()
  await page.getByLabel('New note text').fill('<div>invalid preserved capture</div>')
  await page.getByLabel('New note title').fill('Same recovered capture')
  await expect(page.getByRole('alert')).toBeVisible()
  const second = await context.newPage(); await second.goto('/')
  const third = await context.newPage(); await third.goto('/')
  for (const tab of [second, third]) await expect(tab.getByLabel('New note text')).toHaveValue('<div>invalid preserved capture</div>')
  await page.getByLabel('New note text').fill('Shared original')
  await second.getByLabel('New note text').fill('Shared original')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await second.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect((await (await page.request.get('/api/v1/search?q=Same%20recovered%20capture')).json()).notes).toHaveLength(1)
  await third.getByLabel('New note text').fill('Distinct recovered proposal')
  await third.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect.poll(async () => (await (await page.request.get('/api/v1/search?q=Same%20recovered%20capture')).json()).notes.map((note: { plainText: string }) => note.plainText).sort()).toEqual(['Distinct recovered proposal', 'Shared original'])
})


test('recovers rich, invalid Markdown and checklist edits automatically', async ({ page }) => {
  await signIn(page); await capture(page, 'Recoverable editor', 'Server base')
  const card = page.locator('.note-card').filter({ hasText: 'Recoverable editor' })
  await card.locator('.note-open').click(); await page.locator('.ProseMirror').fill('Rich local text čaj')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click(); await page.reload()
  await card.locator('.note-open').click(); await expect(page.locator('.ProseMirror')).toHaveText('Rich local text čaj')
  await page.getByRole('button', { name: 'Markdown source', exact: true }).click()
  const invalid = '### Unsupported\n<script>exact raw source</script>\n'
  await page.getByLabel('Markdown source editor').fill(invalid)
  await expect(page.getByRole('alert')).toContainText('preserved on this device')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click(); await page.reload()
  await page.getByRole('button', { name: 'Review preserved edit: Recoverable editor', exact: true }).click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue(invalid)
  await page.getByLabel('Markdown source editor').fill('- [ ] Original task\n  - [x] Child task')
  await openPopover(page, 'More note actions'); await page.getByRole('button', { name: 'Convert to checklist', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0); await expect(page.locator('.sync-status')).toHaveText('Synced')
  await card.locator('.note-open').click(); await page.getByLabel('Item 1', { exact: true }).fill('Changed automatically')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click(); await page.reload()
  await card.locator('.note-open').click(); await expect(page.getByLabel('Item 1', { exact: true })).toHaveValue('Changed automatically')
})


test('freezes an uncertain create and later edit across reload while an independent note progresses', async ({ page }) => {
  await signIn(page)
  const title = 'Uncertain R3 create'
  let release = false
  let committed = false
  await page.route('**/api/v1/notes', async (route) => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON().title !== title) return route.continue()
    if (!committed) { await route.fetch(); committed = true; return route.abort() }
    if (!release) return route.abort()
    return route.continue()
  })
  await capture(page, title, 'Original committed text')
  await expect.poll(() => committed).toBe(true)
  await expect.poll(async () => (await outbox(page)).length).toBe(1)
  const original = (await outbox(page))[0]!
  await page.locator('.note-card').filter({ hasText: title }).locator('.note-open').click()
  await page.locator('.ProseMirror').fill('Later exact edit')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const pending = await outbox(page)
  expect(pending.find((operation) => operation.operationId === original.operationId)?.payload).toEqual(original.payload)
  expect(pending.filter((operation) => operation.noteId === original.noteId)).toHaveLength(2)
  await capture(page, 'Independent R3 note', 'Can sync while another receipt is uncertain')
  await expect.poll(async () => (await (await page.request.get('/api/v1/search?q=Independent%20R3%20note')).json()).notes.length).toBe(1)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: title })).toContainText('Later exact edit')
  release = true
  // Automatic retry may finish and remove the button before this click.
  await page.getByRole('button', { name: /^(Retry sync|Sync now)$/ }).first().click({ timeout: 1000 }).catch(() => {})
  await expect.poll(async () => (await outbox(page)).length).toBe(0)
  const results = (await (await page.request.get('/api/v1/search?q=Uncertain%20R3%20create')).json()).notes
  expect(results).toHaveLength(1)
  expect(results[0].plainText).toBe('Later exact edit')
  expect(results[0].revision).toBe(2)
})

test('moves the middle of each pin section offline and converges in a second profile', async ({ page, context, browser }) => {
  await signIn(page)
  for (const pinned of [true, false]) for (const title of ['A', 'B', 'C', 'D']) {
    const response = await page.request.post('/api/v1/notes', { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title: `${pinned ? 'Pinned' : 'Other'} ${title}`, pinned, content: { format: 'markdown', value: title } } })
    expect(response.status()).toBe(201)
  }
  await page.reload()
  await page.getByLabel('Sort notes').selectOption('manual')
  await expect(page.locator('.note-card')).toHaveCount(8)
  await context.setOffline(true)
  for (const prefix of ['Pinned', 'Other']) {
    await page.locator('.note-card').filter({ hasText: `${prefix} D` }).locator('.note-open').press('Alt+ArrowUp')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.note-card .card-title')).toHaveText(['Pinned A', 'Pinned B', 'Pinned D', 'Pinned C', 'Other A', 'Other B', ...(prefix === 'Other' ? ['Other D', 'Other C'] : ['Other C', 'Other D'])])
  }
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const remoteContext = await browser.newContext()
  const remote = await remoteContext.newPage()
  await signIn(remote)
  await expect(remote.locator('.note-card .card-title')).toHaveText(['Pinned A', 'Pinned B', 'Pinned D', 'Pinned C', 'Other A', 'Other B', 'Other D', 'Other C'])
  await remoteContext.close()
})

test('keeps automatic edits isolated when the session switches accounts', async ({ page }) => {
  await signIn(page)
  await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }))
  await capture(page, 'Account A note', 'Private pending text A')
  expect(await outbox(page)).toHaveLength(1)
  expect((await page.request.post('http://127.0.0.1:3000/test/create-account', { headers: { origin: 'http://127.0.0.1:5173' } })).ok()).toBe(true)
  const login = (username: string, secret: string) => page.request.post('/api/v1/auth/login', { headers: { origin: 'http://127.0.0.1:5173' }, data: { username, password: secret } })
  expect((await login('other', 'synthetic-other-password')).ok()).toBe(true)
  await page.reload(); await ensureQuickCaptureExpanded(page)
  await expect(page.getByLabel('New note title')).toHaveValue('')
  await expect(page.getByText('Private pending text A', { exact: true })).toHaveCount(0)
  await page.getByLabel('New note title').fill('Account B note')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect((await (await page.request.get('/api/v1/notes')).json()).notes.map((note: { title: string }) => note.title)).toEqual(['Account B note'])
  expect((await login('r3-fixture', password)).ok()).toBe(true)
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Account A note' })).toContainText('Private pending text A')
  await expect(page.locator('.note-card').filter({ hasText: 'Account B note' })).toHaveCount(0)
})


test('surfaces a draft storage error and preserves typing for retry', async ({ page }) => {
  await signIn(page)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    Object.assign(window, { restoreDraftStorage: () => { IDBObjectStore.prototype.put = put } })
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'drafts') throw new DOMException('Synthetic quota', 'QuotaExceededError')
      return put.apply(this, args)
    }
  })
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Keep open until retried')
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note text').fill('Still present after storage failure')
  await expect(page.getByRole('alert')).toContainText('Synthetic quota')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.getByLabel('New note text')).toHaveText('Still present after storage failure')
  expect(await outbox(page)).toHaveLength(0)
  expect(await page.evaluate(() => { const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented })).toBe(true)
  await page.evaluate(() => (window as unknown as { restoreDraftStorage: () => void }).restoreDraftStorage())
  await page.getByRole('button', { name: 'Retry saving', exact: true }).click()
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Keep open until retried' })).toContainText('Still present after storage failure')
})

test('preserves separate proposals when two open tabs edit the same note', async ({ page, context }) => {
  await signIn(page); await capture(page, 'Two open versions', 'Base')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const second = await context.newPage(); await second.goto('/')
  for (const tab of [page, second]) await tab.locator('.note-card').filter({ hasText: 'Two open versions' }).locator('.note-open').click()
  await localContains(page, 'Two open versions')
  await context.setOffline(true)
  await page.locator('.ProseMirror').fill('First tab version'); await localContains(page, 'First tab version')
  await second.locator('.ProseMirror').fill('Second tab version')
  await expect(second.getByRole('alert')).toContainText('preserved')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await second.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.locator('.note-card')).toContainText('First tab version')
  await page.getByRole('button', { name: 'Review preserved edit: Two open versions', exact: true }).click()
  await expect(page.locator('.ProseMirror')).toHaveText('Second tab version')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await context.setOffline(false)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect((await (await page.request.get('/api/v1/notes')).json()).notes[0].plainText).toBe('First tab version')
})


test('removes a deleted label from an unsent edit without replacing its text', async ({ page }) => {
  await signIn(page)
  const headers = { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID() }
  const label = await (await page.request.post('/api/v1/labels', { headers, data: { name: 'Pending label' } })).json()
  const note = await (await page.request.post('/api/v1/notes', { headers: { ...headers, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title: 'Queued labeled edit', labelIds: [label.id], content: { format: 'markdown', value: 'Base' } } })).json()
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Queued labeled edit' })).toBeVisible()
  await page.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }))
  await page.locator('.note-card').filter({ hasText: 'Queued labeled edit' }).locator('.note-open').click()
  await page.locator('.ProseMirror').fill('Queued text survives label removal')
  await page.getByRole('button', { name: 'Close editor' }).click()
  expect((await outbox(page))[0]?.dispatched).not.toBe(true)
  page.on('dialog', (dialog) => dialog.accept())
  const labels = await openLabelsDialog(page)
  await labels.getByRole('button', { name: 'Delete Pending label', exact: true }).click()
  await expect(labels.getByRole('button', { name: 'Delete Pending label', exact: true })).toHaveCount(0)
  await labels.getByRole('button', { name: 'Close labels' }).click()
  expect((await outbox(page))[0]?.payload).toMatchObject({ labelIds: [] })
  await page.evaluate(() => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); window.dispatchEvent(new Event('online')) })
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const remote = await (await page.request.get(`/api/v1/notes/${note.id}`)).json()
  expect(remote).toMatchObject({ plainText: 'Queued text survives label removal', labelIds: [] })
})

test('fences an automatic edit created before restore until it is explicitly recovered as a copy', async ({ page, context }) => {
  await signIn(page); await capture(page, 'Draft before restore', 'Committed base')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await context.setOffline(true)
  await page.locator('.note-card').filter({ hasText: 'Draft before restore' }).locator('.note-open').click()
  await page.locator('.ProseMirror').fill('Draft from the previous lineage')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  expect(await outbox(page)).toHaveLength(1)
  expect((await page.request.post('http://127.0.0.1:3000/test/rotate-epoch', { headers: { origin: 'http://127.0.0.1:5173' } })).ok()).toBe(true)
  await context.setOffline(false)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  const remote = (await (await page.request.get('/api/v1/search?q=Draft%20before%20restore')).json()).notes
  expect(remote).toHaveLength(1); expect(remote[0].plainText).toBe('Committed base')
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Draft from the previous lineage')
  await page.getByRole('button', { name: 'Keep local as a copy' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.note-card').filter({ hasText: 'Draft before restore (conflict copy)' })).toContainText('Draft from the previous lineage')
})


test('binds a clean open editor to its original lineage before its first keystroke', async ({ page }) => {
  await signIn(page)
  await capture(page, 'Clean editor base', 'Original before restore')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card').filter({ hasText: 'Clean editor base' })
  const id = await card.getAttribute('data-note-id')
  await card.click()
  expect((await page.request.post('http://127.0.0.1:3000/test/restore-equal-revision-note', { headers: { origin: 'http://127.0.0.1:5173' }, data: { id } })).ok()).toBe(true)
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/local.ts'; const { openAccountDatabase } = await import(path)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const epoch = (await db.meta.get('sync'))?.epoch; db.close(); return typeof epoch
  })).toBe('string')
  await expect(page.locator('.ProseMirror')).toHaveText('Original before restore')
  await page.locator('.ProseMirror').fill('First typing after restore')
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.conflict-banner')).toBeVisible()
  expect((await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Restored different base')
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('First typing after restore')
})

test('closing a stale editor does not discard a newer tab automatic edit', async ({ page, context }) => {
  await signIn(page); await capture(page, 'Concurrent close editor', 'Server base')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card').filter({ hasText: 'Concurrent close editor' })
  await card.locator('.note-open').click()
  const second = await context.newPage(); await second.goto('/')
  await second.locator('.note-card .note-open').click()
  await second.locator('.ProseMirror').fill('Latest owned by second tab')
  await second.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(second.locator('.sync-status')).toHaveText('Synced')
  await expect(page.locator('.ProseMirror')).toHaveText('Server base')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await card.locator('.note-open').click()
  await expect(page.locator('.ProseMirror')).toHaveText('Latest owned by second tab')
})


test('checks the original open editor revision when another client committed a later edit', async ({ page, context }) => {
  await signIn(page); await capture(page, 'Draft base revision', 'Original')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card').filter({ hasText: 'Draft base revision' }); const id = await card.getAttribute('data-note-id')
  await card.locator('.note-open').click(); await context.setOffline(true)
  await page.locator('.ProseMirror').fill('Pending local version')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  const changed = await page.request.patch(`/api/v1/notes/${id}`, { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { content: { format: 'markdown', value: 'Other client version' } } })
  expect(changed.ok()).toBe(true)
  await context.setOffline(false)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Pending local version')
  await expect(page.locator('.conflict-view')).toContainText('Other client version')
  expect((await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Other client version')
})
