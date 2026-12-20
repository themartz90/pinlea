import { expect, test, chromium, type BrowserContext } from '@playwright/test'
import { resolve } from 'node:path'

declare const chrome: { tabs: { query: (query: Record<string, unknown>) => Promise<Array<{ id?: number; url?: string }>> } }

const origin = 'http://127.0.0.1:3000'
const password = 'correct-horse-battery-staple'
async function extensionFixture() {
  const extension = resolve('../clipper/dist')
  const context = await chromium.launchPersistentContext(test.info().outputPath('profile'), { headless: true, channel: 'chromium', baseURL: origin,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] })
  const request = context.request
  expect((await request.post('/test/reset', { headers: { origin } })).status()).toBe(200)
  expect((await request.post('/api/v1/auth/setup', { headers: { origin }, data: { username: 'martin', displayName: 'R5 synthetic owner', password } })).status()).toBe(201)
  const issued = await request.post('/api/v1/tokens', { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { name: 'R5 clipper', password, scopes: ['notes:write', 'media:write'] } })
  expect(issued.status()).toBe(201)
  return { context, request, secret: (await issued.json()).secret as string }
}
async function openPopup(context: BrowserContext, sourceUrl: string) {
  const popup = await context.newPage()
  await popup.addInitScript((sourceUrl) => {
    const query = chrome.tabs.query
    chrome.tabs.query = async () => [{ id: (await query({})).find((tab) => tab.url === sourceUrl)!.id! }]
  }, sourceUrl)
  await popup.goto('chrome-extension://loaemoooabinaaoghimmpmfbodkllpbj/popup.html')
  return popup
}

test('keeps one frozen clip and image when the popup closes after commit before acknowledgement', async () => {
  const { context, request, secret } = await extensionFixture()
  try {
    const source = await context.newPage(); await source.goto('/test/clip-page.html')
    let popup = await openPopup(context, source.url())
    await popup.getByText('Server and token', { exact: true }).click()
    await popup.getByLabel('Server address').fill(origin)
    await popup.getByLabel('Personal API token').fill(secret)
    await popup.getByRole('button', { name: 'Save settings', exact: true }).click()
    await expect(popup.getByRole('status')).toContainText('Settings saved')
    await expect(popup.locator('#images input')).toHaveCount(1)
    await popup.locator('#images input').check()
    expect((await request.post('/test/hold-next-note-response', { headers: { origin } })).status()).toBe(200)
    await popup.getByRole('button', { name: 'Save to Pinlea', exact: true }).click()
    await expect.poll(async () => (await (await request.get('/test/note-response-state')).json()).held).toBe(true)
    const before = (await (await request.get('/api/v1/notes')).json()).notes
    expect(before).toHaveLength(1)
    const imageId = before[0].attachmentIds[0]
    const bytes = await (await request.get(`/api/v1/attachments/${imageId}`)).body()
    await popup.close()
    await request.post('/test/release-note-response', { headers: { origin } })
    popup = await openPopup(context, source.url())
    await expect(popup.getByRole('button', { name: 'Retry pending clip', exact: true })).toBeEnabled()
    await expect(popup.getByLabel('Note title')).toHaveValue('Synthetic clip page')
    await expect(popup.getByLabel('Note title')).toHaveJSProperty('readOnly', true)
    await expect(popup.locator('#images input')).toBeChecked()
    let downloads = 0
    context.on('request', (event) => { if (event.url().endsWith('/test/clip-image.png')) downloads++ })
    expect((await request.post('/test/create-account', { headers: { origin } })).status()).toBe(200)
    expect((await request.post('/api/v1/auth/login', { headers: { origin }, data: { username: 'other', password: 'synthetic-other-password' } })).status()).toBe(200)
    const other = await request.post('/api/v1/tokens', { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { name: 'Other clipper', password: 'synthetic-other-password', scopes: ['notes:write', 'media:write'] } })
    expect(other.status()).toBe(201)
    expect((await request.post('/api/v1/auth/login', { headers: { origin }, data: { username: 'martin', password } })).status()).toBe(200)
    await popup.getByText('Server and token', { exact: true }).click()
    await popup.getByLabel('Personal API token').fill((await other.json()).secret)
    await popup.getByRole('button', { name: 'Retry pending clip', exact: true }).click()
    await expect(popup.getByRole('status')).toContainText(/account/i)
    await expect(popup.getByRole('button', { name: 'Retry pending clip', exact: true })).toBeEnabled()
    await popup.getByLabel('Personal API token').fill(secret)
    await popup.getByRole('button', { name: 'Retry pending clip', exact: true }).click()
    await expect(popup.getByRole('status')).toContainText('Saved to Pinlea')
    const after = (await (await request.get('/api/v1/notes')).json()).notes
    expect(after).toHaveLength(1)
    expect(after[0].id).toBe(before[0].id)
    expect(after[0].attachmentIds).toEqual([imageId])
    expect(await (await request.get(`/api/v1/attachments/${imageId}`)).body()).toEqual(bytes)
    expect(downloads).toBe(0)
  } finally { await request.post('/test/release-note-response', { headers: { origin } }).catch(() => {}); await context.close() }
})

