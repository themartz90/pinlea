import { expect, test } from '@playwright/test'
import { ensureQuickCaptureExpanded, openPopover } from './ux1-helpers'
test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:3000/test/reset', { headers: { origin: test.info().project.use.baseURL as string } })).status()).toBe(200)
})

for (const stopSource of ['button', 'recorder'] as const) {
test(`records, uploads, and plays back audio when stopped by the ${stopSource}`, async ({ page }) => {
  await page.addInitScript(() => {
    window.MediaRecorder = class extends MediaRecorder {
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        super(stream, options)
        window.addEventListener('end-test-recording', () => this.stop(), { once: true })
      }
    }
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      const oscillator = context.createOscillator()
      const destination = context.createMediaStreamDestination()
      oscillator.connect(destination)
      oscillator.start()
      return destination.stream
    }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Audio note')
  await page.getByLabel('New note text').fill('Recording test')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Audio note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Record audio', exact: true }).click()
  const recorder = page.locator('.audio-recorder')
  await recorder.getByRole('button', { name: 'Record audio', exact: true }).click()
  await expect(recorder.getByRole('button', { name: 'Recording…', exact: true })).toBeVisible()
  await page.waitForTimeout(350)
  if (stopSource === 'button') await recorder.getByRole('button', { name: 'Stop recording', exact: true }).click()
  else await page.evaluate(() => window.dispatchEvent(new Event('end-test-recording')))
  await expect(page.getByLabel('Recorded audio')).toBeVisible()
  await expect(recorder.getByRole('button', { name: 'Stop recording' })).toBeDisabled()
  await expect(recorder.getByRole('button', { name: 'Record audio', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  const id = await page.locator('.note-card').filter({ hasText: 'Audio note' }).getAttribute('data-note-id')
  await expect.poll(async () => {
    const note = await (await page.request.get(`/api/v1/notes/${id}`)).json()
    return note.audioAttachmentId
  }).toBeTruthy()
  await page.locator('.note-card').filter({ hasText: 'Audio note' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Remove audio', exact: true }).click()
  await page.getByRole('button', { name: 'Close editor' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => {
    const note = await (await page.request.get(`/api/v1/notes/${id}`)).json()
    return note.audioAttachmentId
  }).toBeNull()
})
}

test('reports denied microphone permission without changing note text', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError')
    }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Set up Pinlea' })).toBeVisible()
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Denied audio')
  await page.getByLabel('New note text').fill('Unchanged text')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await expect(page.locator('.sync-status')).toHaveText('Synced')
  await page.locator('.note-card').filter({ hasText: 'Denied audio' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Record audio', exact: true }).click()
  await page.locator('.audio-recorder').getByRole('button', { name: 'Record audio', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Microphone permission was denied')
  await expect(page.locator('.rich-editor')).toContainText('Unchanged text')
})

test('cancels recording without uploading audio', async ({ page }) => {
  let uploads = 0
  page.on('request', (request) => { if (request.url().includes('/api/v1/uploads')) uploads += 1 })
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext()
      const oscillator = context.createOscillator()
      const destination = context.createMediaStreamDestination()
      oscillator.connect(destination)
      oscillator.start()
      return destination.stream
    }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Display name').fill('Martin')
  await page.getByLabel('Username').fill('martin')
  await page.getByLabel('Password').fill('correct-horse-battery-staple')
  await page.getByRole('button', { name: 'Create owner account' }).click()
  await ensureQuickCaptureExpanded(page)
  await page.getByLabel('New note title').fill('Cancelled audio')
  await page.getByLabel('New note text').fill('No recording')
  await page.getByRole('button', { name: 'Close capture' }).click()
  await page.locator('.note-card').filter({ hasText: 'Cancelled audio' }).locator('.note-open').click()
  await openPopover(page, 'Images, drawing and audio')
  await page.getByRole('button', { name: 'Record audio', exact: true }).click()
  const recorder = page.locator('.audio-recorder')
  await recorder.getByRole('button', { name: 'Record audio', exact: true }).click()
  await expect(recorder.getByRole('button', { name: 'Recording…', exact: true })).toBeVisible()
  await recorder.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(recorder).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(uploads).toBe(0)
  await expect(page.getByLabel('Recorded audio')).toHaveCount(0)
})
