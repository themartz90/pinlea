import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'

import { ensureQuickCaptureExpanded } from './ux1-helpers'
const origin = 'http://127.0.0.1:5173'
const base = 'http://127.0.0.1:3000'
const localText = 'Exact local draft: příliš žluťoučký kůň.'
async function fixture(context: BrowserContext) {
  await context.request.post(`${base}/test/reset`, { headers: { origin } })
  await context.request.post(`${base}/api/v1/auth/setup`, { headers: { origin }, data: { username: 'recovery', displayName: 'Synthetic recovery', password: 'synthetic-recovery-password' } })
}
async function create(context: BrowserContext, input: Record<string, unknown>) {
  const response = await context.request.post(`${base}/api/v1/notes`, { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title: 'Recovery original', ...input } })
  expect(response.status()).toBe(201)
  return response.json()
}
async function editOffline(page: Page, title = 'Recovery original') {
  await page.context().setOffline(true)
  await page.locator('.note-card').filter({ hasText: title }).locator('.note-open').click()
  await page.locator('.ProseMirror').fill(localText)
  await page.getByRole('button', { name: 'Close editor' }).click()
}
async function change(context: BrowserContext, id: string, revision: number) {
  const response = await context.request.patch(`${base}/api/v1/notes/${id}`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` }, data: { content: { format: 'markdown', value: 'Obsolete remote conflict body' } } })
  expect(response.status()).toBe(200)
}
async function purge(context: BrowserContext, id: string, revision: number) {
  expect((await context.request.post(`${base}/api/v1/notes/${id}/purge`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` } })).status()).toBe(200)
}
async function existingConflict(page: Page, id: string, title = 'Recovery original') {
  await editOffline(page, title)
  await change(page.context(), id, 1)
  await page.context().setOffline(false)
  await expect(page.locator('.conflict-banner')).toBeVisible()
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  await expect(page.locator('.conflict-view')).toContainText('Obsolete remote conflict body')
}

