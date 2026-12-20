import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { parse } from 'node-html-parser'
import { Value } from '@sinclair/typebox/value'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { validateCanonicalContent, validateContent, validateChecklist, validateDrawing, type ChecklistItem, type ContentDocument, type DrawingDocument } from '@openkeep/content'
import { zonedLocalToUtc, type Recurrence } from '@openkeep/reminders'
import { readArchive, safeFilename } from './archive'
import { archiveLimits, RecurrenceSchema } from '@openkeep/contracts'
import { stageImportMedia, stageImportSource, requireImportLease, reserveImportQuota, cleanupImportStorage, importRetentionMs } from './import-storage'
import { createLabel } from './labels'
import { createNote } from './notes'
import { createReminder } from './reminders'
import { Problem } from './problem'
import { commitWithReceipt, type MutationSyncOptions } from './sync'
import { presentEpoch } from './lineage'
import { importOperationKey, importSourceKey, sanitizeImportReport, type ImportReportEntry } from './import-retention'

export type ImportKind = 'openkeep' | 'takeout'
type ReportEntry = ImportReportEntry
type ImportReport = { kind: ImportKind; total: number; entries: ReportEntry[]; warnings: string[]; canApply: boolean }
type ExportNote = {
  id: string; type: 'text' | 'checklist'; title: string; document?: ContentDocument; checklist?: ChecklistItem[]
  color?: string; background?: string | null; pinned?: boolean; archived?: boolean; labelIds?: string[]
  attachmentIds?: string[]; drawing?: DrawingDocument; audioAttachmentId?: string
  createdAt?: string; updatedAt?: string; revision?: number; trashed?: boolean; trashedAt?: string; rank?: number
}
type ExportReminder = { id: string; noteId: string; localDateTime: string; timeZone: string; recurrence?: Recurrence; nextAt: string; status: 'scheduled' | 'paused' | 'completed' | 'cancelled'; createdAt?: string; updatedAt?: string; revision?: number }
type ExportRevision = { noteId: string; revision: number; title: string; document?: ContentDocument; checklist?: ChecklistItem[]; createdAt: string }
type Manifest = {
  notes: ExportNote[]
  labels?: Array<{ id: string; name: string; revision?: number; createdAt?: string }>
  reminders?: ExportReminder[]
  revisions?: ExportRevision[]
  attachments?: Array<{ id: string; filename: string; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'audio/webm' | 'audio/ogg' | 'audio/mp4' | 'video/webm' | 'video/mp4'; kind: 'image' | 'drawing' | 'audio'; size: number; path: string }>
}

function reportEntry(externalId: string, title: string): ReportEntry {
  return { externalId, title, status: 'pending', warnings: [] }
}

function previewOpenKeep(entries: Map<string, Buffer>): ImportReport {
  const manifest = JSON.parse(entries.get('manifest.json')?.toString('utf8') ?? '{}') as Manifest
  if (!Array.isArray(manifest.notes)) throw new Problem(422, 'INVALID_IMPORT', 'The OpenKeep manifest does not contain notes.')
  return {
    kind: 'openkeep', total: manifest.notes.length, warnings: [], canApply: manifest.notes.length > 0 || Boolean(manifest.labels?.length),
    entries: manifest.notes.map((note, index) => reportEntry(String(note.id ?? `note-${index}`), String(note.title || 'Untitled')))
  }
}

function previewTakeout(entries: Map<string, Buffer>): ImportReport {
  const html = [...entries.keys()].filter((name) => name.toLowerCase().endsWith('.html'))
  return {
    kind: 'takeout', total: html.length, canApply: html.length > 0, warnings: [],
    entries: html.map((name) => reportEntry(name, name.split('/').pop()!.replace(/\.html$/i, '')))
  }
}

