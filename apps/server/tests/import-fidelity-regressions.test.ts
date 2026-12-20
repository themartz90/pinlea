import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { strToU8, zipSync } from 'fflate'
import sharp from 'sharp'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { archiveLimits } from '@openkeep/contracts'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { exportAccount } from '../src/export'
import { previewImport, processImports, startImport } from '../src/import'
import { readArchive } from '../src/archive'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-import-fidelity-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let mediaRoot: string
let sourceOwner: string
let destinationOwner: string
let cookie: string
let sequence = 0

const config = (mediaRoot: string): ServerConfig => ({
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-import-fidelity-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot, staticRoot: null
})

function key() { sequence += 1; return `fidelity-import-${sequence}` }
function archive(files: Record<string, string | Buffer>) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, typeof content === 'string' ? strToU8(content) : content]))))
}

beforeAll(async () => { database = await createTestDatabase() })
beforeEach(async () => {
  mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-import-fidelity-'))
  await mkdir(mediaRoot, { recursive: true })
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  await createAccount(database.db, { username: 'fidelity-source', displayName: 'Fidelity source', password })
  await createAccount(database.db, { username: 'fidelity-destination', displayName: 'Fidelity destination', password })
  sourceOwner = (await database.db.selectFrom('users').select('id').where('username', '=', 'fidelity-source').executeTakeFirstOrThrow()).id
  destinationOwner = (await database.db.selectFrom('users').select('id').where('username', '=', 'fidelity-destination').executeTakeFirstOrThrow()).id
  app = await buildApp({ db: database.db, config: config(mediaRoot) })
  await app.ready()
  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'fidelity-source', password } })
  const header = login.headers['set-cookie']
  cookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
})
afterEach(async () => {
  await app.close()
  await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})
afterAll(async () => { await database.stop() })

