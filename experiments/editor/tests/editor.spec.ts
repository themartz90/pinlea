import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Editor feasibility' })).toBeVisible()
})

test('switches between rich text and Markdown without losing supported formatting', async ({ page }) => {
  await expect(page.getByRole('heading', { name: 'Nákupní seznam', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: 'Markdown source' }).click()
  await expect(page.getByTestId('source-editor')).toHaveValue(/<u>podtržení<\/u>/)
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()
  await expect(page.locator('u')).toHaveText('podtržení')
})

test('keeps the exact source draft after a failed conversion', async ({ page }) => {
  await page.getByRole('button', { name: 'Markdown source' }).click()
  const source = page.getByTestId('source-editor')
  const invalid = `${await source.inputValue()}\n\n<script>window.compromised = true</script>`
  await source.fill(invalid)
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()

  await expect(page.getByRole('alert')).toContainText('Unsupported Markdown')
  await expect(source).toHaveValue(invalid)
  await expect(page.getByTestId('rich-editor')).toHaveCount(0)

  await source.fill('# Recovered\n\nThe draft stayed available.')
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Recovered' })).toBeVisible()
})

test('supports undo and redo after typing', async ({ page }) => {
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Browser edit')
  await expect(editor).toContainText('Browser edit')
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(editor).not.toContainText('Browser edit')
  await page.getByRole('button', { name: 'Redo', exact: true }).click()
  await expect(editor).toContainText('Browser edit')
})

test('sanitizes pasted HTML and preserves safe formatting', async ({ page }) => {
  await page.evaluate(() => {
    window.compromised = false
  })
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', '<strong>Pasted safely</strong><a href="ftp://example.com/file">FTP link</a><a href="/relative">Relative link</a><a href="https://example.com">Safe link</a><img src=x onerror="window.compromised = true"><script>window.compromised = true</script>')
    clipboardData.setData('text/plain', 'Pasted safely')
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })

  await expect(editor.locator('strong').filter({ hasText: 'Pasted safely' })).toHaveText('Pasted safely')
  await expect(editor.locator('img, script, a[href^="ftp:"], a[href="/relative"]')).toHaveCount(0)
  await expect(editor.locator('a[href="https://example.com"]')).toHaveText('Safe link')
  expect(await page.evaluate(() => window.compromised)).toBe(false)
  await page.getByRole('button', { name: 'Markdown source' }).click()
  await page.getByRole('button', { name: 'Rich text', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('commits Czech composition text and keeps undo usable', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'CDP composition check uses Chromium')
  const editor = page.locator('.ProseMirror')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  const session = await page.context().newCDPSession(page)
  await session.send('Input.imeSetComposition', {
    text: 'Příliš žluťoučký kůň',
    selectionStart: 20,
    selectionEnd: 20,
    replacementStart: 0,
    replacementEnd: 0,
  })
  await session.send('Input.insertText', { text: 'Příliš žluťoučký kůň' })
  await expect(editor).toContainText('Příliš žluťoučký kůň')
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(editor).not.toContainText('Příliš žluťoučký kůň')
})