async function pendingCopy(page: Page, age = false) {
  return page.evaluate(async (ageQueued) => {
    const user = JSON.parse(localStorage.getItem('openkeep-current-user')!)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(`openkeep-account-${user.id}`)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const tx = db.transaction(['outbox', 'conflicts'], ageQueued ? 'readwrite' : 'readonly')
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error) })
    const operations = await new Promise<Array<{ noteId: string; operationId: string; conflictSourceId?: string; queuedAt: string }>>((resolve, reject) => {
      const request = tx.objectStore('outbox').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const operation = operations.find((item) => item.conflictSourceId)
    if (!operation) throw new Error('No pending copy fixture')
    if (ageQueued) {
      operation.queuedAt = new Date(Date.now() - 31 * 86_400_000).toISOString()
      tx.objectStore('outbox').put(operation)
    }
    const conflict = await new Promise<{ copyNoteId: string }>((resolve, reject) => {
      const request = tx.objectStore('conflicts').get(operation.conflictSourceId!)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await done
    db.close()
    return { noteId: operation.noteId, operationId: operation.operationId, copyNoteId: conflict.copyNoteId }
  }, age)
}

for (const outcome of ['committed', 'absent', 'retired', 'changed'] as const) {
  test(`reconciles an expired copy operation whose proposal is ${outcome}`, async ({ browser }) => {
    const context = await browser.newContext()
    await fixture(context)
    const note = await create(context, { content: { format: 'markdown', value: 'Base' } })
    const page = await context.newPage()
    await page.goto('/')
    await expect(page.locator('.note-card')).toBeVisible()
    await existingConflict(page, note.id)
    let handled = false
    let proposalId = ''
    await page.route('**/api/v1/notes', async (route) => {
      if (route.request().method() !== 'POST') { await route.continue(); return }
      if (!proposalId) {
        proposalId = route.request().postDataJSON().id
        if (outcome !== 'absent') {
          const committed = await route.fetch()
          expect(committed.status()).toBe(201)
          if (outcome === 'retired') await purge(context, proposalId, 1)
          if (outcome === 'changed') await change(context, proposalId, 1)
        }
        handled = true
      }
      await route.abort()
    })
    await page.getByRole('button', { name: 'Keep local as a copy', exact: true }).click()
    await expect.poll(() => handled).toBe(true)
    const original = await pendingCopy(page, true)
    expect(original.noteId).toBe(proposalId)
    expect(original.copyNoteId).toBe(proposalId)
    await context.request.post(`${base}/test/age-receipts`, { headers: { origin } })
    if (outcome === 'committed') {
      await context.request.post(`${base}/test/create-account`, { headers: { origin } })
      await context.request.post(`${base}/api/v1/auth/login`, { headers: { origin }, data: { username: 'other', password: 'synthetic-other-password' } })
      await page.unroute('**/api/v1/notes')
      await expect(page.locator('.sync-status')).toContainText('Login required')
      expect(await pendingCopy(page)).toEqual(original)
      await context.request.post(`${base}/api/v1/auth/login`, { headers: { origin }, data: { username: 'recovery', password: 'synthetic-recovery-password' } })
    } else await page.unroute('**/api/v1/notes')
    await page.reload()
    if (outcome === 'retired' || outcome === 'changed') {
      await page.getByRole('button', { name: 'Compare conflict' }).click()
      await expect(page.locator('.conflict-view')).toContainText(localText)
      await expect(page.locator('.conflict-view')).toContainText(outcome === 'retired' ? 'previous copy was permanently deleted' : 'existing copy changed on the server')
      const beforeResolution = await (await context.request.get(`${base}/api/v1/sync/bootstrap`)).json()
      expect(beforeResolution.notes).toHaveLength(outcome === 'retired' ? 1 : 2)
      await page.getByRole('button', { name: outcome === 'retired' ? 'Keep local as a copy' : 'Keep server', exact: true }).click()
    }
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    const snapshot = await (await context.request.get(`${base}/api/v1/sync/bootstrap`)).json()
    expect(snapshot.notes).toHaveLength(2)
    const copy = snapshot.notes.find((candidate: { id: string }) => candidate.id !== note.id)
    expect(copy.id === proposalId).toBe(outcome !== 'retired')
    expect(copy.plainText).toBe(outcome === 'changed' ? 'Obsolete remote conflict body' : localText)
    await page.reload()
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    await context.close()
  })
}

for (const boundary of ['title', 'background']) {
  test(`commits a conflict copy with the ${boundary} boundary input`, async ({ browser }) => {
    const context = await browser.newContext()
    await fixture(context)
    const title = boundary === 'title' ? 'x'.repeat(1000) : 'Recovery original'
    let image: string | undefined
    const strokes = [{ id: 'boundary-stroke', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 1, y: 2 }] }]
    if (boundary === 'background') {
      const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 100, b: 50, alpha: 1 } } }).png().toBuffer()
      const staged = await context.request.post(`${base}/api/v1/uploads`, { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { filename: 'background.png', mediaType: 'image/png', kind: 'image', size: png.length } })
      image = (await staged.json()).uploadId
      await context.request.put(`${base}/api/v1/uploads/${image}/content`, { headers: { origin, 'content-type': 'image/png' }, data: png })
      expect((await context.request.post(`${base}/api/v1/uploads/${image}/complete`, { headers: { origin, 'idempotency-key': crypto.randomUUID() } })).status()).toBe(200)
    }
    const note = await create(context, { title, content: { format: 'markdown', value: 'Base' }, ...(image ? { attachmentIds: [image], drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: image, strokes } } : {}) })
    if (image) await context.request.post(`${base}/test/legacy-drawing-background`, { headers: { origin }, data: { noteId: note.id } })
    const page = await context.newPage()
    await page.goto('/')
    await expect(page.locator('.note-card')).toBeVisible()
    if (image) {
      // Preserve the historical shape in the local draft, then repair the remote
      // note through its supported API so a real stale-revision conflict occurs.
      await editOffline(page, title)
      const fixed = await context.request.patch(`${base}/api/v1/notes/${note.id}`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { attachmentIds: [image], content: { format: 'markdown', value: 'Obsolete remote conflict body' } } })
      expect(fixed.status()).toBe(200)
      await context.setOffline(false)
      await page.getByRole('button', { name: 'Compare conflict' }).click()
    } else await existingConflict(page, note.id, title)
    await page.getByRole('button', { name: 'Keep local as a copy', exact: true }).click()
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    const snapshot = await (await context.request.get(`${base}/api/v1/sync/bootstrap`)).json()
    const copy = snapshot.notes.find((candidate: { id: string }) => candidate.id !== note.id)
    expect(copy.plainText).toBe(localText)
    if (boundary === 'title') expect(copy.title).toBe(title)
    else {
      expect(copy.attachmentIds).toContain(image)
      expect(copy.drawing).toMatchObject({ backgroundAttachmentId: image, strokes })
    }
    await page.reload()
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    await expect(page.locator('.note-card').filter({ hasText: localText })).toBeVisible()
    await context.close()
  })
}

