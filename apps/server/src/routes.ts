import type { FastifyRequest } from 'fastify'
import type { TypeBoxFastify } from './app'
import { readFile, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { archiveLimits, routeSchemas, type Preferences } from '@openkeep/contracts'
import { changePassword, createFirstOwner, toUser, verifyCredentialsForIssuance } from './accounts'
import {
  clearSessionCookie,
  createSession,
  deriveToken,
  requireActor,
  requireScope,
  requireSession,
  setSessionCookie,
  toToken
} from './auth'
import type { ServerConfig } from './config'
import { Problem } from './problem'
import { batchNotes, convertNoteToChecklist, convertNoteToText, createNote, getNote, listNotes, purgeNote, reorderNote, restoreNote, searchNotes, trashNote, updateNote } from './notes'
import { createLabel, deleteLabel, listLabels, renameLabel } from './labels'
import { attachmentForDownload, attachmentMetadata, completeUpload, createUpload, deleteAttachment, parseRange, streamAttachment, writeUploadContent } from './media'
import { cancelProcessingJob, createProcessingJob, listProcessingJobs, retryProcessingJob } from './processing'
import { closeReminder, createReminder, listNotifications, listReminders, snoozeReminder, updateNotification, updateReminder } from './reminders'
import { listPushSubscriptions, revokePushSubscription, subscribePush } from './push'
import { listNoteHistory, restoreNoteHistory } from './history'
import { prepareAccountExport } from './export'
import { cancelImport, discardImportSource, getImport, listImports, previewImport, processImports, retryImport, startImport } from './import'
import type { AppWork } from './app-work'
import { presentEpoch } from './lineage'
import { bootstrapSync, replayChanges, streamSync } from './sync-api'
import { commitWithReceipt } from './sync'
import { createPreviewService, readLinkPreview, presentPreview } from './link-previews'
import type { SyncLifetime } from './sync-lifetime'

function mutationSyncOptions(request: FastifyRequest) {
  const epoch = request.headers['sync-epoch']
  const queuedAt = request.headers['operation-queued-at']
  const originEpoch = request.headers['operation-origin-epoch']
  const epochValue = Array.isArray(epoch) ? epoch[0] : epoch
  const queuedAtValue = Array.isArray(queuedAt) ? queuedAt[0] : queuedAt
  const originValue = Array.isArray(originEpoch) ? originEpoch[0] : originEpoch
  return { epoch: epochValue === undefined ? undefined : /^\d+$/.test(epochValue) ? Number(epochValue) : epochValue, originEpoch: originValue === undefined ? undefined : /^\d+$/.test(originValue) ? Number(originValue) : originValue, queuedAt: queuedAtValue }
}

function expectedRevision(value: string | undefined) {
  if (!value) throw new Problem(428, 'PRECONDITION_REQUIRED', 'Provide the current revision in If-Match.')
  const revision = Number(value.replace(/^W\//, '').replaceAll('"', ''))
  if (!Number.isInteger(revision) || revision < 1) {
    throw new Problem(400, 'INVALID_REVISION', 'If-Match must contain a numeric revision.')
  }
  return revision
}

export function registerRoutes(app: TypeBoxFastify, db: Kysely<Database>, config: ServerConfig, lifetime: SyncLifetime, work: AppWork) {
  const createPreview = createPreviewService(db)
  app.get('/api/v1/notes/:id/link-preview', { schema: routeSchemas.getLinkPreview }, async (request, reply) => {
    const actor = await requireActor(db, request); requireScope(actor, 'notes:read')
    reply.header('Cache-Control', 'private, no-store')
    const preview = await readLinkPreview(db, actor.user.id, request.params.id)
    return { preview: preview ? presentPreview(preview) : null }
  })
  app.post('/api/v1/notes/:id/link-preview', { schema: routeSchemas.createLinkPreview, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const actor = await requireActor(db, request); requireScope(actor, 'notes:read'); requireScope(actor, 'notes:write')
    reply.header('Cache-Control', 'private, no-store')
    return { preview: await createPreview(actor.user.id, request.params.id, mutationSyncOptions(request)) }
  })
  app.get('/api/v1/notes/:id/link-preview/image', { schema: routeSchemas.getLinkPreviewImage }, async (request, reply) => {
    const actor = await requireActor(db, request); requireScope(actor, 'notes:read')
    const preview = await readLinkPreview(db, actor.user.id, request.params.id)
    if (!preview?.image) throw new Problem(404, 'NOT_FOUND', 'Preview image not found.')
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(preview.image)
  })
  app.post('/share', { schema: { tags: ['Capture'], hide: true } }, async (request, reply) => {
    if (!config.staticRoot) throw new Problem(404, 'NOT_FOUND', 'The shared capture target is unavailable in development.')
    const values: Record<string, string> = {}
    for await (const part of request.parts()) {
      if (part.type !== 'field' || !['title', 'text', 'url'].includes(part.fieldname)) continue
      values[part.fieldname] = String(part.value).slice(0, 500_000)
    }
    const handoff = JSON.stringify(values).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
    const html = await readFile(resolve(config.staticRoot, 'index.html'), 'utf8')
    return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').type('text/html; charset=utf-8').send(
      html.replace('</body>', () => `<script type="application/json" id="openkeep-share-data">${handoff}</script></body>`)
    )
  })

  app.get('/health', { schema: { tags: ['Service'], hide: true } }, async () => ({ status: 'ok' }))
  app.get('/ready', { schema: { tags: ['Service'], hide: true } }, async () => {
    await sql`SELECT 1`.execute(db)
    return { status: 'ready' }
  })
  app.get('/api/v1/capabilities', { schema: routeSchemas.capabilities }, async () => ({
    apiVersion: 'v1' as const,
    contentVersions: [1],
    registration: 'closed' as const,
    optionalWorkers: ['ocr', 'transcription'],
    push: { enabled: Boolean(config.vapidPublicKey && config.vapidPrivateKey), publicKey: config.vapidPublicKey ?? null },
    trashRetentionDays: config.trashRetentionDays
  }))

  app.post('/api/v1/imports/preview', { schema: routeSchemas.previewImport, bodyLimit: archiveLimits.compressedBytes }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    const owner = await db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', actor.user.id).executeTakeFirstOrThrow()
    return { ...await previewImport(request.query.kind, request.body as Buffer), epoch: presentEpoch(owner.sync_epoch) }
  })
  app.post('/api/v1/imports', { schema: routeSchemas.startImport, bodyLimit: archiveLimits.compressedBytes }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    const result = await startImport(db, actor.user.id, request.query.kind, request.body as Buffer, config.mediaRoot, false, { ...mutationSyncOptions(request), operationId: request.headers['idempotency-key']!, acceptWarnings: request.query.acceptWarnings, quota: config.mediaQuotaBytes })
    work.run('imports', () => processImports(db, config.mediaRoot, { quota: config.mediaQuotaBytes }))
    reply.code(201).send(result)
  })
  app.post('/api/v1/imports/:id/cancel', { schema: routeSchemas.cancelImport }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    return cancelImport(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })
  app.post('/api/v1/imports/:id/retry', { schema: routeSchemas.retryImport }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    const result = await retryImport(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, config.mediaRoot, { ...mutationSyncOptions(request), quota: config.mediaQuotaBytes, schedule: false })
    work.run('imports', () => processImports(db, config.mediaRoot, { quota: config.mediaQuotaBytes }))
    return result
  })
  app.get('/api/v1/imports', { schema: routeSchemas.listImports }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    return listImports(db, actor.user.id)
  })
  app.post('/api/v1/imports/:id/discard-source', { schema: routeSchemas.discardImportSource }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    return discardImportSource(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })
  app.get('/api/v1/imports/:id', { schema: routeSchemas.getImport }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'import')
    return getImport(db, actor.user.id, request.params.id)
  })

  app.get('/api/v1/export', { schema: routeSchemas.exportAccount }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'export')
    const controller = new AbortController()
    request.raw.once('aborted', () => controller.abort())
    reply.raw.once('close', () => { if (!reply.raw.writableFinished) controller.abort() })
    const archive = await prepareAccountExport(db, actor.user.id, config.mediaRoot, request.query.format ?? 'json', { signal: controller.signal })
    const stream = createReadStream(archive.path)
    stream.once('close', () => { void archive.dispose().catch((error) => app.log.error({ err: error }, 'Export snapshot cleanup failed')) })
    return reply.header('content-type', 'application/zip').header('content-disposition', 'attachment; filename="openkeep-export.zip"').send(stream)
  })

  app.get('/api/v1/notes/:id/history', { schema: routeSchemas.listNoteHistory }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return { revisions: await listNoteHistory(db, actor.user.id, request.params.id) }
  })
  app.post('/api/v1/notes/:id/history/:revision/restore', { schema: routeSchemas.restoreNoteHistory }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return restoreNoteHistory(db, actor.user.id, request.params.id, request.params.revision, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.post('/api/v1/push/subscriptions', { schema: routeSchemas.subscribePush }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    const result = await subscribePush(db, actor.user.id, request.body, request.headers['idempotency-key']!, config, mutationSyncOptions(request))
    reply.code(201).send(result)
  })
  app.get('/api/v1/push/subscriptions', { schema: routeSchemas.listPushSubscriptions }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:read')
    return { subscriptions: await listPushSubscriptions(db, actor.user.id) }
  })
  app.delete('/api/v1/push/subscriptions/:id', { schema: routeSchemas.revokePushSubscription }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    return revokePushSubscription(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.post('/api/v1/reminders', { schema: routeSchemas.createReminder }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    const result = await createReminder(db, actor.user.id, request.body, request.headers['idempotency-key']!, mutationSyncOptions(request))
    reply.code(201).send(result)
  })
  app.get('/api/v1/reminders', { schema: routeSchemas.listReminders }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:read')
    return { reminders: await listReminders(db, actor.user.id, request.query.all, request.query.noteId) }
  })
  app.patch('/api/v1/reminders/:id', { schema: routeSchemas.updateReminder }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    return updateReminder(db, actor.user.id, request.params.id, request.body, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, mutationSyncOptions(request))
  })
  app.post('/api/v1/reminders/:id/snooze', { schema: routeSchemas.snoozeReminder }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    return snoozeReminder(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.body.minutes, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })
  app.post('/api/v1/reminders/:id/close', { schema: routeSchemas.closeReminder }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    return closeReminder(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, request.body.status, mutationSyncOptions(request))
  })
  app.get('/api/v1/notifications', { schema: routeSchemas.listNotifications }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:read')
    return { notifications: await listNotifications(db, actor.user.id) }
  })
  app.post('/api/v1/notifications/:id', { schema: routeSchemas.updateNotification }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'reminders:write')
    return updateNotification(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, request.body.action, mutationSyncOptions(request))
  })

  app.post('/api/v1/attachments/:id/jobs', { schema: routeSchemas.createProcessingJob }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    const result = await createProcessingJob(db, actor.user.id, request.params.id, request.body, request.headers['idempotency-key']!, mutationSyncOptions(request))
    reply.code(201).send(result)
  })

  app.get('/api/v1/jobs', { schema: routeSchemas.listProcessingJobs }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:read')
    return { jobs: await listProcessingJobs(db, actor.user.id, request.query.attachmentId) }
  })

  app.post('/api/v1/jobs/:id/cancel', { schema: routeSchemas.cancelProcessingJob }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    return cancelProcessingJob(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.post('/api/v1/jobs/:id/retry', { schema: routeSchemas.retryProcessingJob }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    return retryProcessingJob(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.post('/api/v1/uploads', { schema: routeSchemas.createUpload }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    const result = await createUpload(db, actor.user.id, request.body, request.headers['idempotency-key']!, config.mediaRoot, config.mediaQuotaBytes, mutationSyncOptions(request))
    reply.code(201).send(result)
  })

  app.put('/api/v1/uploads/:id/content', { schema: routeSchemas.uploadContent, bodyLimit: 52_428_800 }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    return writeUploadContent(db, actor.user.id, request.params.id, request.body as Buffer, config.mediaRoot, mutationSyncOptions(request))
  })

  app.post('/api/v1/uploads/:id/complete', { schema: routeSchemas.completeUpload }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    return completeUpload(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, config.mediaRoot, mutationSyncOptions(request))
  })

  app.get('/api/v1/attachments/:id/metadata', { schema: routeSchemas.attachmentMetadata }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:read')
    return attachmentMetadata(db, actor.user.id, request.params.id)
  })

  app.get('/api/v1/attachments/:id/thumbnail', { schema: routeSchemas.thumbnail }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:read')
    const media = await attachmentForDownload(db, actor.user.id, request.params.id, config.mediaRoot, true)
    const file = await stat(media.path)
    return streamAttachment(reply, 'image/webp', `${media.attachment.filename}.webp`, media.path, file.size)
  })

  app.get('/api/v1/attachments/:id', { schema: routeSchemas.getAttachment }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:read')
    const media = await attachmentForDownload(db, actor.user.id, request.params.id, config.mediaRoot)
    const file = await stat(media.path)
    const range = parseRange(request.headers.range, file.size)
    return streamAttachment(reply, media.attachment.media_type, media.attachment.filename, media.path, file.size, range)
  })

  app.delete('/api/v1/attachments/:id', { schema: routeSchemas.deleteAttachment }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'media:write')
    return deleteAttachment(db, actor.user.id, request.params.id, request.headers['idempotency-key']!, config.mediaRoot, mutationSyncOptions(request))
  })

  app.get('/api/v1/labels', { schema: routeSchemas.listLabels }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return { labels: await listLabels(db, actor.user.id) }
  })

  app.post('/api/v1/labels', { schema: routeSchemas.createLabel }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    const label = await createLabel(db, actor.user.id, request.body.name, request.headers['idempotency-key']!, mutationSyncOptions(request))
    reply.code(201).send(label)
  })

  app.patch('/api/v1/labels/:id', { schema: routeSchemas.updateLabel }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return renameLabel(db, actor.user.id, request.params.id, request.body.name, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.delete('/api/v1/labels/:id', { schema: routeSchemas.deleteLabel }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return deleteLabel(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, mutationSyncOptions(request))
  })

  app.get('/api/v1/search', { schema: routeSchemas.search }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return searchNotes(db, actor.user.id, request.query)
  })

  app.get('/api/v1/notes', { schema: routeSchemas.listNotes }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return listNotes(db, actor.user.id, {
      archived: request.query.archived ?? false,
      cursor: request.query.cursor,
      limit: request.query.limit ?? 50
    })
  })

  app.post('/api/v1/notes', { schema: routeSchemas.createNote }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    const result = await createNote(db, actor.user.id, request.body, request.headers['idempotency-key']!, {
      ...mutationSyncOptions(request)
    })
    reply.code(201).send(result)
  })

  app.get('/api/v1/notes/:id', { schema: routeSchemas.getNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return getNote(db, actor.user.id, request.params.id)
  })

  app.patch('/api/v1/notes/:id', { schema: routeSchemas.updateNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return updateNote(
      db, actor.user.id, request.params.id, request.body,
      expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
        ...mutationSyncOptions(request)
      }
    )
  })

  app.post('/api/v1/notes/:id/convert-to-checklist', { schema: routeSchemas.convertNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return convertNoteToChecklist(
      db, actor.user.id, request.params.id, request.body.source,
      expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
        ...mutationSyncOptions(request)
      }, request.body.metadata, request.body.itemIdMode
    )
  })

  app.post('/api/v1/notes/:id/convert-to-text', { schema: routeSchemas.convertNoteToText }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return convertNoteToText(
      db, actor.user.id, request.params.id,
      expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
        ...mutationSyncOptions(request)
      }, request.body.metadata
    )
  })

  app.post('/api/v1/notes/:id/restore', { schema: routeSchemas.restoreNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return restoreNote(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
      ...mutationSyncOptions(request)
    })
  })

  app.post('/api/v1/notes/:id/reorder', { schema: routeSchemas.reorderNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return reorderNote(db, actor.user.id, request.params.id, request.body.targetId, request.body.direction, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
      ...mutationSyncOptions(request)
    })
  })

  app.post('/api/v1/notes/batch', { schema: routeSchemas.batchNotes }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return batchNotes(db, actor.user.id, request.body.actions, mutationSyncOptions(request))
  })

  app.get('/api/v1/sync/context', { schema: routeSchemas.mutationContext }, async (request) => {
    const actor = await requireActor(db, request)
    const stream = await db.selectFrom('owner_streams').select(['sync_epoch', 'lineage_started_at']).where('owner_id', '=', actor.user.id).executeTakeFirstOrThrow()
    return { accountId: actor.user.id, epoch: presentEpoch(stream.sync_epoch), lineageStartedAt: stream.lineage_started_at.toISOString(), serverTime: new Date().toISOString() }
  })

  app.get('/api/v1/sync/bootstrap', { schema: routeSchemas.bootstrap }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return bootstrapSync(db, actor.user.id, request.query, actor.scopes)
  })

  app.get('/api/v1/sync/changes', { schema: routeSchemas.changes }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:read')
    return replayChanges(db, actor.user.id, request.query.epoch, request.query.after, request.query.limit, actor.scopes)
  })

  app.get('/api/v1/sync/events', { schema: routeSchemas.events }, async (request, reply) => {
    await streamSync(db, request, reply, request.query.epoch, request.query.after, lifetime)
  })

  app.post('/api/v1/notes/:id/trash', { schema: routeSchemas.trashNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return trashNote(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
      ...mutationSyncOptions(request)
    })
  })

  app.post('/api/v1/notes/:id/purge', { schema: routeSchemas.purgeNote }, async (request) => {
    const actor = await requireActor(db, request)
    requireScope(actor, 'notes:write')
    return purgeNote(db, actor.user.id, request.params.id, expectedRevision(request.headers['if-match']), request.headers['idempotency-key']!, {
      ...mutationSyncOptions(request)
    })
  })

  app.get('/api/v1/auth/setup', { schema: routeSchemas.setupStatus }, async () => {
    const result = await db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    return { required: Number(result.count) === 0 }
  })

  app.post('/api/v1/auth/setup', { schema: routeSchemas.setup }, async (request, reply) => {
    const user = await createFirstOwner(db, request.body)
    const session = await createSession(db, user.id, config.sessionDays)
    setSessionCookie(reply, session.raw, config, session.session.expires_at)
    reply.code(201).send({ user: toUser(user) })
  })

  app.post('/api/v1/auth/login', {
    schema: routeSchemas.login,
    config: { rateLimit: { max: config.loginRateLimit, timeWindow: 60_000 } }
  }, async (request, reply) => {
    const { user, session } = await db.transaction().execute(async (trx) => {
      const user = await verifyCredentialsForIssuance(trx, request.body.username, request.body.password)
      const session = await createSession(trx, user.id, config.sessionDays)
      return { user, session }
    })
    setSessionCookie(reply, session.raw, config, session.session.expires_at)
    return { user: toUser(user) }
  })

  app.post('/api/v1/auth/logout', { schema: routeSchemas.logout }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    await db.updateTable('sessions').set({ revoked_at: new Date() })
      .where('id_hash', '=', actor.sessionHash!).execute()
    clearSessionCookie(reply, config)
    reply.code(204).send(null)
  })

  app.post('/api/v1/auth/rotate', { schema: routeSchemas.rotate }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const rotated = await db.transaction().execute(async (trx) => {
      await trx.selectFrom('users').select('id').where('id', '=', actor.user.id).forUpdate().executeTakeFirstOrThrow()
      const current = await trx.selectFrom('sessions').selectAll().where('id_hash', '=', actor.sessionHash!)
        .forUpdate().executeTakeFirstOrThrow()
      if (current.revoked_at || current.replaced_by_hash || current.expires_at <= new Date()) {
        throw new Problem(401, 'SESSION_EXPIRED', 'The session is no longer active. Log in again.')
      }
      const session = await createSession(trx, actor.user.id, config.sessionDays)
      await trx.updateTable('sessions').set({
        revoked_at: new Date(),
        replaced_by_hash: session.session.id_hash
      }).where('id_hash', '=', actor.sessionHash!).execute()
      return session
    })
    setSessionCookie(reply, rotated.raw, config, rotated.session.expires_at)
    return { user: actor.user }
  })

  app.get('/api/v1/me', { schema: routeSchemas.me }, async (request, reply) => {
    const actor = await requireActor(db, request)
    reply.header('ETag', `"${actor.user.preferencesRevision}"`)
    return { user: actor.user }
  })

  app.patch('/api/v1/me', { schema: routeSchemas.updateProfile }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const displayName = request.body.displayName.trim()
    if (!displayName) throw new Problem(400, 'INVALID_PROFILE', 'Display name cannot be empty.')
    return commitWithReceipt(db, {
      ownerId: actor.user.id,
      ...mutationSyncOptions(request),
      operationId: request.headers['idempotency-key']!,
      endpoint: '/me',
      payload: { displayName },
      write: async (trx) => {
        const updated = await trx.updateTable('users').set({ display_name: displayName })
          .where('id', '=', actor.user.id).returningAll().executeTakeFirstOrThrow()
        return {
          result: { user: toUser(updated) },
          resourceType: 'account', resourceId: actor.user.id,
          kind: 'account.profile_updated', eventPayload: { displayName }
        }
      }
    })
  })

  app.post('/api/v1/auth/password', {
    schema: routeSchemas.changePassword,
    config: { rateLimit: { max: config.loginRateLimit, timeWindow: 60_000 } }
  }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const user = await changePassword(db, actor.user.id, actor.user.username, request.body.currentPassword, request.body.newPassword, actor.sessionHash!)
    return { user }
  })

  app.patch('/api/v1/me/preferences', { schema: routeSchemas.preferences }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const revision = expectedRevision(request.headers['if-match'])
    const preferences = request.body as Preferences
    return commitWithReceipt(db, {
      ownerId: actor.user.id,
      ...mutationSyncOptions(request),
      operationId: request.headers['idempotency-key']!,
      endpoint: '/me/preferences',
      payload: { revision, preferences },
      write: async (trx) => {
        const updated = await trx.updateTable('users').set({
          preferences,
          preferences_revision: revision + 1
        }).where('id', '=', actor.user.id)
          .where('preferences_revision', '=', revision)
          .returningAll().executeTakeFirst()
        if (!updated) throw new Problem(412, 'STALE_REVISION', 'Preferences changed since they were read. Fetch them again.')
        return {
          result: { user: toUser(updated) },
          resourceType: 'account', resourceId: actor.user.id,
          revision: updated.preferences_revision, kind: 'preferences.updated', eventPayload: preferences
        }
      }
    })
  })

  app.get('/api/v1/sessions', { schema: routeSchemas.sessions }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const sessions = await db.selectFrom('sessions').selectAll()
      .where('user_id', '=', actor.user.id)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      .orderBy('created_at', 'desc').execute()
    return {
      sessions: sessions.map((session) => ({
        id: session.id_hash,
        createdAt: session.created_at.toISOString(),
        lastUsedAt: session.last_used_at.toISOString(),
        expiresAt: session.expires_at.toISOString(),
        current: session.id_hash === actor.sessionHash
      }))
    }
  })

  app.delete('/api/v1/sessions/:id', { schema: routeSchemas.revokeSession }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const revoked = await db.updateTable('sessions').set({ revoked_at: new Date() })
      .where('id_hash', '=', request.params.id)
      .where('user_id', '=', actor.user.id)
      .returning('id_hash').executeTakeFirst()
    if (!revoked) throw new Problem(404, 'SESSION_NOT_FOUND', 'The session was not found.')
    if (request.params.id === actor.sessionHash) clearSessionCookie(reply, config)
    reply.code(204).send(null)
  })

  app.get('/api/v1/tokens', { schema: routeSchemas.tokens }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const tokens = await db.selectFrom('tokens').selectAll()
      .where('user_id', '=', actor.user.id).orderBy('created_at', 'desc').execute()
    return { tokens: tokens.map(toToken) }
  })

  app.post('/api/v1/tokens', { schema: routeSchemas.createToken }, async (request, reply) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    const operationId = request.headers['idempotency-key']!
    const derived = deriveToken(actor.user.id, operationId, config)
    const input = {
      name: request.body.name,
      scopes: request.body.scopes,
      expiresAt: request.body.expiresAt ?? null
    }
    const result = await commitWithReceipt(db, {
      ownerId: actor.user.id,
      ...mutationSyncOptions(request),
      operationId,
      endpoint: '/tokens',
      payload: input,
      beforeReceipt: (trx) => verifyCredentialsForIssuance(trx, actor.user.username, request.body.password),
      write: async (trx) => {
        const token = await trx.insertInto('tokens').values({
          id: derived.id,
          user_id: actor.user.id,
          name: input.name,
          secret_hash: derived.secretHash,
          scopes: input.scopes,
          expires_at: input.expiresAt ? new Date(input.expiresAt) : null
        }).returningAll().executeTakeFirstOrThrow()
        return {
          result: { token: toToken(token) },
          resourceType: 'token', resourceId: token.id,
          kind: 'token.created', eventPayload: { token: toToken(token) }
        }
      }
    })
    reply.code(201).send({ ...result, secret: derived.credential })
  })

  app.delete('/api/v1/tokens/:id', { schema: routeSchemas.revokeToken }, async (request) => {
    const actor = await requireActor(db, request)
    requireSession(actor)
    return commitWithReceipt(db, {
      ownerId: actor.user.id,
      ...mutationSyncOptions(request),
      operationId: request.headers['idempotency-key']!,
      endpoint: '/tokens/revoke',
      payload: { tokenId: request.params.id },
      write: async (trx) => {
        const token = await trx.updateTable('tokens').set({ revoked_at: new Date() })
          .where('id', '=', request.params.id)
          .where('user_id', '=', actor.user.id)
          .returningAll().executeTakeFirst()
        if (!token) throw new Problem(404, 'TOKEN_NOT_FOUND', 'The token was not found.')
        return {
          result: { token: toToken(token) },
          resourceType: 'token', resourceId: token.id,
          kind: 'token.revoked', eventPayload: { token: toToken(token) }
        }
      }
    })
  })
}
