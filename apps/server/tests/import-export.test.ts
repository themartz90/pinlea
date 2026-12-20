import { sql } from 'kysely'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { readArchive } from '../src/archive'
import { cancelImport, processImports, retryImport, startImport, recordImportProgress, previewImport } from '../src/import'
import { exportAccount } from '../src/export'
import { createNote, reconcileRetiredNotes, purgeNote } from '../src/notes'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeImportIdentities } from '../../../packages/db/src/migrations/012-retention-identities'
import { importOperationKey } from '../src/import-retention'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-import-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let png: Buffer
let sequence = 0
let media: Awaited<ReturnType<typeof mkdtempDisposable>>
let config: ServerConfig
function key() { sequence += 1; return `import-operation-${sequence}` }
beforeAll(async () => {
  media = await mkdtempDisposable(join(tmpdir(), 'openkeep-import-export-'))
  config = {
    port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
    tokenSecret: 'synthetic-import-token', trustProxy: false, loginRateLimit: 100,
    trashRetentionDays: 7, mediaRoot: media.path, staticRoot: null
  }
  png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 100, b: 50, alpha: 1 } } }).png().toBuffer()
  database = await createTestDatabase()
})
beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  app = await buildApp({ db: database.db, config })
  await app.ready()
  await createAccount(database.db, { username: 'martin', displayName: 'Martin', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})
afterEach(async () => { await app.close() })
afterAll(async () => {
  try { await database?.stop() }
  finally { await media?.remove() }
})

async function sourceArchive() {
  const label = await app.inject({ method: 'POST', url: '/api/v1/labels', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: 'Portable' } })
  const upload = await app.inject({
    method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { filename: 'image.png', mediaType: 'image/png', kind: 'image', size: png.length }
  })
  const mediaId = upload.json().uploadId
  await app.inject({ method: 'PUT', url: `/api/v1/uploads/${mediaId}/content`, headers: { origin, cookie, 'content-type': 'image/png' }, payload: png })
  await app.inject({ method: 'POST', url: `/api/v1/uploads/${mediaId}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
  const note = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: {
      type: 'text', title: 'Round trip', content: { format: 'markdown', value: 'Portable content' }, labelIds: [label.json().id],
      attachmentIds: [mediaId], color: 'mint', pinned: true,
      drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: mediaId, strokes: [] }
    }
  })
  await app.inject({ method: 'PATCH', url: `/api/v1/notes/${note.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { title: 'Round trip edited' } })
  const reminder = await app.inject({
    method: 'POST', url: '/api/v1/reminders', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { noteId: note.json().id, localDateTime: '2030-01-01T09:00', timeZone: 'Europe/Prague', recurrence: { frequency: 'weekly', interval: 365 } }
  })
  const snoozed = await app.inject({
    method: 'POST', url: `/api/v1/reminders/${reminder.json().id}/snooze`,
    headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { minutes: 10 }
  })
  expect(snoozed.statusCode).toBe(200)
  return (await app.inject({ url: '/api/v1/export?format=json', headers: { cookie } })).rawPayload
}

async function importedAccount() {
  await createAccount(database.db, { username: 'imported', displayName: 'Imported', password })
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'imported', password } })
  const header = login.headers['set-cookie']
  return (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
}

