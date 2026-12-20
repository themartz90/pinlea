import sharp from 'sharp'
import { sql } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { claimProcessingJob, completeProcessingJob, failProcessingJob, updateProcessingProgress, recoverCancelledProcessingJobs } from '@openkeep/processing'
import { randomUUID } from 'node:crypto'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import { rotateSyncLineages } from '../src/lineage'
import type { ServerConfig } from '../src/config'

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-processing-password'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance
let cookie: string
let png: Buffer
let sequence = 0
const config: ServerConfig = {
  port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
  tokenSecret: 'synthetic-processing-token', trustProxy: false, loginRateLimit: 100,
  trashRetentionDays: 7, mediaRoot: 'data/test-processing-media', staticRoot: null
}

function key() { sequence += 1; return `processing-operation-${sequence}` }

beforeAll(async () => {
  png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 80, b: 40, alpha: 1 } } }).png().toBuffer()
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
afterAll(async () => { await database?.stop() })

async function imageAttachment() {
  const staged = await app.inject({
    method: 'POST', url: '/api/v1/uploads', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { filename: 'synthetic.png', mediaType: 'image/png', kind: 'image', size: png.length }
  })
  const attachmentId = staged.json().uploadId as string
  await app.inject({ method: 'PUT', url: `/api/v1/uploads/${attachmentId}/content`, headers: { origin, cookie, 'content-type': 'image/png' }, payload: png })
  await app.inject({ method: 'POST', url: `/api/v1/uploads/${attachmentId}/complete`, headers: { origin, cookie, 'idempotency-key': key() } })
  return attachmentId
}

async function imageNote() {
  const attachmentId = await imageAttachment()
  const note = await app.inject({
    method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': key() },
    payload: { type: 'text', title: 'Processing', content: { format: 'markdown', value: 'Authored text' }, attachmentIds: [attachmentId] }
  })
  return { attachmentId, noteId: note.json().id as string }
}

async function queue(attachmentId: string) {
  const response = await app.inject({
    method: 'POST', url: `/api/v1/attachments/${attachmentId}/jobs`, headers: { origin, cookie, 'idempotency-key': key() },
    payload: { kind: 'ocr', language: 'eng' }
  })
  expect(response.statusCode, response.body).toBe(201)
  return response.json()
}