describe('import fidelity regressions', () => {
  it('round-trips historical canonical formatting without applying new editor restrictions', async () => {
    const documents = [
      { version: 1, document: { type: 'doc', content: [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Historical H3' }] }] } },
      { version: 1, document: { type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', attrs: { colspan: 2 }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Historical span' }] }] }] }] }] } }
    ]
    for (const [index, document] of documents.entries()) {
      const id = randomUUID()
      await database.db.insertInto('notes').values({ owner_id: sourceOwner, id, type: 'text', title: `Historical document ${index}`, document: JSON.stringify(document), plain_text: index === 0 ? 'Historical H3' : 'Historical span', revision: 2, archived: false, pinned: false, color: 'neutral' }).execute()
      await database.db.insertInto('note_revisions').values({ owner_id: sourceOwner, note_id: id, revision: 1, title: `Historical revision ${index}`, document: JSON.stringify(document) }).execute()
    }
    const exported = await exportAccount(database.db, sourceOwner, mediaRoot, 'json')
    const preview = await previewImport('openkeep', exported)
    expect(preview).toMatchObject({ canApply: true, total: 2 })
    expect(preview.warnings.some((warning) => warning.includes('Historical JSON formatting'))).toBe(true)
    const job = await startImport(database.db, destinationOwner, 'openkeep', exported, mediaRoot, false, { acceptWarnings: true })
    expect(await processImports(database.db, mediaRoot)).toBe(1)
    expect((await database.db.selectFrom('imports').select('status').where('id', '=', job.id).executeTakeFirstOrThrow()).status).toBe('succeeded')
    const again = await exportAccount(database.db, destinationOwner, mediaRoot, 'json')
    const manifest = JSON.parse((await readArchive(again)).get('manifest.json')!.toString()) as { notes: Array<{ title: string; document: unknown; plainText: string }>; revisions: Array<{ title: string; document: unknown }> }
    expect(manifest.notes.sort((a, b) => a.title.localeCompare(b.title)).map((note) => note.document)).toEqual(documents)
    expect(manifest.notes.map((note) => note.plainText)).toEqual(['Historical H3', 'Historical span'])
    expect(manifest.revisions.sort((a, b) => a.title.localeCompare(b.title)).map((revision) => revision.document)).toEqual(documents)
  })
  for (const action of ['create', 'rename'] as const) it(`round-trips historical label names and note associations after API ${action}`, async () => {
    const whitespace = ' \t '
    const made = await app.inject({ method: 'POST', url: '/api/v1/labels', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: action === 'create' ? whitespace : 'Before rename' } })
    expect(made.statusCode, made.body).toBe(201)
    if (action === 'rename') {
      const renamed = await app.inject({ method: 'PATCH', url: `/api/v1/labels/${made.json().id}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { name: whitespace } })
      expect(renamed.statusCode, renamed.body).toBe(200)
    }
    // Earlier Takeout imports could store names beyond the new-label contract.
    const longName = 'Historical ' + 'x'.repeat(100)
    const longId = randomUUID()
    await database.db.insertInto('labels').values({ owner_id: sourceOwner, id: longId, name: longName, normalized_name: longName.toLowerCase(), revision: 7, created_at: new Date('2025-01-02T03:04:05Z') }).execute()
    for (const [title, labelIds] of [['Historic associations', [made.json().id, longId]], ['Unrelated note', []]] as const) {
      const note = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() }, payload: { type: 'text', title, content: { format: 'markdown', value: `Body: ${title}` }, labelIds } })
      expect(note.statusCode, note.body).toBe(201)
    }
    const exported = await app.inject({ url: '/api/v1/export?format=json', headers: { cookie } })
    expect(exported.statusCode).toBe(200)
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'fidelity-destination', password } })
    const destinationCookie = String(login.headers['set-cookie']).split(';')[0]!
    const preview = await app.inject({ method: 'POST', url: '/api/v1/imports/preview?kind=openkeep', headers: { origin, cookie: destinationCookie, 'content-type': 'application/zip' }, payload: exported.rawPayload })
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json()).toMatchObject({ canApply: true, total: 2 })
    const started = await app.inject({ method: 'POST', url: '/api/v1/imports?kind=openkeep', headers: { origin, cookie: destinationCookie, 'content-type': 'application/zip', 'sync-epoch': String(preview.json().epoch), 'idempotency-key': key() }, payload: exported.rawPayload })
    expect(started.statusCode, started.body).toBe(201)
    await expect.poll(async () => (await app.inject({ url: `/api/v1/imports/${started.json().id}`, headers: { cookie: destinationCookie } })).json().status).toBe('succeeded')
    const again = await app.inject({ url: '/api/v1/export?format=json', headers: { cookie: destinationCookie } })
    expect(again.statusCode).toBe(200)
    type Manifest = { labels: Array<{ id: string; name: string; revision: number; createdAt: string }>; notes: Array<{ title: string; plainText: string; labelIds: string[] }> }
    const before = JSON.parse((await readArchive(exported.rawPayload)).get('manifest.json')!.toString()) as Manifest
    const after = JSON.parse((await readArchive(again.rawPayload)).get('manifest.json')!.toString()) as Manifest
    expect(after.labels.map(({ name, revision, createdAt }) => ({ name, revision, createdAt })).sort((a, b) => a.name.localeCompare(b.name)))
      .toEqual(before.labels.map(({ name, revision, createdAt }) => ({ name, revision, createdAt })).sort((a, b) => a.name.localeCompare(b.name)))
    const namesFor = (manifest: Manifest) => manifest.notes.map((note) => ({ title: note.title, plainText: note.plainText, labels: note.labelIds.map((id) => manifest.labels.find((label) => label.id === id)!.name).sort() })).sort((a, b) => a.title.localeCompare(b.title))
    expect(namesFor(after)).toEqual(namesFor(before))
    expect(after.notes).toHaveLength(2)
  })

  it('applies API-valid new Takeout labels and rejects out-of-contract names before staging', async () => {
    const accepted = ['📚'.repeat(80), ' \t ']
    const source = archive({
      'Keep/valid-labels.html': '<html><body>Valid labels</body></html>',
      'Keep/valid-labels.json': JSON.stringify({ labels: accepted.map((name) => ({ name })) })
    })
    expect(await previewImport('takeout', source)).toMatchObject({ canApply: true })
    const job = await startImport(database.db, sourceOwner, 'takeout', source, mediaRoot, false)
    expect(await processImports(database.db, mediaRoot)).toBe(1)
    expect((await database.db.selectFrom('imports').select('status').where('id', '=', job.id).executeTakeFirstOrThrow()).status).toBe('succeeded')
    const labels = await database.db.selectFrom('labels').select(['id', 'name']).where('owner_id', '=', sourceOwner).execute()
    expect(labels.map((label) => label.name).sort()).toEqual([...accepted].sort())
    const note = await database.db.selectFrom('notes').select('label_ids').where('owner_id', '=', sourceOwner).executeTakeFirstOrThrow()
    expect(note.label_ids.sort()).toEqual(labels.map((label) => label.id).sort())
    for (const name of ['x'.repeat(81), '']) {
      const invalid = archive({ 'Keep/invalid-label.html': '<html><body>Do not apply</body></html>', 'Keep/invalid-label.json': JSON.stringify({ labels: [{ name }] }) })
      await expect(previewImport('takeout', invalid)).rejects.toMatchObject({ code: 'INVALID_IMPORT_LABEL', statusCode: 422 })
      await expect(startImport(database.db, sourceOwner, 'takeout', invalid, mediaRoot, false)).rejects.toMatchObject({ code: 'INVALID_IMPORT_LABEL' })
    }
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', sourceOwner).execute()).toHaveLength(1)
  })

  it('charges each resolved image once per note in preview and apply', async () => {
    const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#224466' } }).png().toBuffer()
    const limits = archiveLimits as { mediaBytes: number }
    const original = limits.mediaBytes
    limits.mediaBytes = image.length * 2
    try {
      const cases = [
        { name: 'one', pages: [['media.png']], accepted: true, count: 1 },
        { name: 'repeated', pages: [['media.png', './media.png', 'media.png?ignored=1']], accepted: true, count: 1 },
        { name: 'two-notes', pages: [['media.png'], ['media.png']], accepted: true, count: 2 },
        { name: 'three-notes', pages: [['media.png'], ['media.png'], ['media.png']], accepted: false, count: 3 },
        { name: 'distinct', pages: [['media.png', 'other.png']], accepted: true, count: 2 },
        { name: 'distinct-over', pages: [['media.png', 'other.png', 'third.png']], accepted: false, count: 3 }
      ]
      for (const fixture of cases) {
        const files: Record<string, string | Buffer> = {}
        for (const [index, paths] of fixture.pages.entries()) files[`Keep/${fixture.name}/note-${index}.html`] = `<html><body>${paths.map((path) => `<img src="${path}">`).join('')}</body></html>`
        for (const path of new Set(fixture.pages.flat().map((path) => path.replace(/^\.\//, '').split('?')[0]!))) files[`Keep/${fixture.name}/${path}`] = image
        const input = archive(files)
        expect((await previewImport('takeout', input)).canApply, fixture.name).toBe(fixture.accepted)
        const beforeJobs = await database.db.selectFrom('imports').select('id').execute()
        const beforeMedia = await database.db.selectFrom('attachments').select('id').execute()
        if (!fixture.accepted) {
          await expect(startImport(database.db, sourceOwner, 'takeout', input, mediaRoot, false)).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
          expect(await database.db.selectFrom('imports').select('id').execute()).toEqual(beforeJobs)
          expect(await database.db.selectFrom('attachments').select('id').execute()).toEqual(beforeMedia)
          continue
        }
        const started = await startImport(database.db, sourceOwner, 'takeout', input, mediaRoot, false)
        expect(await processImports(database.db, mediaRoot)).toBe(1)
        expect((await database.db.selectFrom('imports').select('status').where('id', '=', started.id).executeTakeFirstOrThrow()).status, fixture.name).toBe('succeeded')
        const media = await database.db.selectFrom('attachments').select(['id', 'size']).execute()
        const added = media.filter((item) => !beforeMedia.some((prior) => prior.id === item.id))
        expect(added, fixture.name).toHaveLength(fixture.count)
        expect(added.reduce((sum, item) => sum + item.size, 0), fixture.name).toBe(image.length * fixture.count)
      }
    } finally { limits.mediaBytes = original }
  })
  it('previews and applies a label-only archive with an API-valid astral label', async () => {
    const name = '📚'.repeat(60)
    const created = await app.inject({
      method: 'POST', url: '/api/v1/labels', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name }
    })
    expect(created.statusCode, created.body).toBe(201)
    expect(Array.from(name)).toHaveLength(60)
    expect(name.length).toBe(120)

    const exported = await exportAccount(database.db, sourceOwner, mediaRoot, 'json')
    const manifest = JSON.parse((await readArchive(exported)).get('manifest.json')!.toString('utf8')) as { notes: unknown[]; labels: Array<{ name: string }> }
    expect(manifest.notes).toHaveLength(0)
    expect(manifest.labels).toContainEqual(expect.objectContaining({ name }))
    const preview = await previewImport('openkeep', exported)
    expect(preview).toMatchObject({ total: 0, canApply: true })

    const epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', destinationOwner).executeTakeFirstOrThrow()).sync_epoch
    const started = await startImport(database.db, destinationOwner, 'openkeep', exported, mediaRoot, false, {
      operationId: 'label-only-astral-import', epoch, acceptWarnings: true
    })
    expect(await processImports(database.db, mediaRoot)).toBe(1)
    expect((await database.db.selectFrom('imports').select('status').where('owner_id', '=', destinationOwner).where('id', '=', started.id).executeTakeFirstOrThrow()).status).toBe('succeeded')
    expect(await database.db.selectFrom('labels').select('name').where('owner_id', '=', destinationOwner).execute()).toContainEqual({ name })
  })

  it('keeps Takeout text literal and does not inherit a child checkbox state', async () => {
    const source = archive({
      'Takeout/Keep/literal.html': '<html><body>Fallback</body></html>',
      'Takeout/Keep/literal.json': JSON.stringify({ title: 'Literal punctuation', textContent: '# Heading *literal* [text] - item' }),
      'Takeout/Keep/nested.html': '<html><body><ul><li>Parent<ul><li>Child<label><input type="checkbox" checked></label></li></ul></li></ul></body></html>'
    })
    const epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', sourceOwner).executeTakeFirstOrThrow()).sync_epoch
    const started = await startImport(database.db, sourceOwner, 'takeout', source, mediaRoot, false, {
      operationId: 'takeout-literal-and-nested', epoch, acceptWarnings: true
    })
    expect(await processImports(database.db, mediaRoot)).toBe(1)

    const literal = await database.db.selectFrom('notes').select(['plain_text', 'document']).where('owner_id', '=', sourceOwner).where('title', '=', 'Literal punctuation').executeTakeFirstOrThrow()
    expect(literal.plain_text).toBe('# Heading *literal* [text] - item')
    const nested = await database.db.selectFrom('notes').select('checklist').where('owner_id', '=', sourceOwner).where('title', '=', 'nested').executeTakeFirstOrThrow()
    expect(nested.checklist).toMatchObject([
      { text: 'Parent', checked: false, parentId: null },
      { text: 'Child', checked: true }
    ])
    expect((await database.db.selectFrom('imports').select('status').where('id', '=', started.id).executeTakeFirstOrThrow()).status).toBe('succeeded')
  })

  it('warns and omits unsupported image formats and rejects oversized images before staging', async () => {
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'binary')
    const unsupported = archive({
      'Takeout/Keep/gif.html': '<html><body><img src="image.gif"></body></html>',
      'Takeout/Keep/image.gif': gif
    })
    const preview = await previewImport('takeout', unsupported)
    expect(preview.canApply).toBe(true)
    expect(preview.warnings.some((warning) => /unsupported.*image|image.*unsupported|GIF/i.test(warning))).toBe(true)
    const epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', sourceOwner).executeTakeFirstOrThrow()).sync_epoch
    const started = await startImport(database.db, sourceOwner, 'takeout', unsupported, mediaRoot, false, {
      operationId: 'omit-unsupported-gif', epoch, acceptWarnings: true
    })
    expect(await processImports(database.db, mediaRoot)).toBe(1)
    const note = await database.db.selectFrom('notes').select('attachment_ids').where('owner_id', '=', sourceOwner).executeTakeFirstOrThrow()
    expect(note.attachment_ids).toEqual([])
    expect((await database.db.selectFrom('imports').select('status').where('owner_id', '=', sourceOwner).where('id', '=', started.id).executeTakeFirstOrThrow()).status).toBe('succeeded')

    const mismatchedType = archive({
      'Takeout/Keep/signature.html': '<html><body><img src="looks-like.png"></body></html>',
      'Takeout/Keep/looks-like.png': Buffer.from('not an image')
    })
    const signaturePreview = await previewImport('takeout', mismatchedType)
    expect(signaturePreview.canApply).toBe(false)
    expect(signaturePreview.warnings.some((warning) => /does not match.*image\/png/i.test(warning))).toBe(true)

    const tooLarge = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(10 * 1024 * 1024)])
    const oversizedArchive = archive({
      'Takeout/Keep/oversized.html': '<html><body><img src="large.png"></body></html>',
      'Takeout/Keep/large.png': tooLarge
    })
    const rejectedPreview = await previewImport('takeout', oversizedArchive)
    expect(rejectedPreview.canApply).toBe(false)
    expect(rejectedPreview.warnings.some((warning) => /10 MiB|10 MiB|oversize|too large/i.test(warning))).toBe(true)
    await expect(startImport(database.db, sourceOwner, 'takeout', oversizedArchive, mediaRoot, false, {
      operationId: 'reject-oversized-image', epoch, acceptWarnings: true
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', sourceOwner).execute()).toHaveLength(1)
  })

  it('rejects aggregate Takeout images above 250 MiB before creating an import', async () => {
    const pixels = randomBytes(512 * 512 * 4)
    const image = await sharp(pixels, { raw: { width: 512, height: 512, channels: 4 } }).png().toBuffer()
    expect(image.length).toBeGreaterThan(archiveLimits.mediaBytes / 2000)
    expect(image.length).toBeLessThanOrEqual(10 * 1024 * 1024)
    const references = Math.floor(archiveLimits.mediaBytes / image.length) + 1
    const files: Record<string, string | Buffer> = { 'Takeout/Keep/shared.png': image }
    for (let index = 0; index < references; index += 1) {
      files[`Takeout/Keep/note-${index}.html`] = '<html><body><img src="shared.png"></body></html>'
    }
    const source = archive(files)
    const preview = await previewImport('takeout', source)
    expect(preview.total).toBe(references)
    expect(preview.canApply).toBe(false)
    expect(preview.warnings).toContain('Takeout images exceed 250 MiB.')
    const epoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', sourceOwner).executeTakeFirstOrThrow()).sync_epoch
    await expect(startImport(database.db, sourceOwner, 'takeout', source, mediaRoot, false, {
      operationId: 'reject-aggregate-takeout-images', epoch, acceptWarnings: true
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', sourceOwner).execute()).toHaveLength(0)
  })
})
