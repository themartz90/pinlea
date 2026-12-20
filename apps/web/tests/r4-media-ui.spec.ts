import { expect, test, type Page } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
import type { LocalDraft } from '../src/local'
import type { DrawingDocument } from '@openkeep/content'

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: test.info().project.use.baseURL as string } })).status()).toBe(200)
})

async function createNote(page: Page, title: string) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill(title)
  await page.getByLabel('New note text').fill('R4 media regression')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: title })).toBeVisible()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/local.ts'; const { openAccountDatabase } = await import(path)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const revision = (await db.notes.toArray())[0]?.revision; db.close(); return revision
  })).toBe(1)
  await page.locator('.note-card').filter({ hasText: title }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
}

test('commits an unchanged legacy drawing title offline and keeps it through reload and reconnect without uploads', async ({ page, context }) => {
  await createNote(page, 'Legacy drawing')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  const id = await page.locator('.note-card').getAttribute('data-note-id')
  const updated = await page.request.patch(`/api/v1/notes/${id}`, { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: {
    drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: null, strokes: [{ id: 'legacy-stroke', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 30, y: 30 }, { x: 70, y: 70 }] }] }
  } })
  expect(updated.status()).toBe(200)
  const originalDrawing = (await updated.json()).drawing
  await page.reload(); await page.locator('.note-card').locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await expect(page.getByRole('button', { name: 'Edit drawing', exact: true })).toBeVisible()
  let uploads = 0
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/uploads') uploads++ })
  await context.setOffline(true)
  await page.getByLabel('Note title', { exact: true }).fill('Legacy title saved offline')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.note-card')).toContainText('Legacy title saved offline')
  // Keep the API unavailable through reload while allowing the development shell to load.
  await page.route('**/api/**', (route) => route.abort())
  await context.setOffline(false); await page.reload()
  await expect(page.locator('.note-card')).toContainText('Legacy title saved offline')
  expect(uploads).toBe(0)
  await page.unroute('**/api/**')
  await page.getByRole('button', { name: /^(Retry sync|Sync now)$/ }).first().click({ timeout: 1000 }).catch(() => {})
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const saved = await (await page.request.get(`/api/v1/notes/${id}`)).json()
  expect(saved.title).toBe('Legacy title saved offline')
  expect(saved.drawing).toEqual(originalDrawing)
  expect(uploads).toBe(0)
})

