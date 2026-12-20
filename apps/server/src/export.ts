import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { archiveLimits } from '@openkeep/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { toNote } from './note-presenter'
import { Problem } from './problem'

export async function cleanupInterruptedExports() {
  for (const name of await readdir(tmpdir())) {
    const match = /^openkeep-export-(\d+)-/.exec(name)
    if (!match) continue
    try { process.kill(Number(match[1]), 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(join(tmpdir(), name), { recursive: true, force: true })
    }
  }
}

export async function prepareAccountExport(db: Kysely<Database>, ownerId: string, mediaRoot: string, format: 'json' | 'markdown' | 'text' | 'html', hooks?: { beforeRead?: () => Promise<void>; signal?: AbortSignal }) {
  hooks?.signal?.throwIfAborted()
  const directory = await mkdtemp(join(tmpdir(), `openkeep-export-${process.pid}-`))
  const dispose = () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  try {
  await db.transaction().setIsolationLevel('repeatable read').execute(async (trx) => {
    await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
    await hooks?.beforeRead?.()
    let metadataBytes = 0
    for (const table of ['notes', 'labels', 'reminders', 'note_revisions', 'attachments'] as const) {
      const result = await sql<{ bytes: string }>`SELECT COALESCE(sum(octet_length(row_to_json(t)::text)),0) AS bytes FROM ${sql.table(table)} t WHERE owner_id = ${ownerId}`.execute(trx)
      metadataBytes += Number(result.rows[0]!.bytes)
    }
    if (metadataBytes > archiveLimits.metadataBytes) throw new Problem(413, 'EXPORT_TOO_LARGE', 'The canonical metadata exceeds the 80 MiB export limit.')
    const [noteRows, labels, reminderRows, revisions, media] = await Promise.all([
      trx.selectFrom('notes').selectAll().where('owner_id', '=', ownerId).execute(),
      trx.selectFrom('labels').selectAll().where('owner_id', '=', ownerId).execute(),
      trx.selectFrom('reminders').selectAll().where('owner_id', '=', ownerId).execute(),
      trx.selectFrom('note_revisions').selectAll().where('owner_id', '=', ownerId).execute(),
      trx.selectFrom('attachments').selectAll().where('owner_id', '=', ownerId).where('state', '=', 'ready').execute()
    ])
    const totalBytes = media.reduce((sum, item) => sum + item.size, 0)
    if (noteRows.length > archiveLimits.notes || 1 + noteRows.length + media.length > archiveLimits.entries) throw new Problem(413, 'EXPORT_TOO_LARGE', 'An export supports up to 2,000 notes and 12,001 archive entries.')
    if (totalBytes > archiveLimits.mediaBytes) throw new Problem(413, 'EXPORT_TOO_LARGE', 'The account media exceeds the 250 MiB export limit.')
    const notes = noteRows.map(toNote)
    const manifest = {
      format: 'openkeep-export', version: 2, representation: format, exportedAt: new Date().toISOString(),
      notes: notes.map((note, index) => ({ ...note, trashedAt: noteRows[index]!.trashed_at?.toISOString() ?? null })),
      labels: labels.map((label) => ({ id: label.id, name: label.name, revision: label.revision, createdAt: label.created_at.toISOString() })),
      reminders: reminderRows.map((reminder) => ({
        id: reminder.id, noteId: reminder.note_id, localDateTime: reminder.local_date_time, timeZone: reminder.time_zone,
        recurrence: reminder.recurrence, nextAt: reminder.next_occurrence_at.toISOString(), status: reminder.status,
        revision: reminder.revision, createdAt: reminder.created_at.toISOString(), updatedAt: reminder.updated_at.toISOString()
      })),
      revisions: revisions.map((revision) => ({
        noteId: revision.note_id, revision: revision.revision, title: revision.title,
        document: revision.document, checklist: revision.checklist, createdAt: revision.created_at.toISOString()
      })),
      attachments: media.map((item) => ({
        id: item.id, filename: item.filename, mediaType: item.media_type, kind: item.kind, size: item.size,
        sha256: item.content_hash, path: `media/${item.id}.bin`, storageId: item.storage_id
      }))
    }
    await mkdir(join(directory, 'media'))
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    for (const item of media) {
      hooks?.signal?.throwIfAborted()
      await copyFile(join(mediaRoot, `${item.storage_id}.bin`), join(directory, 'media', `${item.id}.bin`))
    }
  })
  const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './export-worker.ts' : './export-worker.js', import.meta.url))
  const metrics = await new Promise<{ workerPeakRssKiB: number; archiveBytes: number }>((resolve, reject) => {
    hooks?.signal?.throwIfAborted()
    const child = fork(workerPath, [directory, format], { execArgv: workerPath.endsWith('.ts') ? ['--import', 'tsx'] : [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    let result: { workerPeakRssKiB: number; archiveBytes: number } | undefined
    let errorCode = 'EXPORT_FAILED'
    const abort = () => child.kill('SIGTERM')
    hooks?.signal?.addEventListener('abort', abort, { once: true })
    child.on('message', (message) => {
      if (message && typeof message === 'object' && 'errorCode' in message) errorCode = String(message.errorCode)
      else result = message as typeof result
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      hooks?.signal?.removeEventListener('abort', abort)
      if (code === 0 && result) resolve(result)
      else reject(new Problem(errorCode === 'EXPORT_TOO_LARGE' ? 413 : errorCode === 'EXPORT_MEDIA_CORRUPT' ? 422 : 500, errorCode, 'The export could not be prepared. Check archive limits and retained media.'))
    })
  })
  return { path: join(directory, 'export.zip'), dispose, metrics }
  } catch (error) { await dispose(); throw error }
}

export async function exportAccount(...args: Parameters<typeof prepareAccountExport>) {
  const prepared = await prepareAccountExport(...args)
  try { return await readFile(prepared.path) } finally { await prepared.dispose() }
}
