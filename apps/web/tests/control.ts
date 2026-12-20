import type { FastifyInstance } from 'fastify'
import type { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../../server/src/accounts'
import { claimProcessingJob, completeProcessingJob } from '@openkeep/processing'
import { processDueReminders } from '../../server/src/reminders'
import { processPushDeliveries } from '../../server/src/push'
import type { ServerConfig } from '../../server/src/config'
import sharp from 'sharp'
import { rotateSyncLineages } from '../../server/src/lineage'

type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>

export function registerTestControls(app: FastifyInstance, database: TestDatabase, config?: ServerConfig) {
  app.post('/test/age-receipts', async () => {
    await database.db.updateTable('operation_receipts').set({ created_at: new Date(Date.now() - 31 * 86_400_000) }).execute()
    return { ok: true }
  })
  app.post('/test/legacy-drawing-background', async (request) => {
    const { noteId } = request.body as { noteId: string }
    await database.db.updateTable('notes').set({ attachment_ids: [] }).where('id', '=', noteId).execute()
    return { ok: true }
  })
  let dropNextNoteResponse = false
  let holdNextNoteResponse = false
  let heldNoteResponse = false
  let releaseNoteResponse: (() => void) | undefined
  app.addHook('onSend', async (request, reply, payload) => {
    if (holdNextNoteResponse && request.method === 'POST' && request.url === '/api/v1/notes') {
      holdNextNoteResponse = false; heldNoteResponse = true
      await new Promise<void>((resolve) => { releaseNoteResponse = resolve })
      heldNoteResponse = false; releaseNoteResponse = undefined
    }
    if (dropNextNoteResponse && request.method === 'POST' && request.url === '/api/v1/notes') {
      dropNextNoteResponse = false
      reply.code(500)
      return JSON.stringify({ code: 'LOST_ACKNOWLEDGEMENT', message: 'Synthetic lost acknowledgement', retryable: true })
    }
    return payload
  })
  app.post('/test/drop-next-note-response', async () => {
    dropNextNoteResponse = true
    return { ok: true }
  })
  app.post('/test/hold-next-note-response', async () => { holdNextNoteResponse = true; return { ok: true } })
  app.get('/test/note-response-state', async () => ({ held: heldNoteResponse }))
  app.post('/test/release-note-response', async () => { releaseNoteResponse?.(); return { ok: true } })
  app.post('/test/reset', async (_request, reply) => {
    releaseNoteResponse?.(); holdNextNoteResponse = false; dropNextNoteResponse = false
    try {
      await database.db.transaction().execute(async (trx) => {
        await trx.selectFrom('owner_streams').select('owner_id').orderBy('owner_id').forUpdate().execute()
        await trx.deleteFrom('users').execute()
      })
    }
    catch (cause) {
      const error = cause as { code?: string; constraint?: string }
      return reply.code(500).send({ code: 'TEST_RESET_FAILED', databaseCode: error.code, constraint: error.constraint })
    }
    return { ok: true }
  })
  app.post('/test/cursor-expiry', async () => {
    const events = await database.db.selectFrom('events').select('cursor').orderBy('cursor').execute()
    if (events[0]) await database.db.deleteFrom('events').where('cursor', '=', events[0].cursor).execute()
    return { ok: true }
  })
  app.post('/test/rotate-epoch', async () => {
    await rotateSyncLineages(database.db)
    return { ok: true }
  })
  app.post('/test/restore-equal-revision-note', async (request) => {
    const { id } = request.body as { id: string }
    const note = await database.db.selectFrom('notes').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    await database.db.updateTable('notes').set({ plain_text: 'Restored different base',
      document: JSON.stringify({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Restored different base' }] }] } })
    }).where('owner_id', '=', note.owner_id).where('id', '=', id).execute()
    await rotateSyncLineages(database.db)
    return { ok: true }
  })
  app.get('/test/clip-page', async () => ({
    title: 'Synthetic clip page', body: 'Selected synthetic text'
  }))
  app.get('/test/clip-page.html', async (_request, reply) => reply.type('text/html').send('<!doctype html><title>Synthetic clip page</title><main id="selection">Selected synthetic text</main><img src="/test/clip-image.png" alt="Synthetic image">'))
  app.get('/test/clip-image.png', async (_request, reply) => {
    const image = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 40, g: 120, b: 80, alpha: 1 } } }).png().toBuffer()
    return reply.type('image/png').send(image)
  })
  app.post('/test/process-push', async () => ({ ok: true, processed: config ? await processPushDeliveries(database.db, config) : 0 }))
  app.post('/test/process-reminders', async () => {
    try { return { ok: true, processed: await processDueReminders(database.db) } }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : 'Unknown test error' } }
  })
  app.post('/test/complete-next-job', async () => {
    const job = await claimProcessingJob(database.db, 'browser-test-worker')
    if (!job) return { ok: false }
    await completeProcessingJob(database.db, job, job.lease_token!, 'Synthetic synced derivation')
    return { ok: true }
  })
  app.post('/test/create-account', async () => {
    await createAccount(database.db, {
      username: 'other', displayName: 'Other', password: 'synthetic-other-password'
    })
    return { ok: true }
  })
  app.post('/test/expire-session', async () => {
    await database.db.updateTable('sessions').set({ expires_at: new Date(Date.now() - 1000) }).execute()
    return { ok: true }
  })
}
