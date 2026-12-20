import { access, readFile, rename, rm } from 'node:fs/promises'
import sharp from 'sharp'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import { cleanupOrphanedMedia } from '../src/media'
import type { ServerConfig } from '../src/config'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-media-password'
let png: Buffer
let webm: Buffer
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let sequence = 0

const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-media-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-media', staticRoot: null
}
beforeAll(async () => {
  png = await sharp({ create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()
  webm = await readFile('tests/fixtures/synthetic-tone.webm')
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
  await database.stop()
  await rm('data/test-media', { recursive: true, force: true })
})

function key() { sequence += 1; return `media-operation-${sequence}` }
async function stage(content = png, filename = '../../synthetic.png', kind: 'image' | 'drawing' = 'image') {
  const created = await app.inject({
    method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { filename, mediaType: 'image/png', kind, size: content.length }
  })
  expect(created.statusCode, created.body).toBe(201)
  return { id: created.json().uploadId, content }
}
async function write(id: string, content: Buffer) {
  return app.inject({
    method: 'PUT', url: `/api/v1/uploads/${id}/content`,
    headers: { origin, cookie, 'content-type': 'image/png' }, payload: content
  })
}
async function complete(id: string) {
  return app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
}

describe('media lifecycle', () => {
  it('uploads, finalizes, thumbnails, streams ranges, attaches, and deletes after detach', async () => {
    const { id } = await stage()
    expect((await write(id, png)).statusCode).toBe(200)
    const completed = await complete(id)
    expect(completed.statusCode).toBe(200)
    expect(completed.json()).toMatchObject({ id, state: 'ready', mediaType: 'image/png' })
    const metadata = await app.inject({ url: `/api/v1/attachments/${id}/metadata`, headers: { cookie } })
    expect(metadata.statusCode).toBe(200)
    expect(metadata.json()).toEqual(completed.json())

    const downloaded = await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })
    expect(downloaded.statusCode).toBe(200)
    expect(downloaded.rawPayload.equals(png)).toBe(true)
    expect(downloaded.headers['content-disposition']).not.toContain('../../')
    const ranged = await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie, range: 'bytes=0-9' } })
    expect(ranged.statusCode).toBe(206)
    expect(ranged.headers['content-range']).toBe(`bytes 0-9/${png.length}`)
    expect(ranged.rawPayload.equals(png.subarray(0, 10))).toBe(true)
    const thumbnail = await app.inject({ url: `/api/v1/attachments/${id}/thumbnail`, headers: { cookie } })
    expect(thumbnail.statusCode).toBe(200)
    expect(thumbnail.headers['content-type']).toContain('image/webp')
    expect(thumbnail.rawPayload.subarray(0, 4).toString()).toBe('RIFF')

    const note = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Image note', content: { format: 'markdown', value: 'With image' }, attachmentIds: [id] }
    })
    expect(note.statusCode).toBe(201)
    expect(note.json().attachmentIds).toEqual([id])
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(409)
    const detached = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${note.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { attachmentIds: [] }
    })
    expect(detached.statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
    expect((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).statusCode).toBe(404)
  })

  it('recovers finalization when staged content was already renamed', async () => {
    const { id } = await stage()
    await write(id, png)
    const attachment = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', id).executeTakeFirstOrThrow()
    await rename(`${config.mediaRoot}/${attachment.storage_id}.upload`, `${config.mediaRoot}/${attachment.storage_id}.bin`)
    expect((await complete(id)).statusCode).toBe(200)
    expect((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).rawPayload.equals(png)).toBe(true)
  })

  it('does not recreate staged content when deletion races an upload', async () => {
    const content = Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)])
    const { id } = await stage(content)
    const attachment = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', id).executeTakeFirstOrThrow()
    const [uploaded, deleted] = await Promise.all([
      write(id, content),
      app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })
    ])
    expect(deleted.statusCode).toBe(200)
    expect([200, 404]).toContain(uploaded.statusCode)
    await expect(access(`${config.mediaRoot}/${attachment.storage_id}.upload`)).rejects.toThrow()
    expect((await write(id, content)).statusCode).toBe(404)
  })

  it('enforces the account media quota across staged uploads', async () => {
    config.mediaQuotaBytes = png.length
    try {
      await stage()
      const rejected = await app.inject({
        method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
        payload: { filename: 'quota.png', mediaType: 'image/png', kind: 'image', size: png.length }
      })
      expect(rejected.statusCode).toBe(413)
      expect(rejected.json().code).toBe('MEDIA_QUOTA_EXCEEDED')
    } finally {
      delete config.mediaQuotaBytes
    }
  })

  it('cleans old incomplete uploads but preserves ready media for pending local work', async () => {
    const old = await stage()
    await write(old.id, png)
    const ready = await stage()
    await write(ready.id, png)
    await complete(ready.id)
    expect((await complete(ready.id)).statusCode).toBe(200)
    const recent = await stage()
    const oldAttachment = await database.db.selectFrom('attachments').select('storage_id').where('id', '=', old.id).executeTakeFirstOrThrow()
    await database.db.updateTable('attachments').set({ updated_at: new Date(Date.now() - 25 * 60 * 60 * 1000) }).where('id', 'in', [old.id, ready.id]).execute()
    expect(await cleanupOrphanedMedia(database.db, config.mediaRoot)).toBe(1)
    expect((await app.inject({ url: `/api/v1/attachments/${ready.id}`, headers: { cookie } })).statusCode).toBe(200)
    expect((await write(recent.id, png)).statusCode).toBe(200)
    await expect(access(`${config.mediaRoot}/${oldAttachment.storage_id}.upload`)).rejects.toThrow()
  })

  it('rejects bad signatures and size mismatches without making media ready', async () => {
    const invalid = Buffer.alloc(png.length, 0)
    const { id } = await stage(invalid, 'invalid.png')
    expect((await write(id, invalid)).statusCode).toBe(200)
    const completed = await complete(id)
    expect(completed.statusCode).toBe(422)
    expect(completed.json().code).toBe('INVALID_MEDIA_CONTENT')
    expect((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie } })).statusCode).toBe(404)
    expect((await write(id, png)).statusCode).toBe(200)
    expect((await complete(id)).statusCode).toBe(200)

    const mismatch = await stage(png, 'size.png')
    const short = await write(mismatch.id, png.subarray(0, 10))
    expect(short.statusCode).toBe(400)
    expect(short.json().code).toBe('MEDIA_SIZE_MISMATCH')
  })

  it('returns 404 for foreign media and prevents foreign attachment references', async () => {
    const { id } = await stage()
    await write(id, png)
    await complete(id)
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    expect((await app.inject({ url: `/api/v1/attachments/${id}`, headers: { cookie: otherCookie } })).statusCode).toBe(404)
    expect((await app.inject({ url: `/api/v1/attachments/${id}/metadata`, headers: { cookie: otherCookie } })).statusCode).toBe(404)
    const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: 'Notes only metadata denial', password, scopes: ['notes:read'] } })
    expect(token.statusCode).toBe(201)
    expect((await app.inject({ url: `/api/v1/attachments/${id}/metadata`, headers: { authorization: `Bearer ${token.json().secret}` } })).statusCode).toBe(403)
    const note = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie: otherCookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Foreign', content: { format: 'markdown', value: 'No' }, attachmentIds: [id] }
    })
    expect(note.statusCode).toBe(404)
    expect(note.body).not.toContain('synthetic.png')
  })
})