describe('processing jobs', () => {
  it('includes already processed attachment text in note creation, replay and search', async () => {
    const attachmentId = await imageAttachment()
    await queue(attachmentId)
    const running = await claimProcessingJob(database.db, 'before note creation')
    expect(await completeProcessingJob(database.db, running!, running!.lease_token, 'Synthetic engraved words')).toBe(true)
    const operationId = key()
    const request = {
      method: 'POST' as const, url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': operationId },
      payload: { type: 'text', title: 'Processed first', content: { format: 'markdown', value: 'Authored text' }, attachmentIds: [attachmentId] }
    }
    const response = await app.inject(request)
    expect(response.statusCode, response.body).toBe(201)
    const note = response.json()
    expect(note.extractedText).toBe('Synthetic engraved words')
    expect(note.plainText).toBe('Authored text')
    expect(note.revision).toBe(1)
    const storedNote = { ...note }
    delete storedNote.cursor
    delete storedNote.epoch
    expect((await app.inject({ url: `/api/v1/notes/${note.id}`, headers: { cookie } })).json()).toEqual(storedNote)
    expect((await app.inject(request)).json()).toEqual(note)
    const events = await database.db.selectFrom('events').select('payload')
      .where('resource_id', '=', note.id).where('kind', '=', 'note.created').execute()
    expect(events).toHaveLength(1)
    expect(events[0]!.payload).toEqual(storedNote)
    const search = await app.inject({ url: '/api/v1/search?q=engraved', headers: { cookie } })
    expect(search.json().notes.map((result: { id: string }) => result.id)).toEqual([note.id])

    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const header = login.headers['set-cookie']
    const otherCookie = (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
    expect((await app.inject({ ...request, headers: { origin, cookie: otherCookie, 'idempotency-key': key() } })).statusCode).toBe(404)
    expect((await app.inject({ url: '/api/v1/search?q=engraved', headers: { cookie: otherCookie } })).json().notes).toEqual([])
  })

  it('claims and recovers a free owner beyond a locked owner candidate page', async () => {
    const { attachmentId } = await imageNote(); await queue(attachmentId)
    const first = await database.db.selectFrom('processing_jobs').selectAll().executeTakeFirstOrThrow()
    for (let index = 0; index < 101; index++) {
      const media = await database.db.selectFrom('attachments').selectAll().where('id', '=', attachmentId).executeTakeFirstOrThrow()
      const id = randomUUID()
      await database.db.insertInto('attachments').values({ ...media, id, storage_id: randomUUID() }).execute()
      await database.db.insertInto('processing_jobs').values({ owner_id: first.owner_id, id: randomUUID(), attachment_id: id, kind: 'ocr', language: 'eng', available_at: new Date(0) }).execute()
    }
    const other = await createAccount(database.db, { username: 'free', displayName: 'Free', password })
    const media = await database.db.selectFrom('attachments').selectAll().where('id', '=', attachmentId).executeTakeFirstOrThrow()
    const freeId = randomUUID()
    await database.db.insertInto('attachments').values({ ...media, owner_id: other.id, id: freeId, storage_id: randomUUID() }).execute()
    const jobId = randomUUID()
    await database.db.insertInto('processing_jobs').values({ owner_id: other.id, id: jobId, attachment_id: freeId, kind: 'ocr', language: 'eng' }).execute()
    let unlock!: () => void; let locked!: () => void
    const gate = new Promise<void>((resolve) => { unlock = resolve })
    const ready = new Promise<void>((resolve) => { locked = resolve })
    const holding = database.db.transaction().execute(async (trx) => {
      await trx.selectFrom('owner_streams').select('owner_id').where('owner_id', '=', first.owner_id).forUpdate().execute()
      locked(); await gate
    })
    await ready
    try {
      expect((await claimProcessingJob(database.db, 'free worker'))?.id).toBe(jobId)
      await database.db.updateTable('processing_jobs').set({ status: 'running', cancel_requested: true, lease_until: new Date(0) }).execute()
      expect(await recoverCancelledProcessingJobs(database.db)).toBe(1)
    } finally { unlock(); await holding }
    expect(await recoverCancelledProcessingJobs(database.db)).toBe(100)
    expect(await recoverCancelledProcessingJobs(database.db)).toBe(2)
  })

  it('recovers a cancelled job once under concurrent reapers and lets a worker claim the next job', async () => {
    const cancelledFixture = await imageNote()
    const cancelledJob = await queue(cancelledFixture.attachmentId)
    const queuedFixture = await imageNote()
    const queuedJob = await queue(queuedFixture.attachmentId)
    await database.db.updateTable('processing_jobs').set({
      status: 'running', cancel_requested: true, lease_token: 'expired-worker-token', lease_until: new Date(0)
    }).where('id', '=', cancelledJob.id).execute()

    const recoveryResults = await Promise.all([
      recoverCancelledProcessingJobs(database.db),
      recoverCancelledProcessingJobs(database.db)
    ])
    expect(recoveryResults.reduce((total, recovered) => total + recovered, 0)).toBe(1)

    const recoveredJob = await database.db.selectFrom('processing_jobs').selectAll().where('id', '=', cancelledJob.id).executeTakeFirstOrThrow()
    expect(recoveredJob.status).toBe('cancelled')
    const terminalEvents = await database.db.selectFrom('events').select('cursor').where('resource_type', '=', 'processing_job')
      .where('resource_id', '=', cancelledJob.id).where('kind', '=', 'processing.cancelled').execute()
    expect(terminalEvents).toHaveLength(1)

    const claimed = await claimProcessingJob(database.db, 'after concurrent recovery')
    expect(claimed?.id).toBe(queuedJob.id)
    expect(claimed?.status).toBe('running')
  })

  it('replays the committed terminal row after normal completion and cancellation races', async () => {
    const { attachmentId } = await imageNote(); const queued = await queue(attachmentId)
    const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: 'Notes only', password, scopes: ['notes:read'] } })
    for (const action of ['success', 'cancel-complete', 'cancel-fail', 'failure'] as const) {
      if (action !== 'success') await app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })
      if (action === 'failure') await database.db.updateTable('processing_jobs').set({ attempts: 2 }).where('id', '=', queued.id).execute()
      const running = await claimProcessingJob(database.db, 'terminal worker')
      expect(running).toBeTruthy()
      await updateProcessingProgress(database.db, running!, running!.lease_token, 41)
      if (action.startsWith('cancel')) await app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/cancel`, headers: { origin, cookie, 'idempotency-key': key() } })
      const cursor = Number((await database.db.selectFrom('owner_streams').select('next_cursor').executeTakeFirstOrThrow()).next_cursor) - 1
      if (action === 'success' || action === 'cancel-complete') await completeProcessingJob(database.db, running!, running!.lease_token, 'Current result')
      else await failProcessingJob(database.db, running!, running!.lease_token, 'Synthetic failure')
      const current = (await app.inject({ url: '/api/v1/jobs', headers: { cookie } })).json().jobs[0]
      const replay = (await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${cursor}`, headers: { cookie } })).json()
      expect(replay.events).toHaveLength(1)
      expect(replay.events[0].payload.job).toEqual(current)
      const restricted = (await app.inject({ url: `/api/v1/sync/changes?epoch=1&after=${cursor}`, headers: { authorization: `Bearer ${token.json().secret}` } })).json()
      expect(JSON.stringify(restricted)).not.toContain(queued.id)
      expect(JSON.stringify(restricted)).not.toContain('leaseToken')
      if (action === 'success') await database.db.updateTable('processing_jobs').set({ status: 'failed' }).where('id', '=', queued.id).execute()
    }
  })
  it('fences an active engine when the owner restore lineage changes', async () => {
    const { attachmentId } = await imageNote(); await queue(attachmentId)
    const running = await claimProcessingJob(database.db, 'before restore')
    await rotateSyncLineages(database.db, running!.owner_id)
    expect(await updateProcessingProgress(database.db, running!, running!.lease_token, 50)).toBe(false)
    expect(await completeProcessingJob(database.db, running!, running!.lease_token, 'Previous lineage result')).toBe(false)
    expect(await failProcessingJob(database.db, running!, running!.lease_token, 'Previous lineage failure')).toBe(false)
  })
  it('serializes cancellation and failure with a common owner-first lock order', async () => {
    const { attachmentId } = await imageNote()
    const queued = await queue(attachmentId)
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) expect((await app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })).statusCode).toBe(200)
      const running = await claimProcessingJob(database.db, 'race worker')
      const [cancelled] = await Promise.all([
        app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/cancel`, headers: { origin, cookie, 'idempotency-key': key() } }),
        failProcessingJob(database.db, running!, running!.lease_token, 'Synthetic concurrent failure')
      ])
      expect(cancelled.statusCode).toBe(200)
      expect((await app.inject({ url: '/api/v1/jobs', headers: { cookie } })).json().jobs[0].status).toBe('cancelled')
    }
  })
  it('terminalizes cancellation after worker loss and fences the previous attempt after retry', async () => {
    const { attachmentId } = await imageNote()
    const queued = await queue(attachmentId)
    const abandoned = await claimProcessingJob(database.db, 'abandoned')
    await app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/cancel`, headers: { origin, cookie, 'idempotency-key': key() } })
    await database.db.updateTable('processing_jobs').set({ lease_until: new Date(Date.now() - 1000) }).where('id', '=', queued.id).execute()
    expect(await recoverCancelledProcessingJobs(database.db)).toBe(1)
    expect(await claimProcessingJob(database.db, 'replacement')).toBeNull()
    expect((await app.inject({ url: '/api/v1/jobs', headers: { cookie } })).json().jobs[0].status).toBe('cancelled')
    const retry = await app.inject({ method: 'POST', url: `/api/v1/jobs/${queued.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(retry.statusCode).toBe(200)
    const current = await claimProcessingJob(database.db, 'replacement')
    expect(await completeProcessingJob(database.db, abandoned!, abandoned!.lease_token, 'Late old result')).toBe(false)
    expect(await failProcessingJob(database.db, abandoned!, abandoned!.lease_token, 'Late old failure')).toBe(false)
    expect(await completeProcessingJob(database.db, current!, current!.lease_token, 'Current result')).toBe(true)
  })

  it('does not revive an expired engine lease with progress, completion or failure', async () => {
    const { attachmentId } = await imageNote()
    const queued = await queue(attachmentId)
    const expired = await claimProcessingJob(database.db, 'expired')
    await database.db.updateTable('processing_jobs').set({ lease_until: new Date(Date.now() - 1000) }).where('id', '=', queued.id).execute()
    expect(await updateProcessingProgress(database.db, expired!, expired!.lease_token, 40)).toBe(false)
    expect(await completeProcessingJob(database.db, expired!, expired!.lease_token, 'Expired output')).toBe(false)
    expect(await failProcessingJob(database.db, expired!, expired!.lease_token, 'Expired failure')).toBe(false)
    const current = await claimProcessingJob(database.db, 'new owner')
    expect(current?.lease_token).not.toBe(expired?.lease_token)
  })
  it('projects current extraction visibility on every notes-reader bootstrap page', async () => {
    const fixtures = [await imageNote(), await imageNote()]
    for (const fixture of fixtures) {
      await queue(fixture.attachmentId)
      const claimed = await claimProcessingJob(database.db, 'snapshot-policy-worker')
      expect(await completeProcessingJob(database.db, claimed!, claimed!.lease_token, 'Synthetic current extraction')).toBe(true)
    }
    const token = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: { origin, cookie, 'idempotency-key': key() }, payload: { name: 'Notes projection', password, scopes: ['notes:read'] } })
    const headers = { authorization: `Bearer ${token.json().secret}` }
    const first = (await app.inject({ url: '/api/v1/sync/bootstrap?limit=1', headers })).json()
    expect(first.notes[0].extractedText).toBe('Synthetic current extraction')
    for (const fixture of fixtures) {
      const response = await app.inject({ method: 'PATCH', url: `/api/v1/notes/${fixture.noteId}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' }, payload: { attachmentIds: [] } })
      expect(response.statusCode).toBe(200)
    }
    const next = await app.inject({ url: `/api/v1/sync/bootstrap?page=${encodeURIComponent(first.nextPage)}`, headers })
    expect(next.statusCode).toBe(200)
    expect(next.json().notes[0].extractedText).toBe('')
  })
  it('isolates jobs, prevents duplicate claims, and indexes derived text without changing authored content', async () => {
    const { attachmentId, noteId } = await imageNote()
    const job = await queue(attachmentId)
    const duplicate = await queue(attachmentId)
    expect(duplicate.id).toBe(job.id)
    const claimed = await claimProcessingJob(database.db, 'worker-a')
    expect(claimed).toMatchObject({ id: job.id, status: 'running', attempts: 1 })
    expect(await claimProcessingJob(database.db, 'worker-b')).toBeNull()
    expect(await updateProcessingProgress(database.db, claimed!, claimed!.lease_token, 42)).toBe(true)
    const listed = await app.inject({ url: `/api/v1/jobs?attachmentId=${attachmentId}`, headers: { cookie } })
    expect(listed.json().jobs[0].progress).toBe(42)
    expect(await completeProcessingJob(database.db, claimed!, claimed!.lease_token, 'Synthetic engraved words')).toBe(true)
    expect(await completeProcessingJob(database.db, claimed!, claimed!.lease_token, 'Duplicate result')).toBe(false)
    const search = await app.inject({ url: '/api/v1/search?q=engraved', headers: { cookie } })
    expect(search.json().notes).toHaveLength(1)
    const note = await app.inject({ url: `/api/v1/notes/${noteId}`, headers: { cookie } })
    expect(note.json().plainText).toBe('Authored text')
    expect(note.json().extractedText).toBe('Synthetic engraved words')
    const detached = await app.inject({
      method: 'PATCH', url: `/api/v1/notes/${noteId}`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' },
      payload: { attachmentIds: [] }
    })
    expect(detached.json().extractedText).toBe('')
    expect((await app.inject({ url: '/api/v1/search?q=engraved', headers: { cookie } })).json().notes).toEqual([])

    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const otherLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'other', password } })
    const otherHeader = otherLogin.headers['set-cookie']
    const otherCookie = (Array.isArray(otherHeader) ? otherHeader[0] : otherHeader)!.split(';')[0]!
    expect((await app.inject({ url: '/api/v1/jobs', headers: { cookie: otherCookie } })).json().jobs).toEqual([])
    expect((await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/cancel`, headers: { origin, cookie: otherCookie, 'idempotency-key': key() } })).statusCode).toBe(404)
    expect((await app.inject({ url: '/api/v1/search?q=engraved', headers: { cookie: otherCookie } })).json().notes).toEqual([])
  })

  it('bounds abandoned worker leases and allows an explicit retry', async () => {
    const { attachmentId } = await imageNote()
    const job = await queue(attachmentId)
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await claimProcessingJob(database.db, 'worker')).toMatchObject({ id: job.id, attempts: attempt })
      await database.db.updateTable('processing_jobs').set({ lease_until: new Date(0) }).where('id', '=', job.id).execute()
    }
    expect(await claimProcessingJob(database.db, 'replacement')).toBeNull()
    const failed = await database.db.selectFrom('processing_jobs').selectAll().where('id', '=', job.id).executeTakeFirstOrThrow()
    expect(failed).toMatchObject({ status: 'failed', attempts: 3, lease_token: null })
    expect(await database.db.selectFrom('events').select('kind').where('kind', '=', 'processing.failed').where('resource_id', '=', job.id).execute()).toHaveLength(1)
    expect((await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })).json().attempts).toBe(0)
    expect(await claimProcessingJob(database.db, 'replacement')).toMatchObject({ id: job.id, attempts: 1 })
  })

  it('supports cancellation, bounded failure retry, and note deletion mid-job', async () => {
    const { attachmentId, noteId } = await imageNote()
    const job = await queue(attachmentId)
    const cancelled = await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/cancel`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(cancelled.json().status).toBe('cancelled')
    expect(await claimProcessingJob(database.db, 'worker-a')).toBeNull()
    expect((await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })).json().status).toBe('queued')

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const claimed = await claimProcessingJob(database.db, 'worker-a')
      expect(claimed?.attempts).toBe(attempt)
      expect(await failProcessingJob(database.db, claimed!, claimed!.lease_token, 'Synthetic engine failure')).toBe(true)
      await database.db.updateTable('processing_jobs').set({ available_at: new Date(Date.now() - 1000) }).where('id', '=', job.id).execute()
    }
    expect((await app.inject({ url: '/api/v1/jobs', headers: { cookie } })).json().jobs[0].status).toBe('failed')
    await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })
    const running = await claimProcessingJob(database.db, 'worker-a')
    await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/cancel`, headers: { origin, cookie, 'idempotency-key': key() } })
    expect(await failProcessingJob(database.db, running!, running!.lease_token, 'Failure after cancellation')).toBe(true)
    expect((await app.inject({ url: '/api/v1/jobs', headers: { cookie } })).json().jobs[0].status).toBe('cancelled')

    await app.inject({ method: 'POST', url: `/api/v1/jobs/${job.id}/retry`, headers: { origin, cookie, 'idempotency-key': key() } })
    const deleted = await claimProcessingJob(database.db, 'worker-a')
    await app.inject({ method: 'POST', url: `/api/v1/notes/${noteId}/purge`, headers: { origin, cookie, 'idempotency-key': key(), 'if-match': '"1"' } })
    expect(await completeProcessingJob(database.db, deleted!, deleted!.lease_token, 'Deleted note result')).toBe(false)
    expect((await app.inject({ url: '/api/v1/search?q=Deleted', headers: { cookie } })).json().notes).toEqual([])
  })
})