async function inspectImport(kind: ImportKind, input: Buffer) {
  const entries = await readArchive(input)
  const report = kind === 'openkeep' ? previewOpenKeep(entries) : previewTakeout(entries)
  if (report.total > archiveLimits.notes) { report.canApply = false; report.warnings.push('An import supports at most 2,000 notes.') }
  if (kind === 'openkeep') {
    if (entries.get('manifest.json')!.length > archiveLimits.metadataBytes) throw new Problem(413, 'IMPORT_METADATA_TOO_LARGE', 'Canonical metadata exceeds the 80 MiB import limit.')
    const manifest = JSON.parse(entries.get('manifest.json')!.toString()) as Manifest & { version?: number; format?: string }
    if (manifest.version && ![1, 2].includes(manifest.version)) { report.canApply = false; report.warnings.push('This export version is unsupported.') }
    const ids = new Set<string>()
    const mediaIds = new Set<string>()
    const mediaKinds = new Map((manifest.attachments ?? []).map((media) => [media.id, media.kind]))
    let mediaBytes = 0
    for (const media of manifest.attachments ?? []) {
      if (!media.id || mediaIds.has(media.id) || !Number.isSafeInteger(media.size) || media.size < 1) throw new Problem(422, 'INVALID_IMPORT_MEDIA', 'Media IDs and byte counts must be valid and unique.')
      mediaIds.add(media.id)
      const audio = ['audio/webm','audio/ogg','audio/mp4','video/webm','video/mp4'].includes(media.mediaType)
      if (!(media.kind === 'audio' ? audio && media.size <= 50 * 1024 * 1024 : ['image','drawing'].includes(media.kind) && ['image/png','image/jpeg','image/webp'].includes(media.mediaType) && media.size <= 10 * 1024 * 1024)) throw new Problem(422, 'INVALID_IMPORT_MEDIA', 'A media entry exceeds its supported type or size limit.')
      for (const field of Object.keys(media)) if (!['id','filename','mediaType','kind','size','path','sha256'].includes(field)) report.warnings.push(`${media.id}: unsupported media field ${field}`)
      const content = entries.get(media.path)
      mediaBytes += media.size
      const expected = (media as typeof media & { sha256?: string }).sha256
      if (!content || content.length !== media.size || (expected && createHash('sha256').update(content).digest('hex') !== expected)) {
        report.canApply = false; report.warnings.push(`Invalid or missing media: ${media.id}`)
      }
    }
    if (mediaBytes > archiveLimits.mediaBytes) { report.canApply = false; report.warnings.push('Archive media exceeds 250 MiB.') }
    const allowed = new Set(['id','type','title','document','checklist','color','background','pinned','archived','labelIds','attachmentIds','drawing','audioAttachmentId','createdAt','updatedAt','revision','trashed','trashedAt','rank','plainText','extractedText'])
    for (const [index, note] of manifest.notes.entries()) {
      const warnings = report.entries[index]!.warnings
      if (!note.id || ids.has(note.id)) { report.canApply = false; warnings.push('Every source note needs a unique ID.') }
      ids.add(note.id)
      for (const field of Object.keys(note)) if (!allowed.has(field)) warnings.push(`Unsupported note field: ${field}`)
      if ((note as ExportNote & { extractedText?: string }).extractedText) warnings.push('OCR and transcript text must be regenerated from the retained media.')
      try {
        if (Array.from(String(note.title ?? '')).length > 1000) throw new Error('Title exceeds 1,000 characters.')
        if (note.revision !== undefined && (!Number.isSafeInteger(note.revision) || note.revision < 1)) throw new Error('Invalid note revision.')
        if (note.type === 'text') {
          validateCanonicalContent(note.document!)
          try { validateContent(note.document!) } catch { warnings.push('Historical JSON formatting is preserved. New edits or Markdown conversion may require changing it to the supported editor subset.') }
        }
        else if (note.type === 'checklist') validateChecklist(note.checklist ?? [])
        else throw new Error('Unknown note type.')
        if (note.drawing) validateDrawing(note.drawing)
        if (note.rank !== undefined && !Number.isFinite(note.rank)) throw new Error('Invalid manual rank.')
        for (const value of [note.createdAt, note.updatedAt, note.trashedAt]) if (value && !timestamp(value)) throw new Error('Invalid note timestamp.')
        for (const id of [...note.attachmentIds ?? [], ...note.audioAttachmentId ? [note.audioAttachmentId] : [], ...note.drawing?.backgroundAttachmentId ? [note.drawing.backgroundAttachmentId] : [], ...note.drawing?.previewAttachmentId ? [note.drawing.previewAttachmentId] : []]) {
          if (!manifest.attachments?.some((item) => item.id === id)) throw new Error('A media reference is not in the manifest.')
        }
        for (const [field, id, expectedKind] of [
          ['drawing.previewAttachmentId', note.drawing?.previewAttachmentId, 'drawing'],
          ['drawing.backgroundAttachmentId', note.drawing?.backgroundAttachmentId, 'image'],
          ['audioAttachmentId', note.audioAttachmentId, 'audio']
        ] as const) {
          if (id && mediaKinds.has(id) && mediaKinds.get(id) !== expectedKind) {
            report.canApply = false
            warnings.push(`${field} must reference ${expectedKind} media.`)
          }
        }
        for (const id of note.labelIds ?? []) if (!manifest.labels?.some((item) => item.id === id)) throw new Error('A label reference is not in the manifest.')
      } catch (error) { report.canApply = false; warnings.push(error instanceof Error ? error.message : 'Invalid canonical note.') }
      report.warnings.push(...warnings.map((warning) => `${note.id}: ${warning}`))
    }
    for (const media of manifest.attachments ?? []) if (!manifest.notes.some((note) => note.attachmentIds?.includes(media.id) || note.audioAttachmentId === media.id || note.drawing?.backgroundAttachmentId === media.id || note.drawing?.previewAttachmentId === media.id)) report.warnings.push(`${media.id}: detached media is not imported because no source note references it.`)
    const labelIds = new Set<string>()
    for (const label of manifest.labels ?? []) {
      // Canonical archives retain stored names, including names accepted by older importers.
      if (!label.id || labelIds.has(label.id) || typeof label.name !== 'string' || (label.revision !== undefined && (!Number.isInteger(label.revision) || label.revision < 1)) || (label.createdAt && !timestamp(label.createdAt))) throw new Problem(422, 'INVALID_IMPORT_LABEL', 'A label has invalid identity or metadata.')
      labelIds.add(label.id)
      for (const field of Object.keys(label)) if (!['id','name','createdAt','revision'].includes(field)) report.warnings.push(`${label.id}: unsupported label field ${field}`)
    }
    const reminderIds = new Set<string>()
    for (const reminder of manifest.reminders ?? []) {
      if (!ids.has(reminder.noteId) || !reminder.id || reminderIds.has(reminder.id) || !['scheduled','paused','completed','cancelled'].includes(reminder.status) || !timestamp(reminder.nextAt)) throw new Problem(422, 'INVALID_IMPORT_REMINDER', 'A reminder has invalid identity, status or occurrence.')
      reminderIds.add(reminder.id)
      zonedLocalToUtc(reminder.localDateTime, reminder.timeZone)
      if (reminder.recurrence) {
        const { frequency, interval } = reminder.recurrence
        if (!Value.Check(RecurrenceSchema, { frequency, interval })) throw new Problem(422, 'INVALID_IMPORT_REMINDER', 'A reminder recurrence is invalid.')
      }
      for (const field of Object.keys(reminder)) if (!['id','noteId','localDateTime','timeZone','recurrence','nextAt','status','revision','createdAt','updatedAt'].includes(field)) report.warnings.push(`${reminder.id}: unsupported reminder field ${field}`)
      for (const value of [reminder.createdAt, reminder.updatedAt]) if (value && !timestamp(value)) throw new Problem(422, 'INVALID_IMPORT_REMINDER', 'A reminder timestamp is invalid.')
    }
    for (const revision of manifest.revisions ?? []) {
      if (!ids.has(revision.noteId) || !Number.isSafeInteger(revision.revision) || revision.revision < 1 || !timestamp(revision.createdAt)) throw new Problem(422, 'INVALID_IMPORT_HISTORY', 'A history revision has invalid identity or metadata.')
      if (revision.document) {
        validateCanonicalContent(revision.document)
        try { validateContent(revision.document) } catch { report.warnings.push(`${revision.noteId}: historical revision ${revision.revision} is preserved but uses formatting outside the current editor subset.`) }
      }
      if (revision.checklist) validateChecklist(revision.checklist)
      for (const field of Object.keys(revision)) if (!['noteId','revision','title','document','checklist','createdAt'].includes(field)) report.warnings.push(`${revision.noteId}: unsupported history field ${field}`)
    }
    for (const field of Object.keys(manifest)) if (!['format','version','representation','exportedAt','notes','labels','reminders','revisions','attachments'].includes(field)) report.warnings.push(`Unsupported manifest field: ${field}`)
  } else {
    let takeoutMediaBytes = 0
    for (const path of entries.keys()) if (path.endsWith('.json') && !entries.has(path.replace(/\.json$/i, '.html'))) report.warnings.push(`JSON-only Takeout note is unsupported: ${path}`)
    for (const entry of report.entries) {
      const html = parse(entries.get(entry.externalId)!.toString())
      if (html.querySelector('table,video,audio,canvas,svg')) report.warnings.push(`${entry.externalId}: tables, embedded audio/video and vector drawings are imported as text only.`)
      if (html.querySelector('a,strong,em,b,i,h1,h2,blockquote,pre,code')) report.warnings.push(`${entry.externalId}: HTML formatting is imported as plain text.`)
      const inspected = takeoutMedia(entries, entry.externalId)
      takeoutMediaBytes += inspected.totalBytes
      for (const warning of inspected.warnings) report.warnings.push(`${entry.externalId}: ${warning}`)
      if (inspected.rejected) report.canApply = false
      const metadata = entries.get(entry.externalId.replace(/\.html$/i, '.json'))
      if (metadata) {
        const values = JSON.parse(metadata.toString())
        takeoutLabelNames(values.labels)
        if (values.listContent && values.listContent.length !== html.querySelectorAll('li').length) report.warnings.push(`${entry.externalId}: checklist metadata without a matching HTML list is imported without nesting.`)
        if (values.color && color(values.color) === 'neutral' && String(values.color).toUpperCase() !== 'DEFAULT') report.warnings.push(`${entry.externalId}: unsupported Google color ${String(values.color)}`)
      }
      if (metadata) for (const field of Object.keys(JSON.parse(metadata.toString()))) {
        if (!['title','textContent','listContent','color','isPinned','isArchived','isTrashed','labels','createdTimestampUsec','editedTimestampUsec','userEditedTimestampUsec'].includes(field)) report.warnings.push(`${entry.externalId}: unsupported Google field ${field}`)
      }
    }
    if (takeoutMediaBytes > archiveLimits.mediaBytes) { report.canApply = false; report.warnings.push('Takeout images exceed 250 MiB.') }
  }
  return { ...report, digest: createHash('sha256').update(input).digest('hex') }
}

