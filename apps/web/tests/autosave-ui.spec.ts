import { fillCaptureChecklist } from './ux1-helpers'
import { expect, test, type Page } from '@playwright/test'
const password = 'correct-horse-battery-staple'
async function signIn(page: Page, setup = true) {
  await page.goto('/')
  if (setup) await page.getByLabel('Display name').fill('Autosave owner')
  await page.getByLabel('Username').fill('autosave-owner')
  await page.getByLabel('Password').fill(password)
  await page.getByRole('button', { name: setup ? 'Create owner account' : 'Log in', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}
test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: test.info().project.use.baseURL as string } })).ok()).toBe(true)
})
test('closing a capture sends its saved change without waiting for the typing timer', async ({ page }) => {
  await page.clock.install()
  await signIn(page)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.clock.pauseAt(new Date(Date.now() + 30_000))
  const titles = async () => (await (await page.request.get('/api/v1/notes')).json()).notes.map((note: { title: string }) => note.title)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Closed capture')
  await expect(page.locator('.sync-status')).toContainText('1 pending')
  expect(await titles()).toEqual([])
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect.poll(titles).toEqual(['Closed capture'])
  await page.clock.fastForward(1500)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  expect(await titles()).toEqual(['Closed capture'])
})

test('one word is captured once and synced while capture stays open, then later typing updates the same note', async ({ page, browser }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Word')
  await expect(page.getByRole('button', { name: 'Add note', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await (await page.request.get('/api/v1/notes')).json()).notes.map((note: { title: string }) => note.title)).toEqual(['Word'])
  const id = (await (await page.request.get('/api/v1/notes')).json()).notes[0].id
  const second = await browser.newContext(); const other = await second.newPage(); await signIn(other, false)
  await expect(other.locator('.note-card').filter({ hasText: 'Word' })).toBeVisible()
  await page.getByLabel('New note text').fill('Still typing in the capture.')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Still typing in the capture.')
  expect((await (await page.request.get('/api/v1/notes')).json()).notes).toHaveLength(1)
  await expect(page.getByLabel('New note text')).toHaveText('Still typing in the capture.')
  await expect(other.locator('.note-card')).toContainText('Still typing in the capture.')
  await second.close()
})


test('editor syncs while open, keeps input through an in-flight acknowledgement and flushes close immediately after typing', async ({ page, browser }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Open editor')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  const card = page.locator('.note-card').filter({ hasText: 'Open editor' })
  await card.locator('.note-open').click()
  const editor = page.locator('.ProseMirror')
  await expect(page.getByRole('button', { name: 'Save note', exact: true })).toHaveCount(0)
  const second = await browser.newContext(); const other = await second.newPage(); await signIn(other, false)
  const id = (await card.getAttribute('data-note-id'))!
  let release!: () => void; let entered!: () => void
  const arrived = new Promise<void>((resolve) => { entered = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  let first = true
  await page.route('**/api/v1/notes/*', async (route) => {
    if (route.request().method() !== 'PATCH' || !first) { await route.continue(); return }
    first = false; const response = await route.fetch(); entered(); await held; await route.fulfill({ response })
  })
  await editor.fill('First accepted text')
  await arrived
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await editor.press('End'); await editor.pressSequentially(' and later typing')
  await expect(editor).toHaveText('First accepted text and later typing')
  release()
  await expect(other.locator('.note-card')).toContainText('First accepted text and later typing')
  await expect(editor).toHaveText('First accepted text and later typing')
  await editor.press('End'); await editor.pressSequentially(' close now')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('First accepted text and later typing close now')
  await second.close()
})

for (const timing of ['ordinary capture', 'capture before first bootstrap'] as const) test(`replays a surviving journal after reload while the note stays closed: ${timing}`, async ({ page }) => {
  let releaseBootstrap!: () => void, releaseCreate!: () => void, createCommitted!: () => void
  const bootstrap = new Promise<void>(resolve => { releaseBootstrap = resolve })
  const creation = new Promise<void>(resolve => { releaseCreate = resolve })
  const committed = new Promise<void>(resolve => { createCommitted = resolve })
  if (timing === 'capture before first bootstrap') {
    await page.route('**/api/v1/sync/bootstrap', async route => {
      const response = await route.fetch()
      await bootstrap
      await route.fulfill({ response })
    })
    await page.route('**/api/v1/notes', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch()
      createCommitted()
      await creation
      await route.fulfill({ response })
    })
  }
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Journal crash boundary')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  const card = page.locator('.note-card').filter({ hasText: 'Journal crash boundary' })
  if (timing === 'capture before first bootstrap') {
    releaseBootstrap()
    await committed
  }
  await card.locator('.note-open').click()
  await page.evaluate(async () => {
    const path = '/src/sync.ts'; const { SyncManager } = await import(path)
    SyncManager.prototype.save = function () { return new Promise(() => {}) }
  })
  await page.locator('.ProseMirror').fill('Survives before the note transaction')
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/local.ts'; const { openAccountDatabase } = await import(path)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const rows = await db.drafts.toArray(); db.close()
    return rows.some((row: { automatic?: unknown; values: { richDocument?: unknown } }) => row.automatic && JSON.stringify(row.values.richDocument).includes('Survives before the note transaction'))
  })).toBe(true)
  await page.reload()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  try { await expect(card).toContainText('Survives before the note transaction') }
  finally { releaseCreate() }
  await expect.poll(async () => (await (await page.request.get('/api/v1/notes')).json()).notes[0]?.plainText).toBe('Survives before the note transaction')
})