for (const expired of [false, true]) for (const resolution of ['server', 'copy']) {
  test(`refreshes an existing conflict after ${expired ? 'expired' : 'tombstone'} replay and keeps ${resolution}`, async ({ browser }) => {
    const context = await browser.newContext()
    await fixture(context)
    const note = await create(context, { content: { format: 'markdown', value: 'Base' } })
    const page = await context.newPage()
    await page.goto('/')
    await expect(page.locator('.note-card')).toBeVisible()
    await existingConflict(page, note.id)
    await context.setOffline(true)
    if (expired) await change(context, note.id, 2)
    await purge(context, note.id, expired ? 3 : 2)
    await context.setOffline(false)
    await expect(page.locator('.conflict-view')).toContainText('Deleted on the server')
    await expect(page.locator('.conflict-view')).not.toContainText('Obsolete remote conflict body')
    await expect(page.locator('.conflict-view')).toContainText(localText)
    await page.reload()
    await page.getByRole('button', { name: 'Compare conflict' }).click()
    await expect(page.locator('.conflict-view')).toContainText('Deleted on the server')
    await page.getByRole('button', { name: resolution === 'server' ? 'Keep server' : 'Keep local as a copy', exact: true }).click()
    await expect(page.locator('.conflict-view')).toHaveCount(0)
    const snapshot = await (await context.request.get(`${base}/api/v1/sync/bootstrap`)).json()
    if (resolution === 'server') expect(snapshot.notes).toEqual([])
    else {
      expect(snapshot.notes).toHaveLength(1)
      expect(snapshot.notes[0].id).not.toBe(note.id)
      expect(snapshot.notes[0].plainText).toBe(localText)
      await ensureQuickCaptureExpanded(page)
      await page.getByLabel('New note title').fill('Capture after direct resolution')
      await page.getByLabel('New note text').fill('The board is interactive again')
      await page.getByRole('button', { name: 'Close capture' }).click()
      await expect(page.locator('.sync-status')).toHaveText('Synced')
    }
    await page.reload()
    await expect(page.locator('.conflict-banner')).toHaveCount(0)
    if (resolution === 'copy') await expect(page.locator('.note-card').filter({ hasText: '(conflict copy)' })).toContainText(localText)
    await context.close()
  })
}