export async function previewImport(kind: ImportKind, input: Buffer) {
  try { return await inspectImport(kind, input) } catch (error) {
    if (error instanceof Problem) throw error
    throw new Problem(422, 'INVALID_IMPORT', 'The archive metadata or canonical content is invalid.')
  }
}

export type ImportStartOptions = MutationSyncOptions & { operationId?: string; acceptWarnings?: boolean | undefined; quota?: number | undefined }
export async function startImport(db: Kysely<Database>, ownerId: string, kind: ImportKind, input: Buffer, mediaRoot: string, schedule = true, options: ImportStartOptions = {}) {
  const preview = await previewImport(kind, input)
  if (!preview.canApply) throw new Problem(422, 'UNSUPPORTED_IMPORT', 'The archive has no supported notes or contains invalid data.')
  if (preview.warnings.length && !options.acceptWarnings) throw new Problem(422, 'IMPORT_REVIEW_REQUIRED', 'Review the preview warnings before applying this archive.')
  const digest = createHash('sha256').update(input).digest('hex')
  const quota = options.quota ?? 2_147_483_648
  const committed = await commitWithReceipt(db, {
    ownerId, operationId: options.operationId ?? randomUUID(), endpoint: '/imports/start', payload: { kind, digest, acceptWarnings: options.acceptWarnings ?? false }, ...options,
    write: async (trx) => {
      await reserveImportQuota(trx, ownerId, input.length, quota)
      const owner = await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
      const id = randomUUID()
      const report = await sanitizeImportReport(trx, ownerId, kind, preview.entries)
      await trx.insertInto('imports').values({ owner_id: ownerId, id, kind, total: preview.total, key_version: 2,
        archive_digest: digest, archive_size: input.length, origin_epoch: owner.sync_epoch, source_state: 'staging', source_delete_after: new Date(Date.now() + importRetentionMs),
        progress: report.filter((entry) => entry.status !== 'pending').length, report: JSON.stringify(report) }).execute()
      return { result: { id, total: preview.total }, resourceType: 'import', resourceId: id, kind: 'import.staged', eventPayload: { id } }
    }
  })
  await stageImportSource(db, ownerId, committed.id, input, mediaRoot)
  // The queued row survives a failed wake; maintenance will claim it again.
  if (schedule) void processImports(db, mediaRoot, { quota }).catch(() => {})
  return { ...committed, status: (await getImport(db, ownerId, committed.id)).status, warnings: preview.warnings }
}