for (const extraEdit of [false, true]) test(`edits a pre-bootstrap checklist while conversion awaits its receipt (prior checklist edit: ${extraEdit})`, async ({ page }) => {
  let releaseBootstrap!: () => void, releaseConversion!: () => void, conversionCommitted!: () => void
  const bootstrap = new Promise<void>(resolve => { releaseBootstrap = resolve })
  const receipt = new Promise<void>(resolve => { releaseConversion = resolve })
  const committed = new Promise<void>(resolve => { conversionCommitted = resolve })
  await page.route('**/api/v1/sync/bootstrap', async route => {
    const response = await route.fetch()
    await bootstrap
    await route.fulfill({ response })
  })
  await page.route('**/convert-to-checklist', async route => {
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    conversionCommitted()
    await receipt
    await route.fulfill({ response })
  })
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Before setup completes')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  const card = page.locator('.note-card')
  const id = await card.getAttribute('data-note-id')
  await card.locator('.note-open').click()
  await page.getByRole('button', { name: 'Markdown source' }).click()
  await page.getByLabel('Markdown source editor').fill('- [ ] Bring paper')
  await page.getByLabel('More note actions', { exact: true }).click()
  await page.getByRole('button', { name: 'Convert to checklist' }).click()
  await expect(card.getByRole('checkbox', { name: 'Check Bring paper' })).toBeVisible()
  if (extraEdit) {
    await card.locator('.note-open').click()
    await page.getByLabel('Note title', { exact: true }).fill('Edited before bootstrap')
    await page.getByRole('button', { name: 'Close editor' }).click()
    await expect(card).toContainText('Edited before bootstrap')
  }
  releaseBootstrap()
  await committed
  try {
    await card.locator('.note-open').click()
    await page.getByLabel('Item 1', { exact: true }).fill('Bring pens')
    await page.getByRole('button', { name: 'Close editor' }).click()
    await expect(card).toContainText('Bring pens')
  } finally { releaseConversion() }
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const stored = await page.request.get(`/api/v1/notes/${id}`)
  expect(stored.ok()).toBe(true)
  expect(await stored.json()).toMatchObject({ title: extraEdit ? 'Edited before bootstrap' : 'Before setup completes',
    type: 'checklist', checklist: [{ text: 'Bring pens' }] })
})