test('commits a fresh conflict copy with surviving media and strokes after lost acknowledgement', async ({ browser }) => {
  const context = await browser.newContext()
  await fixture(context)
  async function upload(content: Buffer, mediaType: string, kind: string) {
    const staged = await context.request.post(`${base}/api/v1/uploads`, { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { filename: kind === 'audio' ? 'synthetic.webm' : 'synthetic.png', mediaType, kind, size: content.length } })
    expect(staged.status(), await staged.text()).toBe(201)
    const id = (await staged.json()).uploadId
    const uploaded = await context.request.put(`${base}/api/v1/uploads/${id}/content`, { headers: { origin, 'content-type': mediaType }, data: content })
    expect(uploaded.status(), await uploaded.text()).toBe(200)
    expect((await context.request.post(`${base}/api/v1/uploads/${id}/complete`, { headers: { origin, 'idempotency-key': crypto.randomUUID() } })).status()).toBe(200)
    return id as string
  }
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 100, b: 50, alpha: 1 } } }).png().toBuffer()
  const shared = await upload(png, 'image/png', 'image')
  const exclusive = await upload(png, 'image/png', 'image')
  const audio = await upload(await readFile('../server/tests/fixtures/synthetic-tone.webm'), 'audio/webm', 'audio')
  await create(context, { title: 'Shared media owner', attachmentIds: [shared] })
  const strokes = [{ id: 'stroke-1', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }]
  const note = await create(context, { attachmentIds: [shared, exclusive, audio], audioAttachmentId: audio, drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: exclusive, strokes } })
  const page = await context.newPage()
  await page.goto('/')
  await expect(page.locator('.note-card').filter({ hasText: 'Recovery original' })).toBeVisible()
  await existingConflict(page, note.id)
  await context.setOffline(true)
  await purge(context, note.id, 2)
  await context.setOffline(false)
  await expect(page.locator('.conflict-view')).toContainText('Deleted on the server')
  await page.getByRole('button', { name: 'Keep local as a copy', exact: true }).click()
  await expect(page.locator('.conflict-view')).toContainText('Some files are no longer available')
  await expect(page.locator('.conflict-view')).toContainText(localText)
  let rejected = false
  await page.route('**/api/v1/notes', async (route) => {
    if (!rejected && route.request().method() === 'POST') {
      rejected = true
      await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ code: 'ATTACHMENT_NOT_FOUND', message: 'Synthetic media race after preflight.' }) })
    } else await route.continue()
  })
  await page.getByRole('button', { name: 'Save copy without unavailable files' }).click()
  await expect(page.locator('.conflict-view')).toContainText('original draft is still available')
  await page.unroute('**/api/v1/notes')
  await page.keyboard.press('Escape')
  await expect(page.locator('.conflict-view')).toHaveCount(0)
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Capture after rejected copy')
  await page.getByLabel('New note text').fill('Independent save is usable')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect.poll(async () => (await (await context.request.get(`${base}/api/v1/search?q=Capture%20after%20rejected%20copy`)).json()).notes.length).toBe(1)
  await expect(page.locator('.sync-status')).toHaveText('Sync needs attention')
  await page.getByRole('button', { name: 'Compare conflict' }).click()
  let dropped = false
  let confirmDrop!: () => void
  const firstDrop = new Promise<void>(resolve => { confirmDrop = resolve })
  await page.route('**/api/v1/notes', async (route) => {
    if (route.request().method() === 'POST') {
      if (dropped) return route.abort()
      dropped = true
      const committed = await route.fetch()
      expect(committed.status()).toBe(201)
      await route.abort()
      confirmDrop()
    } else await route.continue()
  })
  await page.getByRole('button', { name: 'Save copy without unavailable files' }).click()
  await firstDrop
  await expect(page.locator('.conflict-view')).toContainText('waiting for server confirmation')
  await page.unrouteAll({ behavior: 'wait' })
  await page.reload()
  await expect(page.locator('.conflict-banner')).toHaveCount(0)
  await expect(page.locator('.note-card').filter({ hasText: '(conflict copy)' })).toContainText(localText)
  const snapshot = await (await context.request.get(`${base}/api/v1/sync/bootstrap`)).json()
  const copy = snapshot.notes.find((candidate: { title: string }) => candidate.title.includes('(conflict copy)'))
  expect(copy.id).not.toBe(note.id)
  expect(copy.attachmentIds).toEqual([shared])
  expect(copy.audioAttachmentId).toBeNull()
  expect(copy.drawing).toMatchObject({ backgroundAttachmentId: null, strokes })
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Subsequent capture')
  await page.getByLabel('New note text').fill('No stranded outbox')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Subsequent capture' })).toBeVisible()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.reload()
  await expect(page.locator('.note-card').filter({ hasText: 'Subsequent capture' })).toBeVisible()
  await context.close()
})