export async function getImport(db: Kysely<Database>, ownerId: string, id: string) {
  const row = await db.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirst()
  if (!row) throw new Problem(404, 'IMPORT_NOT_FOUND', 'The import was not found.')
  return {
    id: row.id, kind: row.kind, epoch: presentEpoch(row.origin_epoch ?? '1'), status: row.status, progress: row.progress, total: row.total,
    sourceState: row.source_state, retryAvailable: row.source_state === 'ready' && row.source_delete_after > new Date(), sourceDeleteAfter: row.source_delete_after.toISOString(), retainedSourceBytes: row.source_state === 'deleted' ? 0 : Number(row.archive_size),
    report: row.report, error: row.error, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString()
  }
}

export async function listImports(db: Kysely<Database>, ownerId: string) {
  const rows = await db.selectFrom('imports').select('id').where('owner_id', '=', ownerId).orderBy('created_at', 'desc').limit(100).execute()
  return { imports: await Promise.all(rows.map((row) => getImport(db, ownerId, row.id))) }
}

export async function discardImportSource(db: Kysely<Database>, ownerId: string, id: string, operationId: string, options: MutationSyncOptions = {}) {
  const result = await commitWithReceipt(db, {
    ownerId, operationId, ...options, endpoint: '/imports/discard-source', payload: { id },
    write: async (trx) => {
      const row = await trx.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).executeTakeFirst()
      if (!row) throw new Problem(404, 'IMPORT_NOT_FOUND', 'The import was not found.')
      await trx.updateTable('imports').set({ status: row.status === 'succeeded' ? 'succeeded' : 'cancelled', lease_token: null, lease_until: null, source_delete_after: new Date(0) }).where('owner_id', '=', ownerId).where('id', '=', id).execute()
      return { result: { id }, resourceType: 'import', resourceId: id, kind: 'import.source-discarded', eventPayload: { id } }
    }
  })
  await cleanupImportStorage(db, new Date(), { ownerId, id })
  return result
}

function operation(importId: string, value: string, context?: ImportContext) {
  return context && (context.keyVersion >= 2 || !/^\d+$/.test(context.epoch)) ? `import-v2:${createHash('sha256').update(`${importId}:${context.epoch}:${value}`).digest('hex')}` : importOperationKey(importId, value)
}
type ImportContext = { token: string; epoch: string; keyVersion: number; quota: number; mediaIds: Map<string, string> }

async function importLabel(db: Kysely<Database>, ownerId: string, importId: string, name: string, context: ImportContext, metadata?: { revision?: number; createdAt?: string }) {
  const normalized = name.trim().toLocaleLowerCase()
  const existing = await db.selectFrom('labels').select('id').where('owner_id', '=', ownerId).where('normalized_name', '=', normalized).executeTakeFirst()
  if (existing) return existing.id
  const created = await createLabel(db, ownerId, name, operation(importId, `label-${name}`, context), {}, metadata)
  return created.id
}

function color(value: unknown) {
  const colors: Record<string, string> = {
    DEFAULT: 'neutral', RED: 'coral', ORANGE: 'peach', YELLOW: 'amber', GREEN: 'mint', TEAL: 'teal',
    BLUE: 'sky', 'DARK BLUE': 'ocean', CERULEAN: 'ocean', PURPLE: 'violet', PINK: 'pink', BROWN: 'cocoa', GRAY: 'slate'
  }
  return colors[String(value ?? 'DEFAULT').toUpperCase()] ?? 'neutral'
}

function timestamp(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value / 1000).toISOString()
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  return undefined
}

function literalTextContent(text: string): ContentDocument {
  const paragraphs = text.split(/\r\n?|\n/).map((line) => ({
    type: 'paragraph' as const,
    ...(line ? { content: [{ type: 'text' as const, text: line }] } : {})
  }))
  return { version: 1, document: { type: 'doc', content: paragraphs } }
}

