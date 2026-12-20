import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'

import { openPopover } from './ux1-helpers'
const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-r3-browser-password'

type FixtureNote = {
  title: string
  body?: string
  type?: 'text' | 'checklist'
  checklist?: Array<{ id: string; text: string; checked: boolean; parentId: string | null }>
  color?: string
  pinned?: boolean
  archived?: boolean
  trashed?: boolean
  labelIds?: string[]
  attachmentIds?: string[]
  audioAttachmentId?: string
  drawing?: { version: 1; width: 640; height: 480; backgroundAttachmentId: null; strokes: [] }
}

async function signIn(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: /Set up Pinlea|Welcome back|Notes/ })).toBeVisible()
  if (await page.getByRole('heading', { name: 'Set up Pinlea' }).isVisible()) {
    await page.getByLabel('Display name').fill('R3 query fixture')
    await page.getByLabel('Username').fill('r3-query-fixture')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Create owner account' }).click()
  } else if (await page.getByRole('heading', { name: 'Welcome back' }).isVisible()) {
    await page.getByLabel('Username').fill('r3-query-fixture')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Log in', exact: true }).click()
  }
  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
}

async function postJson(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(path, {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data
  })
  const body = await response.text()
  expect(response.ok(), `${path} returned ${response.status()}: ${body}`).toBe(true)
  return JSON.parse(body) as Record<string, unknown>
}

async function createNote(request: APIRequestContext, note: FixtureNote) {
  return postJson(request, '/api/v1/notes', {
    type: note.type ?? 'text',
    title: note.title,
    ...(note.type === 'checklist'
      ? { checklist: note.checklist ?? [] }
      : { content: { format: 'markdown', value: note.body ?? '' } }),
    ...(note.color ? { color: note.color } : {}),
    ...(note.pinned ? { pinned: true } : {}),
    ...(note.archived ? { archived: true } : {}),
    ...(note.labelIds ? { labelIds: note.labelIds } : {}),
    ...(note.attachmentIds ? { attachmentIds: note.attachmentIds } : {}),
    ...(note.audioAttachmentId ? { audioAttachmentId: note.audioAttachmentId } : {}),
    ...(note.drawing ? { drawing: note.drawing } : {})
  })
}

async function upload(request: APIRequestContext, filename: string, mediaType: string, kind: 'image' | 'audio', bytes: Buffer) {
  const staged = await postJson(request, '/api/v1/uploads', { filename, mediaType, kind, size: bytes.length })
  const id = String(staged.uploadId)
  const write = await request.put(`/api/v1/uploads/${id}/content`, { headers: { origin, 'content-type': mediaType }, data: bytes })
  expect(write.ok(), `upload content returned ${write.status()}`).toBe(true)
  const ready = await postJson(request, `/api/v1/uploads/${id}/complete`, {})
  return String(ready.id)
}

async function displayedIds(page: Page) {
  return page.locator('.note-card').evaluateAll((cards) => cards.map((card) => card.getAttribute('data-note-id')))
}

type Query = {
  q?: string
  labelId?: string
  color?: string
  type?: 'text' | 'checklist'
  state?: 'active' | 'archived' | 'trashed'
  sort: 'manual' | 'created' | 'modified'
  media?: 'any' | 'image' | 'audio' | 'drawing'
  url?: boolean
  reminder?: boolean
  expectedTitles?: string[]
}

async function compareQuery(page: Page, query: Query) {
  await page.getByRole('button', { name: 'Notes', exact: true }).click()
  if (await page.getByRole('button', { name: 'Clear filters', exact: true }).isVisible().catch(() => false)) {
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click()
  }
  if (query.state === 'archived') await page.getByRole('button', { name: 'Archive', exact: true }).click()
  if (query.state === 'trashed') await page.getByRole('button', { name: 'Trash', exact: true }).click()
  await page.getByRole('searchbox', { name: 'Search notes' }).fill('')
  if (query.q) await page.getByRole('searchbox', { name: 'Search notes' }).fill(query.q)
  if (query.labelId) await page.locator(`[data-label-id="${query.labelId}"]`).first().click()
  await openPopover(page, 'Filter notes')
  if (query.color) await page.getByLabel('Color filter').selectOption(query.color)
  if (query.type) await page.getByLabel('Note type filter').selectOption(query.type)
  if (query.media) await page.getByLabel('Media filter').selectOption(query.media)
  if (query.url !== undefined) await page.getByLabel('URL filter').selectOption(query.url ? 'yes' : 'no')
  if (query.reminder !== undefined) await page.getByLabel('Reminder filter').selectOption(query.reminder ? 'yes' : 'no')
  await page.getByLabel('Sort notes').selectOption(query.sort)

  const params = new URLSearchParams({ sort: query.sort, state: query.state ?? 'active' })
  for (const key of ['q', 'labelId', 'color', 'type', 'media'] as const) {
    if (query[key]) params.set(key, query[key])
  }
  if (query.url !== undefined) params.set('url', String(query.url))
  if (query.reminder !== undefined) params.set('reminder', String(query.reminder))
  const response = await page.request.get(`/api/v1/search?${params}`)
  expect(response.ok()).toBe(true)
  const result = await response.json() as { notes: Array<{ id: string; title: string }> }
  await expect.poll(displayedIds.bind(null, page), { message: `board query ${params.toString()}` }).toEqual(result.notes.map((note) => note.id))
  if (query.expectedTitles) {
    const titles = result.notes.map((note) => note.title).sort()
    expect(titles).toEqual([...query.expectedTitles].sort())
  }
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).ok()).toBe(true)
})