test('keeps settings and manual capture available on a restricted browser page', async () => {
  const { context, request, secret } = await extensionFixture()
  try {
    const restricted = await context.newPage(); await restricted.goto('chrome://version/')
    const popup = await openPopup(context, restricted.url())
    await expect(popup.getByRole('status')).toContainText('cannot be clipped automatically')
    await popup.getByText('Server and token', { exact: true }).click()
    await popup.getByLabel('Server address').fill(origin)
    await popup.getByLabel('Personal API token').fill(secret)
    await popup.getByRole('button', { name: 'Save settings', exact: true }).click()
    await expect(popup.getByRole('status')).toContainText('Settings saved')
    await popup.getByLabel('Note title').fill('Manual restricted-page clip')
    await popup.getByLabel('Text', { exact: true }).fill('<section>\n# literal heading')
    await popup.getByRole('button', { name: 'Save to Pinlea', exact: true }).click()
    await expect(popup.getByRole('status')).toContainText('Saved to Pinlea')
    const notes = (await (await request.get('/api/v1/notes')).json()).notes
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ title: 'Manual restricted-page clip', attachmentIds: [] })
    const saved = await (await request.get(`/api/v1/notes/${notes[0].id}`)).json()
    expect(saved.document.document.content.slice(0, 2)).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: '<section>' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '# literal heading' }] }
    ])
  } finally { await context.close() }
})

test('clips a page through the public API using a scoped extension token', async () => {
  const extension = resolve('../clipper/dist')
  const context = await chromium.launchPersistentContext(test.info().outputPath('profile'), {
    headless: true,
    channel: 'chromium',
    baseURL: 'http://127.0.0.1:3000',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  })
  try {
    const request = context.request
    expect((await request.post('/test/reset', { headers: { origin: 'http://127.0.0.1:3000' } })).status()).toBe(200)
    const app = await context.newPage()
    await app.goto('/')
    await app.getByLabel('Display name').fill('Martin')
    await app.getByLabel('Username').fill('martin')
    await app.getByLabel('Password').fill('correct-horse-battery-staple')
    await app.getByRole('button', { name: 'Create owner account' }).click()
    await expect(app.getByRole('heading', { name: 'Notes', exact: true })).toBeVisible()
    const token = await request.post('/api/v1/tokens', {
      headers: { origin: 'http://127.0.0.1:3000', 'idempotency-key': crypto.randomUUID() },
      data: { name: 'Clipper test', password: 'correct-horse-battery-staple', scopes: ['notes:write', 'media:write'] }
    })
    expect(token.status(), await token.text()).toBe(201)
    const secret = (await token.json()).secret
    const source = await context.newPage()
    // Clip a separate origin so the installed app's service worker only controls the app.
    await source.goto('http://localhost:3000/test/clip-page.html')
    await source.locator('#selection').evaluate(element => {
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(element)
      selection?.removeAllRanges()
      selection?.addRange(range)
    })
    const popup = await context.newPage()
    await popup.addInitScript(() => {
      const query = chrome.tabs.query
      chrome.tabs.query = async () => {
        const tabs = await query({})
        const source = tabs.find((tab) => tab.url?.endsWith('/test/clip-page.html'))
        return [{ id: source!.id! }]
      }
    })
    await popup.goto('chrome-extension://loaemoooabinaaoghimmpmfbodkllpbj/popup.html')
    await popup.getByText('Server and token', { exact: true }).click()
    await popup.getByLabel('Server address').fill('http://127.0.0.1:3000')
    await popup.getByLabel('Personal API token').fill(secret)
    await popup.getByRole('button', { name: 'Save settings' }).click()
    await expect(popup.getByRole('status')).toContainText('Settings saved', { timeout: 5000 })
    await expect(popup.locator('#images input[type="checkbox"]')).toHaveCount(1, { timeout: 5000 })
    await popup.locator('#images input[type="checkbox"]').check()
    await popup.getByRole('button', { name: 'Save to Pinlea' }).click()
    await expect(popup.getByRole('status')).toContainText('Saved to Pinlea', { timeout: 60000 })
    const notes = await (await request.get('/api/v1/notes')).json()
    expect(notes.notes).toHaveLength(1)
    expect(notes.notes[0]).toMatchObject({ title: 'Synthetic clip page', attachmentIds: expect.any(Array) })
    expect(notes.notes[0].attachmentIds).toHaveLength(1)
    expect(notes.notes[0].plainText).toContain('Selected synthetic text')
    expect(await source.content()).not.toContain(secret)
  } finally {
    await context.close()
  }
})