function takeoutLabelNames(labels: unknown): string[] {
  if (labels === undefined || labels === null) return []
  if (!Array.isArray(labels)) throw new Problem(422, 'INVALID_IMPORT_LABEL', 'Takeout labels must be an array of names between 1 and 80 characters.')
  return labels.map((label: unknown) => {
    const name = label && typeof label === 'object' && 'name' in label ? label.name : undefined
    if (typeof name !== 'string' || Array.from(name).length < 1 || Array.from(name).length > 80) throw new Problem(422, 'INVALID_IMPORT_LABEL', 'Takeout labels must have names between 1 and 80 characters.')
    return name
  })
}

async function importMedia(db: Kysely<Database>, ownerId: string, importId: string, entries: Map<string, Buffer>, media: NonNullable<Manifest['attachments']>[number], mediaRoot: string, context: ImportContext) {
  const content = entries.get(media.path)
  if (!content) throw new Problem(422, 'MISSING_IMPORT_MEDIA', 'A referenced source file is missing.')
  return stageImportMedia(db, ownerId, importId, context.token, context.epoch, media.id, content, { filename: safeFilename(media.filename), mediaType: media.mediaType, kind: media.kind }, mediaRoot, context.quota, (value) => operation(importId, value, context))
}

async function commitImportedNote(db: Kysely<Database>, ownerId: string, importId: string, source: ImportKind, externalId: string, context: ImportContext, write: (trx: Kysely<Database>) => Promise<string>) {
  externalId = importSourceKey(source, externalId)
  return db.transaction().execute(async (trx) => {
    await requireImportLease(trx, ownerId, importId, context.token)
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`${ownerId}:${source}:${externalId}`}))`.execute(trx)
    const existing = await trx.selectFrom('import_provenance').select('note_id').where('owner_id', '=', ownerId)
      .where('source', '=', source).where('external_id', '=', externalId).executeTakeFirst()
    if (existing) return { noteId: existing.note_id, duplicate: true }
    const noteId = await write(trx)
    await trx.insertInto('import_provenance').values({ owner_id: ownerId, note_id: noteId, source, external_id: externalId, import_id: importId }).execute()
    return { noteId, duplicate: false }
  })
}

async function importOpenKeepNote(db: Kysely<Database>, ownerId: string, importId: string, note: ExportNote, manifest: Manifest, entries: Map<string, Buffer>, mediaRoot: string, context: ImportContext) {
  const mediaIds = context.mediaIds
  const labelIds: string[] = []
  for (const sourceId of note.labelIds ?? []) {
    const label = manifest.labels?.find((item) => item.id === sourceId)
    if (label) labelIds.push(await importLabel(db, ownerId, importId, label.name, context, label))
  }
  const drawing = note.drawing ? { ...note.drawing, backgroundAttachmentId: note.drawing.backgroundAttachmentId ? mediaIds.get(note.drawing.backgroundAttachmentId) ?? null : null,
    ...(note.drawing.previewAttachmentId === undefined ? {} : { previewAttachmentId: note.drawing.previewAttachmentId ? mediaIds.get(note.drawing.previewAttachmentId) ?? null : null }) } as DrawingDocument : undefined
  const audioId = note.audioAttachmentId ? mediaIds.get(note.audioAttachmentId) : undefined
  const created = await createNote(db, ownerId, {
    type: note.type, title: String(note.title ?? ''),
    ...(note.type === 'text' ? { content: { format: 'json', value: note.document as ContentDocument } } : { checklist: note.checklist as ChecklistItem[] }),
    color: note.color ?? 'neutral', background: note.background ?? null,
    ...(note.pinned === undefined ? {} : { pinned: note.pinned }), ...(note.archived === undefined ? {} : { archived: note.archived }),
    labelIds, attachmentIds: [...new Set([...(note.attachmentIds ?? []), ...note.drawing?.backgroundAttachmentId ? [note.drawing.backgroundAttachmentId] : [], ...note.drawing?.previewAttachmentId ? [note.drawing.previewAttachmentId] : []])].map((id) => mediaIds.get(id)).filter((id): id is string => Boolean(id)),
    ...(drawing ? { drawing } : {}), ...(audioId ? { audioAttachmentId: audioId } : {}),
    createdAt: timestamp(note.createdAt), updatedAt: timestamp(note.updatedAt), revision: note.revision, rank: note.rank, ...(note.trashed ? { trashedAt: timestamp(note.trashedAt ?? note.updatedAt) ?? new Date().toISOString() } : {})
  }, operation(importId, `note-${note.id}`, context), {}, { preserveCanonicalContent: true })
  for (const revision of manifest.revisions?.filter((item) => item.noteId === note.id) ?? []) {
    await db.insertInto('note_revisions').values({
      owner_id: ownerId, note_id: created.id, revision: revision.revision, title: revision.title,
      document: revision.document ? JSON.stringify(revision.document) : undefined,
      checklist: revision.checklist ? JSON.stringify(revision.checklist) : undefined,
      created_at: new Date(revision.createdAt)
    }).onConflict((oc) => oc.doNothing()).execute()
  }
  for (const reminder of manifest.reminders?.filter((item) => item.noteId === note.id) ?? []) {
    await createReminder(db, ownerId, {
      noteId: created.id, localDateTime: reminder.localDateTime, timeZone: reminder.timeZone, nextAt: reminder.nextAt,
      ...(reminder.recurrence ? { recurrence: reminder.recurrence } : {})
    }, operation(importId, `reminder-${reminder.id}`, context), {}, { status: reminder.status, createdAt: reminder.createdAt, updatedAt: reminder.updatedAt, revision: reminder.revision })
  }
  return created.id
}

function takeoutMedia(entries: Map<string, Buffer>, externalId: string) {
  const root = parse(entries.get(externalId)!.toString('utf8'))
  const media: NonNullable<Manifest['attachments']> = []
  const warnings: string[] = []
  const paths = new Set<string>()
  let rejected = false
  let totalBytes = 0
  for (const image of root.querySelectorAll('img')) {
    const source = image.getAttribute('src')
    if (!source) { warnings.push('an image without a source was omitted.'); continue }
    let sourcePath: string
    try { sourcePath = decodeURIComponent(source.split(/[?#]/, 1)[0]!) } catch { warnings.push('an image with an invalid source path was omitted.'); continue }
    if (/^[a-z][a-z0-9+.-]*:/i.test(sourcePath) || sourcePath.startsWith('//')) { warnings.push('an external image was omitted.'); continue }
    const filename = safeFilename(sourcePath)
    const resolved = posix.normalize(posix.join(posix.dirname(externalId), sourcePath))
    const matches = entries.has(resolved) ? [resolved] : [...entries.keys()].filter((name) => safeFilename(name) === filename)
    if (matches.length !== 1) { warnings.push(`image ${filename} is ${matches.length ? 'ambiguous' : 'missing'} and was omitted.`); continue }
    const path = matches[0]!
    if (paths.has(path)) continue
    paths.add(path)
    const content = entries.get(path)!
    const extension = filename.toLowerCase().split('.').pop()
    const mediaType = extension === 'jpg' || extension === 'jpeg' ? 'image/jpeg' : extension === 'webp' ? 'image/webp' : extension === 'png' ? 'image/png' : undefined
    if (!mediaType) { warnings.push(`unsupported image format ${extension ?? 'unknown'}; ${filename} was omitted.`); continue }
    totalBytes += content.length
    if (content.length > 10 * 1024 * 1024) {
      rejected = true
      warnings.push(`image ${filename} exceeds the 10 MiB per-image limit.`)
      continue
    }
    const validSignature = mediaType === 'image/png'
      ? content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : mediaType === 'image/jpeg'
        ? content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff
        : content.subarray(0, 4).toString() === 'RIFF' && content.subarray(8, 12).toString() === 'WEBP'
    if (!validSignature) {
      rejected = true
      warnings.push(`image ${filename} does not match its declared ${mediaType} type.`)
      continue
    }
    media.push({
      id: `${externalId}-${path}`, filename, mediaType, kind: 'image', size: content.length, path
    })
  }
  return { media, warnings, rejected, totalBytes }
}

async function importTakeoutNote(db: Kysely<Database>, ownerId: string, importId: string, externalId: string, entries: Map<string, Buffer>, mediaRoot: string, context: ImportContext) {
  const root = parse(entries.get(externalId)!.toString('utf8'), { blockTextElements: { script: false, style: false, noscript: false, pre: true, code: true } })
  const metadataPath = externalId.replace(/\.html$/i, '.json')
  const metadata = entries.has(metadataPath) ? JSON.parse(entries.get(metadataPath)!.toString('utf8')) : {}
  const title = String(metadata.title ?? root.querySelector('title')?.textContent ?? externalId.split('/').pop()!.replace(/\.html$/i, ''))
  const listItems = root.querySelectorAll('li')
  const itemIds = new Map(listItems.map((item) => [item, randomUUID()]))
  let items = listItems.map((item) => {
    let parent = item.parentNode
    while (parent && parent.tagName !== 'LI') parent = parent.parentNode
    const text = item.childNodes.filter((node) => !('tagName' in node) || !['UL','OL'].includes(String(node.tagName))).map((node) => node.textContent).join('').trim()
    const checkbox = item.querySelectorAll('input').find((input) => {
      if (input.getAttribute('type')?.toLowerCase() !== 'checkbox') return false
      let owner = input.parentNode
      while (owner && owner.tagName !== 'LI') owner = owner.parentNode
      return owner === item
    })
    return { id: itemIds.get(item)!, text, checked: item.getAttribute('checked') === 'true' || checkbox?.hasAttribute('checked') === true, parentId: parent ? itemIds.get(parent) ?? null : null }
  })
  if (Array.isArray(metadata.listContent)) items = metadata.listContent.map((item: { text: string; isChecked?: boolean }, index: number) => ({
    id: items[index]?.id ?? randomUUID(), text: String(item.text ?? ''), checked: Boolean(item.isChecked),
    parentId: metadata.listContent.length === items.length ? items[index]?.parentId ?? null : null
  }))
  const text = typeof metadata.textContent === 'string' ? metadata.textContent : root.querySelector('body')?.structuredText ?? root.textContent
  const attachmentIds = [...context.mediaIds.values()]
  const labelIds: string[] = []
  for (const name of takeoutLabelNames(metadata.labels)) labelIds.push(await importLabel(db, ownerId, importId, name, context))
  const created = await createNote(db, ownerId, {
    type: items.length ? 'checklist' : 'text', title,
    ...(items.length ? { checklist: items } : { content: { format: 'json', value: literalTextContent(text) } }),
    color: color(metadata.color), pinned: metadata.isPinned, archived: metadata.isArchived,
    labelIds, attachmentIds, createdAt: timestamp(metadata.createdTimestampUsec), updatedAt: timestamp(metadata.editedTimestampUsec ?? metadata.userEditedTimestampUsec), ...(metadata.isTrashed ? { trashedAt: timestamp(metadata.editedTimestampUsec ?? metadata.userEditedTimestampUsec) ?? new Date().toISOString() } : {})
  }, operation(importId, `takeout-${externalId}`, context))
  return created.id
}

export async function recordImportProgress(db: Kysely<Database>, ownerId: string, importId: string, report: ReportEntry[], leaseToken: string) {
  await db.transaction().execute(async (trx) => {
    const row = await requireImportLease(trx, ownerId, importId, leaseToken)
    const sanitized = await sanitizeImportReport(trx, ownerId, row.kind, report)
    const progress = sanitized.filter((entry) => entry.status !== 'pending').length
    const result = await trx.updateTable('imports').set({ progress, report: JSON.stringify(sanitized), lease_until: new Date(Date.now() + 60_000), updated_at: new Date() })
      .where('owner_id', '=', ownerId).where('id', '=', importId).where('lease_token', '=', leaseToken).where('lease_until', '>', new Date()).executeTakeFirst()
    if (result.numUpdatedRows !== 1n) throw new Problem(409, 'IMPORT_LEASE_LOST', 'The import lease expired before progress was committed.')
  })
}

export async function cancelImport(db: Kysely<Database>, ownerId: string, id: string, operationId: string, options: MutationSyncOptions = {}) {
  return commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, originEpoch: options.originEpoch, queuedAt: options.queuedAt, endpoint: '/imports/cancel', payload: { id },
    write: async (trx) => {
      const row = await trx.updateTable('imports').set({ status: 'cancelled', lease_token: null, lease_until: null, updated_at: new Date() })
        .where('owner_id', '=', ownerId).where('id', '=', id).where('status', 'in', ['queued', 'running']).returningAll().executeTakeFirst()
      if (!row) throw new Problem(409, 'IMPORT_NOT_CANCELLABLE', 'The import cannot be cancelled in its current state.')
      return { result: { id, status: 'cancelled' as const }, resourceType: 'import', resourceId: id, kind: 'import.cancelled', eventPayload: { id, status: 'cancelled' } }
    }
  })
}

export async function retryImport(db: Kysely<Database>, ownerId: string, id: string, operationId: string, mediaRoot: string, options: MutationSyncOptions & { quota?: number | undefined; schedule?: boolean } = {}) {
  const result = await commitWithReceipt(db, {
    ownerId, operationId, epoch: options.epoch, originEpoch: options.originEpoch, queuedAt: options.queuedAt, endpoint: '/imports/retry', payload: { id },
    write: async (trx) => {
      const row = await trx.selectFrom('imports').selectAll().where('owner_id', '=', ownerId).where('id', '=', id).forUpdate().executeTakeFirst()
      if (!row) throw new Problem(404, 'IMPORT_NOT_FOUND', 'The import was not found.')
      if (row.source_state !== 'ready' || row.source_delete_after <= new Date()) throw new Problem(409, 'IMPORT_SOURCE_EXPIRED', 'Select the original archive and start a new import.')
      if (!['failed', 'cancelled'].includes(row.status)) throw new Problem(409, 'IMPORT_NOT_RETRYABLE', 'Only failed or cancelled imports can be retried.')
      const report = (row.report as ReportEntry[]).map((entry) => entry.status === 'failed' ? { ...entry, status: 'pending' as const, warnings: [] } : entry)
      const updated = await trx.updateTable('imports').set({ status: 'queued', report: JSON.stringify(report), error: null, origin_epoch: (await trx.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()).sync_epoch, source_delete_after: new Date(Date.now() + importRetentionMs), lease_token: null, lease_until: null, updated_at: new Date() })
        .where('owner_id', '=', ownerId).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
      return { result: { id, status: updated.status }, resourceType: 'import', resourceId: id, kind: 'import.queued', eventPayload: { id, status: updated.status } }
    }
  })
  if (options.schedule !== false) void processImports(db, mediaRoot, { quota: options.quota }).catch(() => {})
  return result
}

export async function processImports(db: Kysely<Database>, mediaRoot: string, options: { quota?: number | undefined; afterMediaStaged?: () => Promise<void> } = {}) {
  const claimed = await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom('imports').selectAll().where((eb) => eb.or([
      eb('status', '=', 'queued'), eb.and([eb('status', '=', 'running'), eb('lease_until', '<=', new Date())])
    ])).where('source_state', 'in', ['ready', 'legacy']).orderBy('created_at').forUpdate().skipLocked().limit(1).executeTakeFirst()
    if (!row) return null
    const token = randomUUID()
    await trx.updateTable('imports').set({ status: 'running', lease_token: token, lease_until: new Date(Date.now() + 60_000), updated_at: new Date() })
      .where('owner_id', '=', row.owner_id).where('id', '=', row.id).execute()
    return { ...row, lease_token: token }
  })
  if (!claimed) return 0
  try {
    const owner = await db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', claimed.owner_id).executeTakeFirstOrThrow()
    if (claimed.origin_epoch !== owner.sync_epoch) throw new Problem(409, 'IMPORT_LINEAGE_CHANGED', 'Review this retained import before retrying it in the restored server.')
    const input = await readFile(`${mediaRoot}/${claimed.id}.import`)
    if (claimed.archive_digest && createHash('sha256').update(input).digest('hex') !== claimed.archive_digest) throw new Problem(409, 'IMPORT_DIGEST_MISMATCH', 'The retained archive changed.')
    if (claimed.source_state === 'legacy') await stageImportSource(db, claimed.owner_id, claimed.id, input, mediaRoot, claimed.lease_token)
    const entries = await readArchive(input)
    const report = claimed.report as ReportEntry[]
    const sourceEntries = claimed.kind === 'openkeep' ? previewOpenKeep(entries).entries : previewTakeout(entries).entries
    const sourceIds = new Map(sourceEntries.map((entry) => [importSourceKey(claimed.kind, entry.externalId), entry.externalId]))
    const manifest = claimed.kind === 'openkeep' ? JSON.parse(entries.get('manifest.json')!.toString('utf8')) as Manifest : null
    if (manifest?.labels?.length) await db.transaction().execute(async (trx) => {
      await requireImportLease(trx, claimed.owner_id, claimed.id, claimed.lease_token!)
      const context: ImportContext = { token: claimed.lease_token!, epoch: claimed.origin_epoch!, keyVersion: claimed.key_version, quota: options.quota ?? 2_147_483_648, mediaIds: new Map() }
      for (const label of manifest.labels!) await importLabel(trx, claimed.owner_id, claimed.id, label.name, context, label)
    })
    for (const entry of report) {
      if (entry.status !== 'pending') continue
      try {
        const sourceId = sourceIds.get(importSourceKey(claimed.kind, entry.externalId))
        if (!sourceId) throw new Problem(422, 'IMPORT_SOURCE_MISSING', 'The source entry is missing.')
        const sourceNote = manifest?.notes.find((note) => note.id === sourceId)
        const context: ImportContext = { token: claimed.lease_token!, epoch: claimed.origin_epoch!, keyVersion: claimed.key_version, quota: options.quota ?? 2_147_483_648, mediaIds: new Map() }
        const prior = await db.selectFrom('import_provenance').select('note_id').where('owner_id', '=', claimed.owner_id).where('source', '=', claimed.kind).where('external_id', '=', entry.externalId).executeTakeFirst()
        const media = claimed.kind === 'openkeep' ? (manifest!.attachments ?? []).filter((item) => sourceNote!.attachmentIds?.includes(item.id) || sourceNote!.audioAttachmentId === item.id || sourceNote!.drawing?.backgroundAttachmentId === item.id || sourceNote!.drawing?.previewAttachmentId === item.id) : takeoutMedia(entries, sourceId).media
        if (!prior) for (const item of media) context.mediaIds.set(item.id, await importMedia(db, claimed.owner_id, claimed.id, entries, item, mediaRoot, context))
        await options.afterMediaStaged?.()
        const committed = await commitImportedNote(db, claimed.owner_id, claimed.id, claimed.kind, entry.externalId, context, (trx) => claimed.kind === 'openkeep'
          ? importOpenKeepNote(trx, claimed.owner_id, claimed.id, sourceNote!, manifest!, entries, mediaRoot, context)
          : importTakeoutNote(trx, claimed.owner_id, claimed.id, sourceId, entries, mediaRoot, context))
        entry.noteId = committed.noteId
        entry.status = committed.duplicate ? 'duplicate' : 'imported'
      } catch (cause) {
        entry.status = 'failed'
        entry.warnings.push(cause instanceof Problem ? cause.code : 'IMPORT_FAILED')
      }
      await recordImportProgress(db, claimed.owner_id, claimed.id, report, claimed.lease_token!)
    }
    const failed = report.some((entry) => entry.status === 'failed')
    const finished = await db.updateTable('imports').set({ status: failed ? 'failed' : 'succeeded', error: failed ? 'Some notes could not be imported. Retry after reviewing the report.' : null, lease_token: null, lease_until: null, updated_at: new Date() })
      .where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.id).where('lease_token', '=', claimed.lease_token)
      .where('status', '=', 'running').where('lease_until', '>', sql<Date>`clock_timestamp()`).executeTakeFirst()
    if (finished.numUpdatedRows !== 1n) return 0
    if (!failed) await cleanupImportStorage(db, new Date(), { ownerId: claimed.owner_id, id: claimed.id })
    return 1
  } catch (cause) {
    await db.updateTable('imports').set({ status: 'failed', error: cause instanceof Problem ? cause.code : 'Import failed. The source archive is retained for retry.', lease_token: null, lease_until: null, updated_at: new Date() })
      .where('owner_id', '=', claimed.owner_id).where('id', '=', claimed.id).where('lease_token', '=', claimed.lease_token)
      .where('status', '=', 'running').where('lease_until', '>', sql<Date>`clock_timestamp()`).execute()
    return 0
  }
}
