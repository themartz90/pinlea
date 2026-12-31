import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded, navigateTo } from './ux1-helpers'

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: 'http://127.0.0.1:5173' } })).status()).toBe(200)
})

for (const mode of ['light', 'dark'] as const) test(`recovers an uncertain import after reload in ${mode} settings`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: mode })
  if (mode === 'dark') await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.getByLabel('Display name').fill('Synthetic import owner')
  await page.getByLabel('Username').fill('import-owner')
  await page.getByLabel('Password').fill('synthetic-browser-password')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Uncertain import source')
  await page.getByLabel('New note text').fill('Retained across a lost response')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.note-card').filter({ hasText: 'Uncertain import source' })).toBeVisible()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const archive = await (await page.request.get('/api/v1/export?format=json')).body()
  await navigateTo(page, 'Settings')
  await page.getByLabel('ZIP archive').setInputFiles({ name: 'synthetic.zip', mimeType: 'application/zip', buffer: archive })
  await page.getByRole('button', { name: 'Preview import' }).click()
  await expect(page.locator('.import-preview')).toContainText('1 note to import')
  await page.getByText('Preview note titles').click()
  await expect(page.locator('.import-preview li')).toHaveText('Uncertain import source')
  let loseResponse = true
  await page.route(/\/api\/v1\/imports\?/, async (route) => {
    if (!loseResponse) { await route.continue(); return }
    loseResponse = false
    const response = await route.fetch()
    expect(response.status()).toBe(201)
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'UNCERTAIN_IMPORT', message: 'The import response was lost.' }) })
  })
  await page.getByRole('button', { name: 'Apply import', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('The import response was lost.')
  await page.reload()
  await navigateTo(page, 'Settings')
  await expect(page.getByLabel('Previous imports').locator('option')).toHaveCount(2)
  await page.getByLabel('ZIP archive').setInputFiles({ name: 'synthetic.zip', mimeType: 'application/zip', buffer: archive })
  await page.getByRole('button', { name: 'Preview import' }).click()
  await page.getByRole('button', { name: 'Apply import', exact: true }).click()
  await expect(page.locator('.import-progress')).toContainText('succeeded: 1/1')
  const jobs = await (await page.request.get('/api/v1/imports')).json()
  expect(jobs.imports).toHaveLength(1)
  expect(jobs.imports[0]).toMatchObject({ sourceState: 'deleted', retryAvailable: false, retainedSourceBytes: 0 })
  await page.screenshot({ path: test.info().outputPath(`r2-settings-${mode}.png`), fullPage: true })
  const dimensions = await page.evaluate(() => ({ width: window.innerWidth, document: document.documentElement.scrollWidth,
    overflow: [...document.querySelectorAll('main, section, input, select, .workspace, .sidebar, .settings-page')].map((element) => ({ tag: element.tagName, class: element.className, width: element.getBoundingClientRect().width, left: element.getBoundingClientRect().left, scroll: element.scrollWidth })).filter((element) => element.left + element.width > window.innerWidth + 1) }))
  expect(dimensions.document, JSON.stringify(dimensions)).toBeLessThanOrEqual(dimensions.width)
})