test('coalesces sustained typing, closes by outside click, and autosaves checklist changes', async ({ page }) => {
  await signIn(page)
  let mutations = 0
  page.on('request', (request) => { if (/\/api\/v1\/notes(?:\/[^/]+)?$/.test(request.url()) && ['POST', 'PATCH'].includes(request.method())) mutations += 1 })
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').pressSequentially('Sustained typing with a bounded network queue', { delay: 45 })
  await expect.poll(async () => (await (await page.request.get('/api/v1/notes')).json()).notes[0]?.title).toBe('Sustained typing with a bounded network queue')
  expect(mutations).toBeLessThanOrEqual(4)
  await page.getByRole('heading', { name: 'Notes', exact: true }).click()
  await expect(page.getByLabel('New note title')).toHaveCount(0)
  await page.getByRole('button', { name: 'New checklist', exact: true }).click()
  await page.getByLabel('New note title').fill('Checklist autosave')
  await fillCaptureChecklist(page, 'Milk\nBread')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  const card = page.locator('.note-card').filter({ hasText: 'Checklist autosave' })
  await card.locator('.note-open').click()
  await page.getByLabel('Item 1', { exact: true }).fill('Oat milk')
  await page.getByRole('dialog').getByRole('checkbox', { name: 'Check Bread', exact: true }).check()
  const checklistId = await card.getAttribute('data-note-id')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${checklistId}`)).json()).checklist).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Oat milk' }), expect.objectContaining({ text: 'Bread', checked: true })]))
})

test('preserves invalid Markdown exactly across close and reload, then saves its correction', async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Exact invalid source')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  const card = page.locator('.note-card').filter({ hasText: 'Exact invalid source' })
  await card.locator('.note-open').click()
  await page.getByRole('button', { name: 'Markdown source', exact: true }).click()
  const invalid = '<iframe src="https://example.invalid">raw source</iframe>'
  await page.getByLabel('Markdown source editor').fill(invalid)
  await expect(page.getByRole('alert')).toContainText('preserved on this device')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await page.reload()
  await page.getByRole('button', { name: 'Review preserved edit: Exact invalid source', exact: true }).click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue(invalid)
  await page.getByLabel('Markdown source editor').fill('Corrected exact source')
  await expect.poll(async () => (await (await page.request.get('/api/v1/notes')).json()).notes[0]?.plainText).toBe('Corrected exact source')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('keeps offline edits through reload and reconnect, then permits toolbar trash using the saved base', async ({ page, context }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Offline automatic')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await context.setOffline(true)
  const card = page.locator('.note-card').filter({ hasText: 'Offline automatic' })
  await card.locator('.note-open').click()
  await page.locator('.ProseMirror').fill('Local text closes immediately')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(card).toContainText('Local text closes immediately')
  await context.setOffline(false)
  await page.reload()
  await expect(card).toContainText('Local text closes immediately')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await card.locator('.note-open').click()
  await page.locator('.ProseMirror').fill('More text before trash')
  const more = page.getByLabel('More note actions', { exact: true }); await more.click()
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Move to trash', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.conflict-banner')).toHaveCount(0)
  await expect.poll(async () => (await (await page.request.get('/api/v1/search?state=trashed')).json()).notes[0]?.plainText).toBe('More text before trash')
})


for (const acknowledgement of ['before', 'after'] as const) test(`corrects a rejected conversion when the predecessor acknowledgement arrives ${acknowledgement} queueing`, async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Rejected correction')
  await page.getByLabel('New note text').fill('Original text')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card').filter({ hasText: 'Rejected correction' })
  await card.locator('.note-open').click()
  await page.getByRole('button', { name: 'Markdown source', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  let release!: () => void; let entered!: () => void
  const arrived = new Promise<void>((resolve) => { entered = resolve }); const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/v1/notes/*', async (route) => {
    if (route.request().method() !== 'PATCH' || !route.request().postData()?.includes('Predecessor text')) return route.continue()
    const response = await route.fetch(); entered(); await held; await route.fulfill({ response })
  })
  await page.route('**/api/v1/notes/*/convert-to-checklist', (route) => route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ code: 'INVALID_CONVERSION', message: 'Synthetic conversion rejection', retryable: false }) }))
  await page.getByLabel('Markdown source editor').fill('Predecessor text')
  await arrived
  await page.getByLabel('Markdown source editor').fill('- [ ] First proposal')
  await expect(page.getByRole('alert')).toContainText('preserved on this device')
  if (acknowledgement === 'before') { release(); await expect(page.locator('.sync-status')).toHaveText('Synced') }
  try {
    await page.getByLabel('More note actions', { exact: true }).click()
    await page.getByRole('button', { name: 'Convert to checklist', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  } finally { release() }
  await page.getByRole('button', { name: 'Review preserved edit: Rejected correction', exact: true }).click()
  await expect(page.getByLabel('Markdown source editor')).toHaveValue('- [ ] First proposal')
  await page.getByLabel('Markdown source editor').fill('- [ ] Corrected proposal')
  await page.unroute('**/api/v1/notes/*/convert-to-checklist')
  await page.getByLabel('More note actions', { exact: true }).click()
  await page.getByRole('button', { name: 'Convert to checklist', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const notes = (await (await page.request.get('/api/v1/notes')).json()).notes
  expect(notes).toHaveLength(1)
  expect(await (await page.request.get(`/api/v1/notes/${notes[0].id}`)).json()).toMatchObject({ type: 'checklist', checklist: [expect.objectContaining({ text: 'Corrected proposal' })] })
})

for (const theme of ['light', 'dark']) test(`shows automatic capture and editor in ${theme} theme`, async ({ page }) => {
  await page.setViewportSize(theme === 'dark' ? { width: 390, height: 844 } : { width: 1280, height: 900 })
  await signIn(page)
  await page.getByLabel('View options', { exact: true }).click()
  await page.getByRole('button', { name: theme === 'dark' ? 'Dark theme' : 'Light theme', exact: true }).click()
  await page.getByLabel('View options', { exact: true }).click()
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Notes for Saturday')
  await page.getByLabel('New note text').fill('Pick up bread and coffee before visiting. Exact text saves while this stays open.')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.screenshot({ path: `../../data/ux1-validation/automatic-capture-${theme}.png`, fullPage: true })
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await page.locator('.note-card .note-open').click()
  await page.locator('.ProseMirror').press('ControlOrMeta+End')
  await page.locator('.ProseMirror').pressSequentially(' Bring the shopping bag.')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect(page.getByRole('button', { name: 'Save note', exact: true })).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: `../../data/ux1-validation/automatic-editor-${theme}.png`, fullPage: true })
})


test('does not restore history over locally pending automatic text', async ({ page, context }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('History protects typing')
  await page.getByLabel('New note text').fill('First revision')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card'); const id = await card.getAttribute('data-note-id')
  await card.locator('.note-open').click()
  await page.locator('.ProseMirror').fill('Second revision')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Second revision')
  await page.getByLabel('History and reminders', { exact: true }).click()
  await page.getByRole('button', { name: 'History', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Restore revision 1', exact: true })).toBeVisible()
  await context.setOffline(true)
  await page.locator('.ProseMirror').fill('Pending text must survive')
  await expect(page.getByRole('button', { name: 'Restore revision 1', exact: true })).toBeHidden()
  await page.getByLabel('History and reminders', { exact: true }).click()
  await page.getByRole('button', { name: 'Restore revision 1', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('still waiting to sync')
  await expect(page.locator('.ProseMirror')).toHaveText('Pending text must survive')
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
  expect((await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Second revision')
  await context.setOffline(false)
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('Pending text must survive')
  await page.getByRole('button', { name: 'Restore revision 1', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('First revision')
})


test('autosaves typed text independently of a failed selected image', async ({ page }) => {
  await signIn(page)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Text survives image failure')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const card = page.locator('.note-card'); const id = await card.getAttribute('data-note-id')
  await card.locator('.note-open').click()
  await page.getByLabel('Images, drawing and audio', { exact: true }).click()
  await page.route('**/api/v1/uploads', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'TEST_UPLOAD_FAILURE', message: 'Synthetic image failure', retryable: true }) }))
  const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmVQAAAAASUVORK5CYII=', 'base64')
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer })
  await expect(page.getByRole('button', { name: 'Retry selected image', exact: true })).toBeVisible()
  await page.locator('.ProseMirror').fill('This text reaches the server while the file still needs attention')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${id}`)).json()).plainText).toBe('This text reaches the server while the file still needs attention')
  await expect(page.getByRole('button', { name: 'Retry selected image', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect((await (await page.request.get(`/api/v1/notes/${id}`)).json()).attachmentIds).toEqual([])
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Discard selected image', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})


test('waits for the first server acknowledgement before enabling reminders while text stays editable', async ({ page }) => {
  await signIn(page)
  const reminderTime = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10) + 'T09:00'
  let release!: () => void; let entered!: () => void
  const waiting = new Promise<void>((resolve) => { entered = resolve }); const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/v1/notes', async (route) => { if (route.request().method() !== 'POST') return route.continue(); entered(); await held; await route.continue() })
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Reminder admission')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await waiting
  try {
    await page.locator('.note-card .note-open').click()
    await page.getByLabel('History and reminders', { exact: true }).click()
    await page.getByLabel('Reminder date and time').fill(reminderTime)
    await expect(page.getByRole('button', { name: 'Set reminder', exact: true })).toBeDisabled()
    await expect(page.getByText('Reminders become available after this note syncs.', { exact: true })).toBeVisible()
    await page.locator('.ProseMirror').fill('Text keeps saving locally during the delayed create')
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
    await expect(page.getByLabel('Reminder date and time')).toBeHidden()
    await page.getByLabel('History and reminders', { exact: true }).click()
    await expect(page.getByLabel('Reminder date and time')).toHaveValue(reminderTime)
  } finally { release() }
  await expect(page.getByRole('button', { name: 'Set reminder', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Set reminder', exact: true }).click()
  await expect(page.locator('.reminder-controls')).toContainText('scheduled')
  await expect(page.locator('.ProseMirror')).toHaveText('Text keeps saving locally during the delayed create')
})


test('enables reminders after another tab commits a pending create without adopting its editing base', async ({ page, context }) => {
  await signIn(page)
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Take a note…', exact: true }).click()
  await page.getByLabel('New note title').fill('Shared pending create')
  await page.getByLabel('New note text').fill('Original open editor text')
  await page.getByRole('button', { name: 'Close capture', exact: true }).click()
  await page.locator('.note-card .note-open').click()
  await page.getByLabel('History and reminders', { exact: true }).click()
  await page.getByRole('button', { name: 'Tomorrow 9:00', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Set reminder', exact: true })).toBeDisabled()
  // Load the development shell online while keeping the account's mutations queued.
  await page.route('**/api/**', (route) => route.abort())
  await context.setOffline(false)
  const other = await context.newPage(); await other.route('**/api/**', (route) => route.abort()); await other.goto('/')
  await expect(other.locator('.note-card')).toContainText('Shared pending create')
  await context.setOffline(true)
  await other.locator('.note-card .note-open').click()
  await other.locator('.ProseMirror').fill('Different writer before the first acknowledgement')
  await other.getByRole('button', { name: 'Close editor', exact: true }).click()
  await page.unroute('**/api/**'); await other.unroute('**/api/**'); await context.setOffline(false)
  await expect(page.getByRole('button', { name: 'Set reminder', exact: true })).toBeEnabled()
  await expect(page.locator('.ProseMirror')).toHaveText('Original open editor text')
  await expect(other.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.ProseMirror').fill('Original editor remains an independent proposal')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await page.getByRole('button', { name: 'Review preserved edit: Shared pending create', exact: true }).click()
  await expect(page.locator('.ProseMirror')).toHaveText('Original editor remains an independent proposal')
  await page.getByRole('button', { name: 'Save recovery as a copy', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const serverNotes = (await (await page.request.get('/api/v1/notes')).json()).notes
  expect(serverNotes).toHaveLength(2)
  expect(serverNotes.map((note: { plainText: string }) => note.plainText).sort()).toEqual(['Different writer before the first acknowledgement', 'Original editor remains an independent proposal'])
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Original editor remains an independent proposal' })).toBeVisible()
  await expect(page.locator('.note-card').filter({ hasText: 'Different writer before the first acknowledgement' })).toBeVisible()

})
