import { fork } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import sharp from 'sharp'
import { strToU8, zipSync } from 'fflate'
import { expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { startImport, processImports, getImport } from '../src/import'
import { accountStorageBytes, drainFileDeletions } from '../src/media'

it('resumes a killed import process with one logical job and the same staged media', async () => {
  const database = await createTestDatabase()
  const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-import-kill-'))
  let child: ReturnType<typeof fork> | undefined
  try {
    await createAccount(database.db, { username: 'crash-owner', displayName: 'Crash owner', password: 'synthetic-password' })
    const owner = await database.db.selectFrom('users').select('id').executeTakeFirstOrThrow()
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#204080' } }).png().toBuffer()
    const attachmentId = randomUUID()
    const archive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({ format: 'openkeep-export', version: 2,
      notes: [{ id: randomUUID(), type: 'text', title: 'Killed process draft', document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } }, attachmentIds: [attachmentId] }],
      attachments: [{ id: attachmentId, filename: 'crash.png', mediaType: 'image/png', kind: 'image', size: png.length, path: 'media/crash.png', sha256: createHash('sha256').update(png).digest('hex') }]
    })), 'media/crash.png': png }))
    const started = await startImport(database.db, owner.id, 'openkeep', archive, mediaRoot, false, { operationId: 'crash-import-operation', epoch: 1 })
    child = fork(fileURLToPath(new URL('./import-crash-child.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, OPENKEEP_CRASH_DATABASE: database.connectionString, OPENKEEP_CRASH_MEDIA: mediaRoot }
    })
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Import child did not reach its media barrier')), 30_000)
      child!.once('message', () => { clearTimeout(timeout); resolve() })
      child!.once('exit', () => { clearTimeout(timeout); reject(new Error('Import child exited before its media barrier')) })
    })
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    const staged = await database.db.selectFrom('import_media').selectAll().execute()
    expect(staged).toHaveLength(1)
    expect(await database.db.selectFrom('notes').select('id').execute()).toHaveLength(0)
    expect(await accountStorageBytes(database.db, owner.id)).toBe(archive.length + png.length)
    const repeated = await startImport(database.db, owner.id, 'openkeep', archive, mediaRoot, false, { operationId: 'crash-import-operation', epoch: 1 })
    expect(repeated.id).toBe(started.id)
    await database.db.updateTable('imports').set({ lease_until: new Date(0) }).where('id', '=', started.id).execute()
    expect(await processImports(database.db, mediaRoot)).toBe(1)
    expect(await getImport(database.db, owner.id, started.id)).toMatchObject({ status: 'succeeded', sourceState: 'deleted', progress: 1 })
    expect(await database.db.selectFrom('imports').select('id').execute()).toHaveLength(1)
    const notes = await database.db.selectFrom('notes').select('attachment_ids').execute()
    expect(notes).toHaveLength(1)
    expect(notes[0]!.attachment_ids).toEqual([staged[0]!.attachment_id])
    expect(await database.db.selectFrom('attachments').select('id').execute()).toHaveLength(1)
    expect(await accountStorageBytes(database.db, owner.id)).toBe(png.length)
    expect(await drainFileDeletions(database.db, mediaRoot)).toEqual({ deferred: [] })
    const storage = await database.db.selectFrom('attachments').select('storage_id').executeTakeFirstOrThrow()
    expect((await readdir(mediaRoot)).sort()).toEqual([`${storage.storage_id}.bin`, `${storage.storage_id}.thumb.webp`].sort())
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    await database.stop()
    await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}, 120_000)