describe('portable import and export', () => {
  it('preserves Takeout JSON text, uppercase colors, nested checklist metadata and trash timestamps', async () => {
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const createdAt = '2025-02-03T04:05:06.000Z'
    const updatedAt = '2025-02-04T05:06:07.000Z'
    const archive = Buffer.from(zipSync({
      'Keep/nested.html': strToU8('<html><body><ul><li>Parent<ul><li>Child<ul><li>Grandchild</li></ul></li></ul></li><li>Other</li></ul></body></html>'),
      'Keep/nested.json': strToU8(JSON.stringify({ title: 'Nested metadata', color: 'YELLOW', isTrashed: true, createdTimestampUsec: Date.parse(createdAt) * 1000, editedTimestampUsec: Date.parse(updatedAt) * 1000,
        listContent: [{ text: 'Parent JSON', isChecked: false }, { text: 'Child JSON', isChecked: true }, { text: 'Grandchild JSON', isChecked: true }, { text: 'Other JSON', isChecked: false }] })),
      'Keep/text.html': strToU8('<html><body>HTML wrapper and footer</body></html>'),
      'Keep/text.json': strToU8(JSON.stringify({ title: 'JSON body', textContent: 'Exact JSON body', color: 'BLUE' }))
    }))
    const started = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    expect(await processImports(database.db, config.mediaRoot)).toBe(1)
    expect((await database.db.selectFrom('imports').select('status').where('id', '=', started.id).executeTakeFirstOrThrow()).status).toBe('succeeded')
    const nested = await database.db.selectFrom('notes').selectAll().where('title', '=', 'Nested metadata').executeTakeFirstOrThrow()
    const items = nested.checklist as Array<{ id: string; parentId: string | null; text: string; checked: boolean }>
    expect(items.map((item) => [item.text, item.checked, item.parentId])).toEqual([
      ['Parent JSON', false, null], ['Child JSON', true, items[0]!.id], ['Grandchild JSON', true, items[1]!.id], ['Other JSON', false, null]
    ])
    expect(nested.color).toBe('amber')
    expect(nested.created_at.toISOString()).toBe(createdAt)
    expect(nested.updated_at.toISOString()).toBe(updatedAt)
    expect(nested.trashed_at?.toISOString()).toBe(updatedAt)
    const text = await database.db.selectFrom('notes').select(['plain_text', 'color']).where('title', '=', 'JSON body').executeTakeFirstOrThrow()
    expect(text).toEqual({ plain_text: 'Exact JSON body', color: 'sky' })
  })
  it('reports unsupported fields before apply and rejects JSON-only Takeout and malformed metadata without staging', async () => {
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const jsonOnly = Buffer.from(zipSync({ 'Keep/only.json': strToU8(JSON.stringify({ title: 'JSON-only unsupported', textContent: 'Synthetic' })) }))
    expect(await previewImport('takeout', jsonOnly)).toMatchObject({ canApply: false, total: 0, warnings: [expect.stringContaining('JSON-only')] })
    await expect(startImport(database.db, owner.id, 'takeout', jsonOnly, config.mediaRoot, false)).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
    const archive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({ version: 2, notes: [{ id: 'unsupported-note', type: 'text', title: 'Warnings', customFlag: true, document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } } }] })) }))
    expect(await previewImport('openkeep', archive)).toMatchObject({ canApply: true, warnings: [expect.stringContaining('customFlag')] })
    await expect(startImport(database.db, owner.id, 'openkeep', archive, config.mediaRoot, false)).rejects.toMatchObject({ code: 'IMPORT_REVIEW_REQUIRED' })
    const malformed = Buffer.from(zipSync({ 'manifest.json': strToU8('{') }))
    await expect(previewImport('openkeep', malformed)).rejects.toMatchObject({ statusCode: 422, code: 'INVALID_IMPORT' })
    expect(await database.db.selectFrom('imports').select('id').execute()).toHaveLength(0)
  })
  it('serializes an overlapping duplicate import with purge before exposing its first status', async () => {
    await mkdir(config.mediaRoot, { recursive: true })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const phrase = 'Concurrent retired source title'
    const archive = Buffer.from(zipSync({ [`Keep/${phrase}.html`]: strToU8(`<html><title>${phrase}</title><body>Source</body></html>`) }))
    const first = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    await processImports(database.db, config.mediaRoot)
    const row = await database.db.selectFrom('imports').select('report').where('id', '=', first.id).executeTakeFirstOrThrow()
    const id = (row.report as Array<{ noteId: string }>)[0]!.noteId
    let unlock!: () => void
    let locked!: () => void
    const lockReady = new Promise<void>((resolve) => { locked = resolve })
    const release = new Promise<void>((resolve) => { unlock = resolve })
    const purging = database.db.transaction().execute(async (trx) => {
      await purgeNote(trx, owner.id, id, 1, key())
      locked()
      await release
    })
    await lockReady
    const starting = startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    try {
      await expect.poll(async () => {
        const waiting = await sql<{ count: string }>`SELECT count(*) FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%owner_streams%'`.execute(database.db)
        return Number(waiting.rows[0]!.count)
      }).toBeGreaterThan(0)
      expect(await database.db.selectFrom('imports').select('id').execute()).toHaveLength(1)
    } finally { unlock() }
    await purging
    const duplicate = await starting
    expect((await app.inject({ url: `/api/v1/imports/${duplicate.id}`, headers: { cookie } })).body).not.toContain(phrase)
  })
  it('scrubs a retired duplicate before its first queued or cancelled status', async () => {
    await mkdir(config.mediaRoot, { recursive: true })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const phrase = 'Retired source private title'
    const archive = Buffer.from(zipSync({ [`Keep/${phrase}.html`]: strToU8(`<html><title>${phrase}</title><body>Source</body></html>`) }))
    const first = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    await processImports(database.db, config.mediaRoot)
    const row = await database.db.selectFrom('imports').select('report').where('id', '=', first.id).executeTakeFirstOrThrow()
    const id = (row.report as Array<{ noteId: string }>)[0]!.noteId
    expect((await app.inject({ method: 'POST', url: `/api/v1/notes/${id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })).statusCode).toBe(200)
    const duplicate = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    const queued = await app.inject({ url: `/api/v1/imports/${duplicate.id}`, headers: { cookie } })
    expect(queued.json().status).toBe('queued')
    expect(queued.body).not.toContain(phrase)
    await cancelImport(database.db, owner.id, duplicate.id, key())
    const cancelled = await app.inject({ url: `/api/v1/imports/${duplicate.id}`, headers: { cookie } })
    expect(cancelled.json().status).toBe('cancelled')
    expect(cancelled.body).not.toContain(phrase)
  })

  it('recovers all legacy source tombstones before sanitizing a pending duplicate in one pass', async () => {
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const noteId = randomUUID()
    await database.db.insertInto('retired_ids').values({ owner_id: owner.id, id: noteId }).execute()
    const pendingId = '00000000-0000-4000-8000-000000000001'
    const completedId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const externalId = 'Keep/Legacy first-pass private title.html'
    for (const [id, note, status] of [[pendingId, undefined, 'queued'], [completedId, noteId, 'succeeded']] as const) {
      await database.db.insertInto('imports').values({ owner_id: owner.id, id, kind: 'takeout', status,
        report: JSON.stringify([{ externalId, title: 'Legacy first-pass private title', status: note ? 'imported' : 'pending', ...(note ? { noteId: note } : {}), warnings: [] }]) }).execute()
    }
    await reconcileRetiredNotes(database.db)
    for (const id of [pendingId, completedId]) {
      const status = await app.inject({ url: `/api/v1/imports/${id}`, headers: { cookie } })
      expect(status.body).not.toContain('Legacy first-pass private title')
      expect(status.json().report[0].noteId).toBe(noteId)
    }
  })
  it('migrates content-bearing import operation keys without breaking lost-ack retries', async () => {
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const importId = randomUUID()
    const value = 'takeout-Legacy private filename.html'
    const input = { id: randomUUID(), type: 'text' as const, title: 'Legacy imported note' }
    const original = await createNote(database.db, owner.id, input, `import-${importId}-${value}`.slice(0, 128))
    const legacyKey = `import-${importId}-${value}`.slice(0, 128)
    await database.db.updateTable('operation_receipts').set({ operation_id: legacyKey }).where('operation_id', '=', importOperationKey(importId, value)).execute()
    await sql`UPDATE events SET operation_id = ${legacyKey} WHERE operation_id = ${importOperationKey(importId, value)}`.execute(database.db)
    await normalizeImportIdentities(database.db)
    const retry = await createNote(database.db, owner.id, input, importOperationKey(importId, value))
    expect(retry).toEqual(original)
    expect(await createNote(database.db, owner.id, input, legacyKey)).toEqual(original)
    expect(JSON.stringify(await database.db.selectFrom('operation_receipts').selectAll().execute())).not.toContain('Legacy private filename')
    expect(JSON.stringify(await database.db.selectFrom('events').selectAll().execute())).not.toContain('Legacy private filename')
  })
  it('scrubs purged Takeout report content, fences stale progress and keeps source deduplication', async () => {
    await mkdir(config.mediaRoot, { recursive: true })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const phrase = 'R1 imported private title'
    const archive = Buffer.from(zipSync({ [`Keep/${phrase}.html`]: strToU8(`<html><head><title>${phrase}</title></head><body>Private source text</body></html>`) }))
    const started = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    await processImports(database.db, config.mediaRoot)
    const row = await database.db.selectFrom('imports').selectAll().where('id', '=', started.id).executeTakeFirstOrThrow()
    const staleReport = row.report as Array<{ externalId: string; title: string; status: 'imported'; noteId: string; warnings: string[] }>
    expect(staleReport[0]!.title).toContain(phrase)
    const id = staleReport[0]!.noteId
    const purged = await app.inject({ method: 'POST', url: `/api/v1/notes/${id}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })
    expect(purged.statusCode).toBe(200)
    const lease = randomUUID()
    await database.db.updateTable('imports').set({ status: 'running', source_state: 'ready', lease_token: lease, lease_until: new Date(Date.now() + 60_000) }).where('id', '=', started.id).execute()
    await recordImportProgress(database.db, owner.id, started.id, staleReport, lease)
    const status = await app.inject({ url: `/api/v1/imports/${started.id}`, headers: { cookie } })
    expect(status.body).not.toContain(phrase)
    expect(status.json().report[0]).toMatchObject({ title: 'Deleted note', noteId: id })
    for (const table of ['events', 'operation_receipts', 'import_provenance'] as const) {
      expect(JSON.stringify(await database.db.selectFrom(table).selectAll().execute())).not.toContain(phrase)
    }
    const again = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    await processImports(database.db, config.mediaRoot)
    expect(await database.db.selectFrom('notes').selectAll().execute()).toEqual([])
    expect((await app.inject({ url: `/api/v1/imports/${again.id}`, headers: { cookie } })).body).not.toContain(phrase)
  })

  it('reclaims an expired import without committing stale notes, progress or failure', async () => {
    const owner = await database.db.selectFrom('users').select('id').executeTakeFirstOrThrow()
    const archive = Buffer.from(zipSync({ 'Keep/lease.html': strToU8('<html><title>Leased import</title><body>One note</body></html>') }))
    const job = await startImport(database.db, owner.id, 'takeout', archive, config.mediaRoot, false)
    const expired = await processImports(database.db, config.mediaRoot, { afterMediaStaged: async () => {
      await database.db.updateTable('imports').set({ lease_until: new Date(0) }).where('id', '=', job.id).execute()
    } })
    expect(expired).toBe(0)
    const row = await database.db.selectFrom('imports').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow()
    expect(row).toMatchObject({ status: 'running', progress: 0, error: null, source_state: 'ready' })
    await expect(recordImportProgress(database.db, owner.id, job.id, [], row.lease_token!)).rejects.toMatchObject({ code: 'IMPORT_LEASE_LOST' })
    expect(await database.db.selectFrom('notes').select('id').execute()).toHaveLength(0)
    expect(await processImports(database.db, config.mediaRoot)).toBe(1)
    expect(await database.db.selectFrom('notes').select('id').execute()).toHaveLength(1)
    expect(await database.db.selectFrom('imports').select('status').where('id', '=', job.id).executeTakeFirstOrThrow()).toEqual({ status: 'succeeded' })
  })

  it('scrubs a legacy retired import report and restores its content-free source tombstone', async () => {
    await mkdir(config.mediaRoot, { recursive: true })
    const owner = await database.db.selectFrom('users').select('id').where('username', '=', 'martin').executeTakeFirstOrThrow()
    const id = randomUUID()
    const importId = randomUUID()
    await database.db.insertInto('retired_ids').values({ owner_id: owner.id, id }).execute()
    await database.db.insertInto('imports').values({ owner_id: owner.id, id: importId, kind: 'takeout', status: 'succeeded', report: JSON.stringify([{ externalId: 'Keep/Legacy private title.html', title: 'Legacy private title', status: 'imported', noteId: id, warnings: ['Legacy private title'] }]) }).execute()
    await reconcileRetiredNotes(database.db)
    const status = await app.inject({ url: `/api/v1/imports/${importId}`, headers: { cookie } })
    expect(status.body).not.toContain('Legacy private title')
    expect((await database.db.selectFrom('import_provenance').selectAll().execute())[0]).toMatchObject({ note_id: id, external_id: expect.stringMatching(/^source:[a-f0-9]{64}$/) })
  })

  it('round-trips canonical content, media, labels, reminders and history without reusing IDs', async () => {
    const archive = await sourceArchive()
    const manifest = JSON.parse((await readArchive(archive)).get('manifest.json')!.toString())
    expect(manifest.notes).toHaveLength(1)
    expect(manifest.revisions).toHaveLength(1)
    expect(manifest.reminders).toHaveLength(1)
    const otherCookie = await importedAccount()
    const preview = await app.inject({ method: 'POST', url: '/api/v1/imports/preview?kind=openkeep', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    expect(preview.json().total).toBe(1)
    const started = await app.inject({ method: 'POST', url: '/api/v1/imports?kind=openkeep&acceptWarnings=true', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    expect(started.statusCode, started.body).toBe(201)
    await expect.poll(async () => {
      const result = (await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie: otherCookie } })).json()
      if (result.status === 'failed') throw new Error(JSON.stringify(result))
      return result.status
    }).toBe('succeeded')
    const progress = await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie: otherCookie } })
    expect(progress.json()).toMatchObject({ status: 'succeeded', progress: 1, total: 1 })
    const notes = await app.inject({ url: '/api/v1/notes', headers: { cookie: otherCookie } })
    expect(notes.json().notes).toHaveLength(1)
    const imported = notes.json().notes[0]
    expect(imported.id).not.toBe(manifest.notes[0].id)
    expect(imported.title).toBe('Round trip edited')
    expect(imported.labelIds).toHaveLength(1)
    expect(imported.attachmentIds[0]).not.toBe(manifest.notes[0].attachmentIds[0])
    const full = await (await app.inject({ url: `/api/v1/notes/${imported.id}`, headers: { cookie: otherCookie } })).json()
    expect(full.drawing.backgroundAttachmentId).toBe(imported.attachmentIds[0])
    expect((await app.inject({ url: `/api/v1/notes/${imported.id}/history`, headers: { cookie: otherCookie } })).json().revisions).toHaveLength(1)
    const importedReminders = (await app.inject({ url: '/api/v1/reminders', headers: { cookie: otherCookie } })).json().reminders
    expect(importedReminders).toHaveLength(1)
    expect(importedReminders[0].recurrence).toEqual({ frequency: 'weekly', interval: 365 })
    expect(importedReminders[0].nextAt).toBe(manifest.reminders[0].nextAt)
    expect((await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie } })).statusCode).toBe(404)

    const duplicate = await app.inject({ method: 'POST', url: '/api/v1/imports?kind=openkeep&acceptWarnings=true', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    await expect.poll(async () => (await app.inject({ url: `/api/v1/imports/${duplicate.json().id}`, headers: { cookie: otherCookie } })).json().status).toBe('succeeded')
    const duplicateReport = await app.inject({ url: `/api/v1/imports/${duplicate.json().id}`, headers: { cookie: otherCookie } })
    expect(duplicateReport.json().report[0].status).toBe('duplicate')
    expect((await app.inject({ url: '/api/v1/notes', headers: { cookie: otherCookie } })).json().notes).toHaveLength(1)

    for (const format of ['markdown', 'text', 'html']) {
      const derived = await app.inject({ url: `/api/v1/export?format=${format}`, headers: { cookie } })
      const noteFile = [...(await readArchive(derived.rawPayload)).keys()].find((name) => name.startsWith('notes/'))
      expect(noteFile).toBeTruthy()
    }
  })

  it('imports Takeout metadata and rejects unsafe paths', async () => {
    const otherCookie = await importedAccount()
    const archive = Buffer.from(zipSync({
      'Takeout/Keep/Sample.html': strToU8('<html><head><title>Takeout sample</title></head><body><p>Hello<br>world</p><img src="image.png"></body></html>'),
      'Takeout/Keep/Sample.json': strToU8(JSON.stringify({ title: 'Metadata title', color: 'Green', isPinned: true, labels: [{ name: 'Imported label' }], createdTimestampUsec: 1600000000000000, editedTimestampUsec: 1600000001000000, collaborators: ['ignored@example.com'] })),
      'Takeout/Keep/image.png': png
    }))
    const preview = await app.inject({ method: 'POST', url: '/api/v1/imports/preview?kind=takeout', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    expect(preview.json().total).toBe(1)
    const started = await app.inject({ method: 'POST', url: '/api/v1/imports?kind=takeout&acceptWarnings=true', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    await expect.poll(async () => {
      const result = (await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie: otherCookie } })).json()
      if (result.status === 'failed') throw new Error(JSON.stringify(result))
      return result.status
    }).toBe('succeeded')
    const notes = await app.inject({ url: '/api/v1/notes', headers: { cookie: otherCookie } })
    expect(notes.json().notes[0]).toMatchObject({ title: 'Metadata title', color: 'mint', pinned: true, plainText: 'Hello\nworld' })
    expect(notes.json().notes[0].attachmentIds).toHaveLength(1)
    expect((await app.inject({ url: '/api/v1/labels', headers: { cookie: otherCookie } })).json().labels[0].name).toBe('Imported label')

    const unsafe = Buffer.from(zipSync({ '../escape.json': strToU8('{}') }))
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/imports/preview?kind=takeout', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: unsafe })
    expect(rejected.statusCode).toBe(422)
    expect(rejected.json().code).toBe('UNSAFE_ARCHIVE_PATH')
  })

  it('resolves same-named Takeout images relative to each note', async () => {
    const otherCookie = await importedAccount()
    const secondPng = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 200, g: 20, b: 30, alpha: 1 } } }).png().toBuffer()
    const archive = Buffer.from(zipSync({
      'Takeout/Keep/A/First.html': strToU8('<html><body>First<img src="image.png"></body></html>'),
      'Takeout/Keep/B/Second.html': strToU8('<html><body>Second<img src="image.png"></body></html>'),
      'Takeout/Keep/A/image.png': png,
      'Takeout/Keep/B/image.png': secondPng
    }))
    const started = await app.inject({ method: 'POST', url: '/api/v1/imports?kind=takeout&acceptWarnings=true', headers: { origin, cookie: otherCookie, 'content-type': 'application/zip', 'sync-epoch': '1', 'idempotency-key': key() }, payload: archive })
    await expect.poll(async () => {
      const result = (await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie: otherCookie } })).json()
      if (result.status === 'failed') throw new Error(JSON.stringify(result))
      return result.status
    }).toBe('succeeded')
    const notes = (await app.inject({ url: '/api/v1/notes', headers: { cookie: otherCookie } })).json().notes
    const first = notes.find((note: { title: string }) => note.title === 'First')
    const second = notes.find((note: { title: string }) => note.title === 'Second')
    const firstImage = await app.inject({ url: `/api/v1/attachments/${first.attachmentIds[0]}`, headers: { cookie: otherCookie } })
    const secondImage = await app.inject({ url: `/api/v1/attachments/${second.attachmentIds[0]}`, headers: { cookie: otherCookie } })
    expect(firstImage.rawPayload.equals(png)).toBe(true)
    expect(secondImage.rawPayload.equals(secondPng)).toBe(true)
  })

  it('blocks concurrent writes while exporting a consistent database and media snapshot', async () => {
    const upload = await app.inject({
      method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { filename: 'consistent.png', mediaType: 'image/png', kind: 'image', size: png.length }
    })
    const mediaId = upload.json().uploadId
    await app.inject({ method: 'PUT', url: `/api/v1/uploads/${mediaId}/content`, headers: { origin, cookie, 'content-type': 'image/png' }, payload: png })
    await app.inject({ method: 'POST', url: `/api/v1/uploads/${mediaId}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
    const owner = await database.db.selectFrom('users').select('id').where('normalized_username', '=', 'martin').executeTakeFirstOrThrow()
    let markLocked!: () => void
    const locked = new Promise<void>((resolve) => { markLocked = resolve })
    let releaseExport!: () => void
    const exportGate = new Promise<void>((resolve) => { releaseExport = resolve })
    const exporting = exportAccount(database.db, owner.id, config.mediaRoot, 'json', {
      beforeRead: async () => { markLocked(); await exportGate }
    })
    await locked
    const writing = createNote(database.db, owner.id, {
      type: 'text', title: 'Concurrent export', content: { format: 'markdown', value: 'After the snapshot' }, attachmentIds: [mediaId]
    }, key())
    try {
      const state = await Promise.race([
        writing.then(() => 'committed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 50))
      ])
      expect(state).toBe('blocked')
    } finally {
      releaseExport()
    }
    const [archive, created] = await Promise.all([exporting, writing])
    const manifest = JSON.parse((await readArchive(Buffer.from(archive))).get('manifest.json')!.toString())
    expect(manifest.notes).toHaveLength(0)
    expect(manifest.attachments).toHaveLength(1)
    expect(created.attachmentIds).toEqual([mediaId])
  })
})

describe('import recovery controls', () => {
  it('cancels before processing and retries the staged archive', async () => {
    const archive = await sourceArchive()
    const otherCookie = await importedAccount()
    const owner = await database.db.selectFrom('users').select('id').where('normalized_username', '=', 'imported').executeTakeFirstOrThrow()
    const started = await startImport(database.db, owner.id, 'openkeep', archive, config.mediaRoot, false)
    const cancelled = await cancelImport(database.db, owner.id, started.id, key())
    expect(cancelled.status).toBe('cancelled')
    expect(await processImports(database.db, config.mediaRoot)).toBe(0)
    await retryImport(database.db, owner.id, started.id, key(), config.mediaRoot)
    await expect.poll(async () => (await app.inject({ url: `/api/v1/imports/${started.id}`, headers: { cookie: otherCookie } })).json().status).toBe('succeeded')
  })
})
