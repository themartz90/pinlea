import { expect, test, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:5173'
const password = 'correct-horse-battery-staple'
async function seed(page: Page) {
  expect((await page.request.post('http://127.0.0.1:3000/test/reset', { headers: { origin } })).ok()).toBe(true)
  expect((await page.request.post('/api/v1/auth/setup', {
    headers: { origin }, data: { username: 'dragtest', displayName: 'Drag test', password }
  })).ok()).toBe(true)
  for (let index = 0; index < 7; index++) {
    expect((await page.request.post('/api/v1/notes', {
      headers: { origin, 'idempotency-key': crypto.randomUUID() },
      data: { title: `Drag ${index}`, type: 'text', pinned: index === 6, content: { format: 'markdown', value: 'Visible note text.\n'.repeat(index % 3 + 1) } }
    })).ok()).toBe(true)
  }
  await page.goto('/')
  await expect(page.locator('.notes-groups .note-card')).toHaveCount(7)
}
function group(page: Page) { return page.locator('.notes-groups .notes-grid').last() }
function card(page: Page, title: string) { return group(page).locator('.note-card-wrap').filter({ has: page.locator('.card-title', { hasText: title }) }) }
async function order(page: Page) { return group(page).locator('.card-title').allTextContents() }

for (const layout of ['Masonry view', 'Aligned grid view', 'List view']) {
  test(`cards reflow before release and commit the visible order in ${layout}`, async ({ page, browser }) => {
    await seed(page)
    await page.locator('summary[aria-label="View options"]').click()
    await page.getByRole('button', { name: layout, exact: true }).click()
    await page.locator('summary[aria-label="View options"]').click()
    await page.evaluate(() => document.fonts.ready)
    // Keep both cards clear of the sticky header and the edge-scroll area during the gesture.
    await card(page, 'Drag 0').evaluate(element => window.scrollBy(0, element.getBoundingClientRect().top - 140))
    const before = await card(page, 'Drag 0').boundingBox()
    const source = await card(page, 'Drag 2').locator('.note-open').boundingBox()
    let requests = 0
    page.on('request', request => { if (request.url().endsWith('/reorder')) requests++ })
    await page.mouse.move(source!.x + 20, source!.y + 15)
    await page.mouse.down()
    await page.mouse.move(before!.x + 20, before!.y + 20, { steps: 8 })
    await expect.poll(() => order(page)).toEqual(['Drag 2', 'Drag 0', 'Drag 1', 'Drag 3', 'Drag 4', 'Drag 5'])
    await expect(page.locator('.note-drag-preview')).toBeVisible()
    for (const offset of [0.5, -0.5, 1, -1, 0]) {
      await page.mouse.move(before!.x + 20 + offset, before!.y + 20 + offset)
      await expect.poll(() => order(page)).toEqual(['Drag 2', 'Drag 0', 'Drag 1', 'Drag 3', 'Drag 4', 'Drag 5'])
    }
    await expect.poll(async () => {
      const box = await card(page, 'Drag 0').boundingBox()
      return Math.abs(box!.x - before!.x) + Math.abs(box!.y - before!.y)
    }).toBeGreaterThan(20)
    expect(requests).toBe(0)
    await page.mouse.up()
    await expect(page.locator('.note-drag-preview')).toHaveCount(0)
    await expect.poll(() => requests).toBe(1)
    await expect.poll(async () => (await page.request.get('/api/v1/search?sort=manual')).json().then(data => data.notes.filter((note: { pinned: boolean }) => !note.pinned).map((note: { title: string }) => note.title))).toEqual(await order(page))
    await page.reload()
    await expect.poll(() => order(page)).toEqual(['Drag 2', 'Drag 0', 'Drag 1', 'Drag 3', 'Drag 4', 'Drag 5'])
    const second = await browser.newContext()
    expect((await second.request.post(origin + '/api/v1/auth/login', { headers: { origin }, data: { username: 'dragtest', password } })).ok()).toBe(true)
    const other = await second.newPage()
    await other.goto(origin)
    await expect.poll(() => order(other)).toEqual(await order(page))
    await second.close()
  })
}

test('cancelling a live rearrangement restores the board and crossing the pinned section cannot commit', async ({ page }) => {
  await seed(page)
  const original = await order(page)
  async function begin() {
    const source = await card(page, 'Drag 2').locator('.note-open').boundingBox()
    const target = await card(page, 'Drag 0').boundingBox()
    await page.mouse.move(source!.x + 20, source!.y + 15)
    await page.mouse.down()
    await page.mouse.move(target!.x + 20, target!.y + 15, { steps: 8 })
    await expect.poll(() => order(page)).not.toEqual(original)
  }
  let requests = 0
  page.on('request', request => { if (request.url().endsWith('/reorder')) requests++ })
  await begin()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(() => order(page)).toEqual(original)
  expect(requests).toBe(0)
  await begin()
  const pinned = await page.locator('.notes-groups .notes-grid').first().boundingBox()
  await page.mouse.move(pinned!.x + 20, pinned!.y + 20)
  await page.mouse.up()
  await expect.poll(() => order(page)).toEqual(original)
  expect(requests).toBe(0)
  await page.evaluate(() => { document.body.style.paddingBottom = '1200px' })
  await begin()
  await page.mouse.wheel(0, 1200)
  await expect.poll(async () => (await group(page).boundingBox())!.y).toBeLessThan(-400)
  await expect(page.locator('.note-drag-preview')).toBeVisible()
  await page.mouse.up()
  await expect.poll(() => order(page)).toEqual(original)
  expect(requests).toBe(0)
  await page.evaluate(() => { document.body.style.paddingBottom = '' })
  await card(page, 'Drag 2').locator('.note-open').click()
  await expect(page.getByRole('dialog', { name: 'Edit note' })).toBeVisible()
})

test('phone long holds move a full-width card and reflow the board before release', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: origin, hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })
  const page = await context.newPage()
  await seed(page)
  await card(page, 'Drag 1').scrollIntoViewIfNeeded()
  const source = await card(page, 'Drag 1').locator('.note-open').boundingBox()
  const target = await card(page, 'Drag 0').boundingBox()
  const width = await card(page, 'Drag 1').locator('.note-card').evaluate(element => element.getBoundingClientRect().width)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: source!.x + 15, y: source!.y + 15 }] })
  await page.waitForTimeout(400)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: target!.x + 15, y: target!.y + 15 }] })
  await expect.poll(() => order(page)).toEqual(['Drag 1', 'Drag 0', 'Drag 2', 'Drag 3', 'Drag 4', 'Drag 5'])
  await expect(page.locator('.note-drag-preview')).toBeVisible()
  expect(await page.locator('.note-drag-preview .note-card').evaluate(element => element.getBoundingClientRect().width)).toBeCloseTo(width, 0)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect(page.locator('.note-drag-preview')).toHaveCount(0)
  await expect.poll(async () => (await page.request.get('/api/v1/search?sort=manual')).json().then(data => data.notes.filter((note: { pinned: boolean }) => !note.pinned).map((note: { title: string }) => note.title))).toEqual(await order(page))
  await context.close()
})

test('dragging near the screen edge scrolls the board and Escape retains saved order with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await seed(page)
  await page.locator('summary[aria-label="View options"]').click()
  await page.getByRole('button', { name: 'List view', exact: true }).click()
  await page.locator('summary[aria-label="View options"]').click()
  await card(page, 'Drag 0').scrollIntoViewIfNeeded()
  const source = await card(page, 'Drag 0').locator('.note-open').boundingBox()
  const initialScroll = await page.evaluate(() => scrollY)
  await page.mouse.move(source!.x + 20, source!.y + 15)
  await page.mouse.down()
  await page.mouse.move(source!.x + 20, page.viewportSize()!.height - 10, { steps: 5 })
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(initialScroll + 30)
  expect(await group(page).evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(() => order(page)).toEqual(['Drag 0', 'Drag 1', 'Drag 2', 'Drag 3', 'Drag 4', 'Drag 5'])
})
