import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import sharp from 'sharp'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { exportAccount } from '../src/export'
import { startImport, processImports, previewImport } from '../src/import'
import { createNote } from '../src/notes'
import { createReminder } from '../src/reminders'
import { readArchive } from '../src/archive'

let database: Awaited<ReturnType<typeof createTestDatabase>>
let mediaRoot: string
let sourceOwner: string
let destinationOwner: string
let png: Buffer

beforeAll(async () => {
  database = await createTestDatabase()
  mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-portable-boundaries-'))
  await mkdir(mediaRoot, { recursive: true })
  png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 18, g: 94, b: 161, alpha: 1 } } }).png().toBuffer()
  await createAccount(database.db, { username: 'portable-source', displayName: 'Portable source', password: 'synthetic-password' })
  await createAccount(database.db, { username: 'portable-destination', displayName: 'Portable destination', password: 'synthetic-password' })
  sourceOwner = (await database.db.selectFrom('users').select('id').where('username', '=', 'portable-source').executeTakeFirstOrThrow()).id
  destinationOwner = (await database.db.selectFrom('users').select('id').where('username', '=', 'portable-destination').executeTakeFirstOrThrow()).id
})

afterAll(async () => {
  await database?.stop()
  if (mediaRoot) await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function importArchive(ownerId: string, archive: Buffer, operationId: string) {
  const preview = await previewImport('openkeep', archive)
  const started = await startImport(database.db, ownerId, 'openkeep', archive, mediaRoot, false, {
    operationId, epoch: 1, acceptWarnings: true
  })
  expect(started.total).toBe(preview.total)
  expect(await processImports(database.db, mediaRoot)).toBe(1)
  const status = await database.db.selectFrom('imports').select(['status', 'progress', 'total'])
    .where('owner_id', '=', ownerId).where('id', '=', started.id).executeTakeFirstOrThrow()
  expect(status).toMatchObject({ status: 'succeeded', progress: preview.total, total: preview.total })
}

describe('portable archive boundaries', () => {
  it('rejects canonical drawing media references with the wrong roles during preview', async () => {
    const archive = Buffer.from(zipSync({
      'manifest.json': strToU8(JSON.stringify({
        format: 'openkeep-export', version: 2,
        notes: [{
          id: 'role-check-note', type: 'text', title: 'Role check',
          document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } },
          attachmentIds: ['preview-as-image', 'background-as-drawing', 'audio-as-image'],
          audioAttachmentId: 'audio-as-image',
          drawing: { version: 1, width: 640, height: 480, strokes: [], backgroundAttachmentId: 'background-as-drawing', previewAttachmentId: 'preview-as-image' }
        }],
        attachments: [
          { id: 'preview-as-image', filename: 'preview.png', mediaType: 'image/png', kind: 'image', size: png.length, path: 'media/preview.png' },
          { id: 'background-as-drawing', filename: 'background.png', mediaType: 'image/png', kind: 'drawing', size: png.length, path: 'media/background.png' },
          { id: 'audio-as-image', filename: 'audio.png', mediaType: 'image/png', kind: 'image', size: png.length, path: 'media/audio.png' }
        ]
      })),
      'media/preview.png': png,
      'media/background.png': png,
      'media/audio.png': png
    }))

    const preview = await previewImport('openkeep', archive)
    expect(preview.canApply).toBe(false)
    expect(preview.entries[0]?.warnings).toEqual(expect.arrayContaining([
      'drawing.previewAttachmentId must reference drawing media.',
      'drawing.backgroundAttachmentId must reference image media.',
      'audioAttachmentId must reference audio media.'
    ]))
    await expect(startImport(database.db, destinationOwner, 'openkeep', archive, mediaRoot, false, {
      operationId: 'portable-invalid-role-import', epoch: 1, acceptWarnings: true
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
    expect(await database.db.selectFrom('imports').select('id').where('owner_id', '=', destinationOwner).execute()).toEqual([])
  })

  it('exports exactly 2,000 notes with the manifest and can preview and import that archive', async () => {
    const values = Array.from({ length: 2000 }, (_, index) => ({
      owner_id: sourceOwner,
      id: randomUUID(),
      type: 'text' as const,
      title: `Boundary note ${index}`,
      document: JSON.stringify({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Synthetic body ${index}` }] }] } }),
      plain_text: `Synthetic body ${index}`,
      color: 'neutral',
      background: null,
      pinned: false,
      archived: false,
      trashed_at: null
    }))
    for (let offset = 0; offset < values.length; offset += 250) {
      await database.db.insertInto('notes').values(values.slice(offset, offset + 250)).execute()
    }

    const archive = await exportAccount(database.db, sourceOwner, mediaRoot, 'json')
    const entries = await readArchive(archive)
    const manifest = JSON.parse(entries.get('manifest.json')!.toString('utf8')) as { notes: unknown[] }
    expect(manifest.notes).toHaveLength(2000)
    expect(entries).toHaveLength(2001)
    const noteEntries = [...entries].filter(([path]) => path.startsWith('notes/') && path.endsWith('.json'))
    expect(noteEntries).toHaveLength(2000)
    for (const [, content] of noteEntries) {
      const parsed: unknown = JSON.parse(content.toString('utf8'))
      expect(parsed).toEqual(expect.objectContaining({ id: expect.any(String), type: 'text' }))
    }
    const preview = await previewImport('openkeep', archive)
    expect(preview, JSON.stringify(preview)).toMatchObject({ total: 2000, canApply: true })

    await importArchive(destinationOwner, archive, 'portable-boundary-2000')
    const imported = await exportAccount(database.db, destinationOwner, mediaRoot, 'json')
    const importedManifest = JSON.parse((await readArchive(imported)).get('manifest.json')!.toString('utf8')) as { notes: unknown[] }
    expect(importedManifest.notes).toHaveLength(2000)
  }, 300_000)

  it('rejects 2,001 notes during preview and export', async () => {
    await database.db.deleteFrom('notes').where('owner_id', '=', sourceOwner).execute()
    const values = Array.from({ length: 2001 }, (_, index) => ({
      owner_id: sourceOwner,
      id: randomUUID(),
      type: 'text' as const,
      title: `Over limit ${index}`,
      document: JSON.stringify({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } }),
      plain_text: '',
      color: 'neutral',
      pinned: false,
      archived: false,
      trashed_at: null
    }))
    for (let offset = 0; offset < values.length; offset += 250) {
      await database.db.insertInto('notes').values(values.slice(offset, offset + 250)).execute()
    }
    const archive = await exportAccount(database.db, sourceOwner, mediaRoot, 'json').catch((error: unknown) => error)
    expect(archive).toMatchObject({ code: 'EXPORT_TOO_LARGE' })
    const overLimitArchive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({
      format: 'openkeep-export', version: 2, notes: Array.from({ length: 2001 }, (_, index) => ({
        id: `source-${index}`, type: 'text', title: `Over limit ${index}`,
        document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } }
      }))
    })) }))
    const preview = await previewImport('openkeep', overLimitArchive)
    expect(preview).toMatchObject({ total: 2001, canApply: false })
    await expect(startImport(database.db, destinationOwner, 'openkeep', overLimitArchive, mediaRoot, false, {
      operationId: 'portable-boundary-2001', epoch: 1, acceptWarnings: true
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_IMPORT' })
  }, 300_000)

  it('round-trips note rank, color, checklist parent IDs, timestamps, labels, reminders and media references', async () => {
    await sql`TRUNCATE notes, labels, attachments, reminders, note_revisions CASCADE`.execute(database.db)
    const labelId = randomUUID()
    const timestamp = '2025-03-04T05:06:07.000Z'
    await database.db.insertInto('labels').values({ owner_id: sourceOwner, id: labelId, name: 'Portable label', normalized_name: 'portable label' }).execute()
    await database.db.updateTable('labels').set({ revision: 7, created_at: new Date(timestamp) }).where('owner_id', '=', sourceOwner).where('id', '=', labelId).execute()
    const mediaId = randomUUID()
    const storageId = randomUUID()
    await writeFile(join(mediaRoot, `${storageId}.bin`), png)
    await database.db.insertInto('attachments').values({
      owner_id: sourceOwner, id: mediaId, storage_id: storageId, filename: 'small.png', media_type: 'image/png',
      kind: 'image', size: png.length, state: 'ready', content_hash: createHash('sha256').update(png).digest('hex')
    }).execute()
    const previewId = randomUUID(); const previewStorage = randomUUID()
    await writeFile(join(mediaRoot, `${previewStorage}.bin`), png)
    await database.db.insertInto('attachments').values({ owner_id: sourceOwner, id: previewId, storage_id: previewStorage, filename: 'preview.png', media_type: 'image/png',
      kind: 'drawing', size: png.length, state: 'ready', content_hash: createHash('sha256').update(png).digest('hex') }).execute()
    const created = await createNote(database.db, sourceOwner, {
      type: 'checklist', title: 'Portable checklist', checklist: [
        { id: 'parent-1', text: 'Parent task', checked: false, parentId: null },
        { id: 'child-1', text: 'Nested task', checked: true, parentId: 'parent-1' },
        { id: 'parent-2', text: 'Second task', checked: false, parentId: null }
      ], color: 'mint', background: 'soft', rank: 42.5, labelIds: [labelId], attachmentIds: [mediaId, previewId],
      drawing: { version: 1, width: 640, height: 480, backgroundAttachmentId: mediaId, previewAttachmentId: previewId, strokes: [] },
      createdAt: timestamp, updatedAt: '2025-03-05T06:07:08.000Z'
    }, 'portable-canonical-note')
    // Older drawing notes can reference a background outside attachment_ids.
    await database.db.updateTable('notes').set({ attachment_ids: [] }).where('id', '=', created.id).execute()
    for (const [index, status] of (['scheduled', 'paused', 'completed', 'cancelled'] as const).entries()) {
      await createReminder(database.db, sourceOwner, {
        noteId: created.id, localDateTime: `2030-01-0${index + 2}T09:30`, timeZone: 'Europe/Prague', nextAt: `2030-01-0${index + 2}T08:30:00.000Z`
      }, `portable-canonical-reminder-${status}`, {}, {
        status, createdAt: timestamp, updatedAt: `2025-03-0${index + 6}T07:08:09.000Z`, revision: index + 1
      })
    }
    const trashedAt = '2025-03-07T08:09:10.000Z'
    await createNote(database.db, sourceOwner, {
      type: 'text', title: 'Portable trashed note', content: { format: 'markdown', value: 'Retained in trash' },
      createdAt: timestamp, updatedAt: '2025-03-06T07:08:09.000Z', trashedAt
    }, 'portable-trashed-note')

    const source = await readArchive(await exportAccount(database.db, sourceOwner, mediaRoot, 'json'))
    const sourceManifest = JSON.parse(source.get('manifest.json')!.toString('utf8')) as {
      notes: Array<Record<string, any>>; labels: Array<{ name: string; revision: number; createdAt: string }>; reminders: Array<{ status: string }>
    }
    expect(sourceManifest.notes.every((note) => typeof note === 'object' && note !== null)).toBe(true)
    expect(sourceManifest.labels).toContainEqual(expect.objectContaining({ name: 'Portable label', revision: 7, createdAt: timestamp }))
    expect(sourceManifest.reminders.map((reminder) => reminder.status).sort()).toEqual(['cancelled', 'completed', 'paused', 'scheduled'])
    expect(sourceManifest.notes.find((note) => note.title === 'Portable trashed note')).toMatchObject({ trashed: true, trashedAt })
    await importArchive(destinationOwner, Buffer.from(await exportAccount(database.db, sourceOwner, mediaRoot, 'json')), 'portable-canonical-import')
    const destinationArchive = await readArchive(await exportAccount(database.db, destinationOwner, mediaRoot, 'json'))
    const manifest = JSON.parse(destinationArchive.get('manifest.json')!.toString('utf8')) as {
      notes: Array<Record<string, any>>; labels: Array<{ id: string; name: string; revision: number; createdAt: string }>; reminders: Array<Record<string, any>>; attachments: Array<{ id: string; path: string; kind: string }>
    }
    const imported = manifest.notes.find((note) => note.title === 'Portable checklist')!
    expect(imported).toMatchObject({ type: 'checklist', color: 'mint', rank: 42.5, createdAt: timestamp, updatedAt: '2025-03-05T06:07:08.000Z' })
    expect(imported.checklist).toEqual([
      { id: 'parent-1', text: 'Parent task', checked: false, parentId: null },
      { id: 'child-1', text: 'Nested task', checked: true, parentId: 'parent-1' },
      { id: 'parent-2', text: 'Second task', checked: false, parentId: null }
    ])
    expect(manifest.labels).toContainEqual(expect.objectContaining({ name: 'Portable label', revision: 7, createdAt: timestamp }))
    expect(imported.labelIds).toContain(manifest.labels.find((label) => label.name === 'Portable label')!.id)
    expect(manifest.reminders.filter((reminder) => reminder.noteId === imported.id).map((reminder) => reminder.status).sort())
      .toEqual(['cancelled', 'completed', 'paused', 'scheduled'])
    expect(manifest.reminders).toContainEqual(expect.objectContaining({ noteId: imported.id, status: 'paused', revision: 2, createdAt: timestamp, updatedAt: '2025-03-07T07:08:09.000Z' }))
    expect(manifest.notes.find((note) => note.title === 'Portable trashed note')).toMatchObject({ trashed: true, trashedAt })
    const importedMediaId = imported.drawing.backgroundAttachmentId
    expect(imported.drawing.backgroundAttachmentId).toBe(importedMediaId)
    expect(importedMediaId).not.toBe(mediaId)
    const mediaEntry = manifest.attachments.find((item) => item.id === importedMediaId)!
    expect(destinationArchive.get(mediaEntry.path)?.equals(png)).toBe(true)
    expect(imported.attachmentIds).toContain(imported.drawing.previewAttachmentId)
    expect(imported.drawing.previewAttachmentId).not.toBe(previewId)
    const previewEntry = manifest.attachments.find((item) => item.id === imported.drawing.previewAttachmentId)!
    expect(previewEntry.kind).toBe('drawing')
    expect(destinationArchive.get(previewEntry.path)?.equals(png)).toBe(true)
  })
})