test('keeps board query results and ordering aligned with the public search API', async ({ page }) => {
  await signIn(page)
  const api = page.request

  const label = await postJson(api, '/api/v1/labels', { name: 'R3 research' })
  const labelId = String(label.id)
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 40, g: 120, b: 80, alpha: 1 } } }).png().toBuffer()
  const imageId = await upload(api, 'r3-synthetic.png', 'image/png', 'image', png)
  const audioBytes = await readFile(new URL('../../server/tests/fixtures/synthetic-tone.webm', import.meta.url))
  const audioId = await upload(api, 'r3-synthetic.webm', 'audio/webm', 'audio', audioBytes)

  const boundary = await createNote(api, {
    title: 'English boundary', body: 'Cat catalog concatenate muffin', color: 'coral', pinned: true, labelIds: [labelId]
  })
  await createNote(api, { title: 'Czech text', body: 'Příliš žluťoučký kůň' })
  const namedLink = await createNote(api, { title: 'Named link', body: '[Project page](https://example.test/docs)' })
  await createNote(api, { title: 'AND words', body: 'quiet river tag_2' })
  await createNote(api, { title: 'Unicode digits', body: 'Invoice ٤٢' })
  await createNote(api, {
    title: 'Checklist entry', type: 'checklist', checklist: [{ id: 'tea', text: 'buy tea', checked: false, parentId: null }]
  })
  await createNote(api, { title: 'Image item', body: 'image token', attachmentIds: [imageId] })
  await createNote(api, { title: 'Audio item', body: 'audio token', audioAttachmentId: audioId })
  await createNote(api, {
    title: 'Drawing item', body: 'drawing token', drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: null, strokes: [] }
  })
  await createNote(api, { title: 'Archived boundary', body: 'Cat archived', archived: true })
  const trashed = await createNote(api, { title: 'Trashed boundary', body: 'Cat trashed' })
  const trashResponse = await api.post(`/api/v1/notes/${trashed.id}/trash`, {
    headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }
  })
  expect(trashResponse.ok(), `trash returned ${trashResponse.status()}: ${await trashResponse.text()}`).toBe(true)
  const reminder = await api.post('/api/v1/reminders', {
    headers: { origin, 'idempotency-key': crypto.randomUUID() },
    data: { noteId: String(boundary.id), localDateTime: '2031-01-15T09:00', timeZone: 'Europe/Prague' }
  })
  expect(reminder.ok(), `reminder returned ${reminder.status()}: ${await reminder.text()}`).toBe(true)

  await expect(page.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Sync now', exact: true }).click()
  await expect.poll(displayedIds.bind(null, page)).toHaveLength(9)

  const queries: Query[] = [
    { q: 'cat', sort: 'manual', expectedTitles: ['English boundary'] },
    { q: 'CAT catalog', sort: 'created', expectedTitles: ['English boundary'] },
    { q: 'Cat Muffin', sort: 'modified', expectedTitles: ['English boundary'] },
    { q: 'cat concatenateX', sort: 'manual', expectedTitles: [] },
    { q: 'PŘÍLIŠ ŽLUŤOUČKÝ', sort: 'created', expectedTitles: ['Czech text'] },
    { q: 'zlutoucky', sort: 'modified', expectedTitles: [] },
    { q: 'quiet river', sort: 'manual', expectedTitles: ['AND words'] },
    { q: 'quiet absent', sort: 'created', expectedTitles: [] },
    { q: 'tag_2', sort: 'manual', expectedTitles: ['AND words'] },
    { q: 'tag', sort: 'created', expectedTitles: [] },
    { q: '٤٢', sort: 'modified', expectedTitles: ['Unicode digits'] },
    { q: 'Project', url: true, sort: 'modified', expectedTitles: ['Named link'] },
    { url: false, sort: 'manual' },
    { reminder: true, sort: 'created', expectedTitles: ['English boundary'] },
    { reminder: false, sort: 'modified', expectedTitles: ['AND words', 'Audio item', 'Checklist entry', 'Czech text', 'Drawing item', 'Image item', 'Named link', 'Unicode digits'] },
    { labelId, color: 'coral', sort: 'manual', expectedTitles: ['English boundary'] },
    { type: 'checklist', q: 'tea', sort: 'created', expectedTitles: ['Checklist entry'] },
    { media: 'any', sort: 'modified', expectedTitles: ['Audio item', 'Drawing item', 'Image item'] },
    { media: 'image', sort: 'manual', expectedTitles: ['Image item'] },
    { media: 'audio', sort: 'created', expectedTitles: ['Audio item'] },
    { media: 'drawing', sort: 'modified', expectedTitles: ['Drawing item'] },
    { q: 'cat', state: 'archived', sort: 'manual', expectedTitles: ['Archived boundary'] },
    { q: 'cat', state: 'trashed', sort: 'created', expectedTitles: ['Trashed boundary'] }
  ]
  for (const query of queries) await compareQuery(page, query)

  const allSorts: Query[] = [
    { sort: 'manual' }, { sort: 'created' }, { sort: 'modified' }
  ]
  for (const query of allSorts) await compareQuery(page, query)

  const unlinked = await api.patch(`/api/v1/notes/${namedLink.id}`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { content: { format: 'markdown', value: 'Project page' } } })
  expect(unlinked.ok()).toBe(true)
  await compareQuery(page, { url: true, sort: 'modified', expectedTitles: [] })

})
