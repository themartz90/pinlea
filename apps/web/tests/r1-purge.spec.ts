import { expect, test } from '@playwright/test'

for (const expired of [false, true]) {
  test(`preserves an offline draft after purge (${expired ? 'expired replay' : 'tombstone replay'})`, async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const origin = 'http://127.0.0.1:5173'
    const base = 'http://127.0.0.1:3000'
    await context.request.post(`${base}/test/reset`, { headers: { origin } })
    await context.request.post(`${base}/api/v1/auth/setup`, { headers: { origin }, data: { username: 'purge', displayName: 'Synthetic purge', password: 'synthetic-purge-password' } })
    const create = await context.request.post(`${base}/api/v1/notes`, { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { type: 'text', title: 'Retired note', content: { format: 'markdown', value: 'Committed base' } } })
    expect(create.status()).toBe(201)
    const note = await create.json()
    await page.goto('/')
    await expect(page.locator('.note-card').filter({ hasText: 'Retired note' })).toBeVisible()
    await expect(page.locator('.sync-status')).toHaveText('Synced')
    await context.setOffline(true)
    await page.locator('.note-card').filter({ hasText: 'Retired note' }).locator('.note-open').click()
    await page.locator('.ProseMirror').click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type('Exact unsent draft survives permanent purge')
    await page.getByRole('button', { name: 'Close editor' }).click()
    await expect(page.locator('.note-card')).toContainText('Exact unsent draft survives permanent purge')
    let revision = 1
    if (expired) {
      const update = await context.request.patch(`${base}/api/v1/notes/${note.id}`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': '"1"' }, data: { title: 'Remote change before purge' } })
      expect(update.status()).toBe(200)
      revision = 2
    }
    const purged = await context.request.post(`${base}/api/v1/notes/${note.id}/purge`, { headers: { origin, 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` } })
    expect(purged.status()).toBe(200)
    await context.setOffline(false)
    await expect(page.locator('.conflict-banner')).toBeVisible()
    await page.getByRole('button', { name: 'Compare conflict' }).click()
    await expect(page.locator('.conflict-view')).toContainText('Exact unsent draft survives permanent purge')
    const recreate = await context.request.post(`${base}/api/v1/notes`, { headers: { origin, 'idempotency-key': crypto.randomUUID() }, data: { id: note.id, type: 'text', title: 'Must not resurrect' } })
    expect((await recreate.json()).code).toBe('NOTE_DELETED')
    const snapshot = await context.request.get(`${base}/api/v1/sync/bootstrap`)
    expect((await snapshot.json()).notes).toEqual([])
    await context.close()
  })
}