describe('editable drawings', () => {
  it('stores versioned strokes with owned preview and annotation references', async () => {
    const background = await stage(png, 'background.png')
    await write(background.id, png)
    await complete(background.id)
    const preview = await stage(png, 'preview.png', 'drawing')
    await write(preview.id, png)
    await complete(preview.id)
    const drawing = {
      version: 1, width: 640, height: 480, backgroundAttachmentId: background.id, previewAttachmentId: preview.id,
      strokes: [{ id: 'stroke-1', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 10, y: 10 }, { x: 20, y: 20 }] }]
    }
    const created = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Drawing', content: { format: 'markdown', value: 'Editable' }, attachmentIds: [background.id, preview.id], drawing }
    })
    expect(created.statusCode, created.body).toBe(201)
    const fetched = await app.inject({ url: `/api/v1/notes/${created.json().id}`, headers: { cookie } })
    expect(fetched.json().drawing).toEqual(drawing)
    for (const payload of [
      { drawing: { ...drawing, previewAttachmentId: background.id } },
      { attachmentIds: [background.id] }
    ]) {
      const invalidPreview = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${created.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload })
      expect([404, 422]).toContain(invalidPreview.statusCode)
    }

    const invalid = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${created.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { drawing: { ...drawing, strokes: [{ ...drawing.strokes[0], points: [{ x: 700, y: 20 }] }] } }
    })
    expect(invalid.statusCode).toBe(422)
  })
})


describe('audio attachments', () => {
  it('rejects header-only content that has no decodable audio stream', async () => {
    const invalid = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
    const created = await app.inject({
      method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { filename: 'invalid.webm', mediaType: 'audio/webm', kind: 'audio', size: invalid.length }
    })
    const id = created.json().uploadId
    await write(id, invalid)
    const completed = await complete(id)
    expect(completed.statusCode).toBe(422)
    expect(completed.json().code).toBe('INVALID_MEDIA_CONTENT')
  })

  it('detaches audio, removes its derived text, and deletes it without deleting the note', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { filename: 'detach.webm', mediaType: 'audio/webm', kind: 'audio', size: webm.length }
    })
    const id = created.json().uploadId
    await write(id, webm)
    await complete(id)
    const note = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Detach audio', content: { format: 'markdown', value: 'Keep this note' }, attachmentIds: [id], audioAttachmentId: id }
    })
    expect(note.statusCode).toBe(201)
    await database.db.updateTable('notes').set({ extracted_text: 'Synthetic transcript' }).where('id', '=', note.json().id).execute()

    const detached = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${note.json().id}`,
      headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { attachmentIds: [], audioAttachmentId: null }
    })
    expect(detached.statusCode, detached.body).toBe(200)
    expect(detached.json()).toMatchObject({ attachmentIds: [], audioAttachmentId: null, extractedText: '' })
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
    expect((await app.inject({ url: `/api/v1/notes/${note.json().id}`, headers: { cookie } })).statusCode).toBe(200)
  })

  it('accepts an owned WebM upload and links it to a note', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { filename: 'recording.webm', mediaType: 'audio/webm', kind: 'audio', size: webm.length }
    })
    expect(created.statusCode).toBe(201)
    const id = created.json().uploadId
    expect((await write(id, webm)).statusCode).toBe(200)
    expect((await complete(id)).statusCode).toBe(200)
    const note = await app.inject({
      method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
      payload: { type: 'text', title: 'Audio', content: { format: 'markdown', value: 'Recording' }, audioAttachmentId: id }
    })
    expect(note.statusCode).toBe(201)
    expect(note.json().audioAttachmentId).toBe(id)
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${id}`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(409)
    expect((await app.inject({ url: `/api/v1/attachments/${id}/thumbnail`, headers: { cookie } })).statusCode).toBe(404)
  })
})