test('recovers a drawing draft and replaces only its identified preview across repeated saves', async ({ page }) => {
  await createNote(page, 'R4 recovered drawing')
  const image = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2
    const context = canvas.getContext('2d')!; context.fillStyle = '#ff0000'; context.fillRect(0, 0, 2, 2)
    return canvas.toDataURL('image/png').split(',')[1]!
  }), 'base64')
  await page.getByLabel('Add image', { exact: true }).setInputFiles({ name: 'arbitrary-background.png', mimeType: 'image/png', buffer: image })
  await expect(page.getByRole('button', { name: 'Remove image', exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: 'Add drawing', exact: true }).click()
  const backgroundId = await page.getByLabel('Annotation background').locator('option').nth(1).getAttribute('value')
  await page.getByLabel('Annotation background').selectOption(backgroundId!)
  const canvas = page.getByLabel('Drawing canvas'); await canvas.scrollIntoViewIfNeeded()
  const bounds = (await canvas.boundingBox())!
  const previewUploads: string[] = []; const completions: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/uploads') previewUploads.push(request.url())
  })
  await page.route('**/api/v1/uploads/*/complete', async (route) => {
    completions.push(route.request().url())
    if (completions.length === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'SYNTHETIC_OUTAGE', message: 'Synthetic finalization outage' }) })
    else await route.continue()
  })
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'outbox') throw new DOMException('Synthetic local commit failure', 'QuotaExceededError')
      return put.apply(this, args)
    }
  })
  for (const [type, dx] of [['pointerdown', 0], ['pointermove', 30], ['pointerup', 30]] as const) await canvas.dispatchEvent(type, { pointerId: 1, clientX: bounds.x + 100 + dx, clientY: bounds.y + 100, bubbles: true })
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'drawing' }).first()).toContainText('could not be uploaded')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(previewUploads).toHaveLength(1)
  expect(completions).toHaveLength(2)
  expect(completions[1]).toBe(completions[0])
  await page.reload()
  await page.getByRole('button', { name: 'Review preserved edit: R4 recovered drawing', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(previewUploads).toHaveLength(1)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const id = await page.locator('.note-card').getAttribute('data-note-id')
  let saved = await (await page.request.get(`/api/v1/notes/${id}`)).json()
  expect(saved.drawing.strokes).toHaveLength(1)
  expect(saved.attachmentIds).toHaveLength(2)
  const previous = new Map<string, Buffer>()
  for (let edit = 0; edit < 2; edit++) {
    expect(saved.attachmentIds).toContain(backgroundId)
    expect(saved.attachmentIds).toContain(saved.drawing.previewAttachmentId)
    previous.set(saved.drawing.previewAttachmentId, await (await page.request.get(`/api/v1/attachments/${saved.drawing.previewAttachmentId}`)).body())
    await page.locator('.note-card').locator('.note-open').click()
    await openPopover(page, 'Images, drawing and audio')
    await page.getByRole('button', { name: 'Edit drawing', exact: true }).click()
    await expect(page.getByLabel('Annotation background').locator('option')).toHaveCount(2)
    const currentCanvas = page.getByLabel('Drawing canvas'); await currentCanvas.scrollIntoViewIfNeeded()
    const current = (await currentCanvas.boundingBox())!
    await currentCanvas.dispatchEvent('pointerdown', { pointerId: 2, clientX: current.x + 180 + edit * 50, clientY: current.y + 150, bubbles: true })
    await currentCanvas.dispatchEvent('pointerup', { pointerId: 2, clientX: current.x + 180 + edit * 50, clientY: current.y + 150, bubbles: true })
    await page.getByRole('button', { name: 'Close editor', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    saved = await (await page.request.get(`/api/v1/notes/${id}`)).json()
    expect(saved.attachmentIds).toHaveLength(2)
    expect(saved.drawing.strokes).toHaveLength(edit + 2)
    expect(previous.has(saved.drawing.previewAttachmentId)).toBe(false)
  }
  expect(await (await page.request.get(`/api/v1/attachments/${backgroundId}`)).body()).toEqual(image)
  for (const [preview, bytes] of previous) expect(await (await page.request.get(`/api/v1/attachments/${preview}`)).body()).toEqual(bytes)
  const backgroundPixel = await page.evaluate(async (id) => {
    const image = new Image(); image.src = `/api/v1/attachments/${id}`; await image.decode()
    const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480
    const context = canvas.getContext('2d')!; context.drawImage(image, 0, 0)
    return [...context.getImageData(10, 10, 1, 1).data]
  }, saved.drawing.previewAttachmentId)
  expect(backgroundPixel).toEqual([255, 0, 0, 255])
  previous.set(saved.drawing.previewAttachmentId, await (await page.request.get(`/api/v1/attachments/${saved.drawing.previewAttachmentId}`)).body())
  await page.locator('.note-card').locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Edit drawing', exact: true }).click()
  await page.locator(`.media-edit-row:has(a[href*="${backgroundId}"])`).getByRole('button', { name: 'Remove image', exact: true }).click()
  await expect(page.getByLabel('Annotation background')).toHaveValue('')
  await page.getByRole('button', { name: 'Close editor', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  saved = await (await page.request.get(`/api/v1/notes/${id}`)).json()
  expect(saved.drawing.backgroundAttachmentId).toBeNull()
  expect(saved.attachmentIds).toEqual([saved.drawing.previewAttachmentId])
  previous.set(saved.drawing.previewAttachmentId, await (await page.request.get(`/api/v1/attachments/${saved.drawing.previewAttachmentId}`)).body())
  const purged = await page.request.post(`/api/v1/notes/${id}/purge`, { headers: { origin: 'http://127.0.0.1:5173', 'idempotency-key': crypto.randomUUID(), 'if-match': `"${saved.revision}"` } })
  expect(purged.status()).toBe(200)
  for (const preview of previous.keys()) expect((await page.request.get(`/api/v1/attachments/${preview}`)).status()).toBe(404)
  expect(await (await page.request.get(`/api/v1/attachments/${backgroundId}`)).body()).toEqual(image)
})

test('pointer and keyboard stroke moves each undo and redo as one operation; saved preview omits guides and selection marks', async ({ page }) => {
  await createNote(page, 'R4 drawing')
  await page.getByRole('button', { name: 'Add drawing', exact: true }).click()
  const canvas = page.getByLabel('Drawing canvas')
  await canvas.scrollIntoViewIfNeeded()
  const bounds = await canvas.boundingBox()
  if (!bounds) throw new Error('Canvas has no bounds')
  const startX = bounds.x + bounds.width * 0.2
  const startY = bounds.y + bounds.height * 0.3
  await canvas.dispatchEvent('pointerdown', { pointerId: 1, clientX: startX, clientY: startY, bubbles: true, pressure: 0.5 })
  await canvas.dispatchEvent('pointermove', { pointerId: 1, clientX: startX + 40, clientY: startY + 30, bubbles: true, pressure: 0.5 })
  await canvas.dispatchEvent('pointerup', { pointerId: 1, clientX: startX + 40, clientY: startY + 30, bubbles: true })
  await expect.poll(() => canvas.evaluate((node) => {
    const element = node as HTMLCanvasElement
    const pixels = element.getContext('2d')!.getImageData(0, 0, 640, 480).data
    return Array.from(pixels).filter((_, index) => index % 4 === 3 && pixels[index]! > 0).length
  })).toBeGreaterThan(0)
  const toolbar = page.getByRole('toolbar', { name: 'Drawing tools' })
  await toolbar.getByRole('button', { name: 'Select', exact: true }).click()
  await canvas.scrollIntoViewIfNeeded()
  const selection = (await canvas.boundingBox())!
  const selectX = selection.x + selection.width * 0.2; const selectY = selection.y + selection.height * 0.3
  await canvas.dispatchEvent('pointerdown', { pointerId: 2, clientX: selectX, clientY: selectY, bubbles: true })
  await canvas.evaluate((element, point) => {
    for (const delta of [10, 20, 30]) element.dispatchEvent(new PointerEvent('pointermove', { pointerId: 2, clientX: point.x + delta, clientY: point.y + delta * 2 / 3, bubbles: true }))
  }, { x: selectX, y: selectY })
  await canvas.dispatchEvent('pointerup', { pointerId: 2, clientX: selectX + 30, clientY: selectY + 20, bubbles: true })
  await expect.poll(() => page.evaluate(async () => {
    const path = '/src/local.ts'; const { openAccountDatabase } = await import(path)
    const db = openAccountDatabase(JSON.parse(localStorage.getItem('openkeep-current-user')!).id)
    const drafts: LocalDraft[] = await db.drafts.toArray(); db.close()
    const drawing = drafts.find((draft) => draft.values.drawing)?.values.drawing as DrawingDocument | undefined
    return drawing?.strokes[0]?.points[0]?.x ?? 0
  })).toBeCloseTo(128 + 30 * 640 / selection.width)
  await toolbar.getByRole('button', { name: 'Undo', exact: true }).click()
  await toolbar.getByRole('button', { name: 'Redo', exact: true }).click()
  await toolbar.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('button', { name: 'Guides', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit drawing', exact: true })).toBeVisible()
  let releasePreview!: () => void
  const heldPreview = new Promise<void>((resolve) => { releasePreview = resolve })
  await page.route('**/api/v1/uploads/*/complete', async (route) => { await heldPreview; await route.continue() })
  const completing = page.waitForRequest((request) => request.method() === 'POST' && /\/uploads\/[^/]+\/complete$/.test(new URL(request.url()).pathname))
  await page.getByRole('button', { name: 'Close editor' }).click()
  await completing
  try {
    await expect(page.getByLabel('Note title', { exact: true })).toHaveJSProperty('readOnly', false)
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
    await page.locator('.ProseMirror').fill('Text remains editable during drawing upload')
  } finally { releasePreview() }
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const noteId = await page.locator('.note-card').filter({ hasText: 'R4 drawing' }).getAttribute('data-note-id')
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await expect.poll(async () => (await (await page.request.get(`/api/v1/notes/${noteId}`)).json()).drawing).toBeTruthy()
  const first = await (await page.request.get(`/api/v1/notes/${noteId}`)).json()
  expect(first.drawing.strokes).toHaveLength(1)
  expect(first.attachmentIds).toHaveLength(1)
  expect(first.drawing.previewAttachmentId).toBe(first.attachmentIds[0])
  expect(first.drawing.strokes[0].points[0].x).toBeCloseTo(128)

  await page.locator('.note-card').filter({ hasText: 'R4 drawing' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await expect(page.getByText(/Recovered draft from revision/)).toHaveCount(0)
  await page.getByRole('button', { name: 'Edit drawing', exact: true }).click()
  const reopened = page.getByLabel('Drawing canvas')
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Select', exact: true }).click()
  await reopened.scrollIntoViewIfNeeded()
  const reopenedBounds = (await reopened.boundingBox())!
  await reopened.click({ position: { x: reopenedBounds.width * 0.2, y: reopenedBounds.height * 0.3 } })
  await reopened.focus()
  await page.keyboard.press('ArrowRight')
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('toolbar', { name: 'Drawing tools' }).getByRole('button', { name: 'Redo', exact: true }).click()
  await page.getByRole('button', { name: 'Guides', exact: true }).click()
  const overlays = await reopened.evaluate((element) => {
    const context = (element as HTMLCanvasElement).getContext('2d')!
    return { guide: context.getImageData(32, 0, 1, 1).data[3], selection: context.getImageData(125, 140, 1, 1).data[3] }
  })
  expect(overlays.guide).toBeGreaterThan(0); expect(overlays.selection).toBeGreaterThan(0)
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => Math.round((await (await page.request.get(`/api/v1/notes/${noteId}`)).json()).drawing.strokes[0].points[0].x)).toBe(129)
  const moved = await (await page.request.get(`/api/v1/notes/${noteId}`)).json()
  expect(moved.attachmentIds).toHaveLength(1)
  expect(moved.drawing.previewAttachmentId).toBe(moved.attachmentIds[0])
  expect(moved.drawing.strokes[0].points[0].x).toBeCloseTo(129)

  const previewPixels = await page.evaluate(async (id) => {
    const image = new Image()
    image.src = `/api/v1/attachments/${id}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0)
    return { guide: context.getImageData(32, 0, 1, 1).data[3], selection: context.getImageData(125, 140, 1, 1).data[3], stroke: context.getImageData(129, 144, 1, 1).data[3] }
  }, moved.attachmentIds[moved.attachmentIds.length - 1])
  expect(previewPixels.guide).toBe(0)
  expect(previewPixels.selection).toBe(0)
  expect(previewPixels.stroke).toBeGreaterThan(0)
})

test('stops tracks from a microphone request that resolves after editor unmount', async ({ page }) => {
  await page.addInitScript(() => {
    let resolveRequest: ((stream: MediaStream) => void) | undefined
    const track = { stop: () => { (window as unknown as { stoppedTracks: number }).stoppedTracks++ } }
    ;(window as unknown as { stoppedTracks: number }).stoppedTracks = 0
    ;(window as unknown as { recorderStarts: number }).recorderStarts = 0
    ;(window as unknown as { MediaRecorder: unknown }).MediaRecorder = class {
      static isTypeSupported() { return true }
      addEventListener() {}
      start() { (window as unknown as { recorderStarts: number }).recorderStarts++ }
    }
    navigator.mediaDevices.getUserMedia = () => new Promise<MediaStream>((resolve) => { resolveRequest = resolve })
    ;(window as unknown as { resolveMedia: () => void }).resolveMedia = () => {
      resolveRequest?.({ getTracks: () => [track, { stop: track.stop }] } as unknown as MediaStream)
    }
  })
  await createNote(page, 'R4 audio')
  await page.getByRole('button', { name: 'Record audio', exact: true }).click()
  await page.locator('.audio-recorder').getByRole('button', { name: 'Record audio', exact: true }).click()
  await page.locator('.audio-recorder').getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.evaluate(() => (window as unknown as { resolveMedia: () => void }).resolveMedia())
  await expect.poll(() => page.evaluate(() => (window as unknown as { stoppedTracks: number }).stoppedTracks)).toBe(2)
  expect(await page.evaluate(() => (window as unknown as { recorderStarts: number }).recorderStarts)).toBe(0)
})
