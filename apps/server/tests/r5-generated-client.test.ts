import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { createTestDatabase } from '@openkeep/db/testing'
import { strToU8, unzipSync, zipSync } from 'fflate'
import sharp from 'sharp'
import type { FastifyInstance } from 'fastify'
import type { paths } from '../../../packages/contracts/src/generated/api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

type CreateNoteRequest = paths['/api/v1/notes']['post']['requestBody']['content']['application/json']
type CreateNoteResponse = paths['/api/v1/notes']['post']['responses'][201]['content']['application/json']
type NoteEditRequest = paths['/api/v1/notes/{id}']['patch']['requestBody']['content']['application/json']
type NotesPage = paths['/api/v1/notes']['get']['responses'][200]['content']['application/json']
type ReorderRequest = paths['/api/v1/notes/{id}/reorder']['post']['requestBody']['content']['application/json']
type ReminderRequest = paths['/api/v1/reminders']['post']['requestBody']['content']['application/json']
type ReminderResponse = paths['/api/v1/reminders']['post']['responses'][201]['content']['application/json']
type ReminderEditRequest = paths['/api/v1/reminders/{id}']['patch']['requestBody']['content']['application/json']
type ReminderEditResponse = paths['/api/v1/reminders/{id}']['patch']['responses'][200]['content']['application/json']
type BatchRequest = paths['/api/v1/notes/batch']['post']['requestBody']['content']['application/json']
type BatchResponse = paths['/api/v1/notes/batch']['post']['responses'][200]['content']['application/json']
type PurgeResponse = paths['/api/v1/notes/{id}/purge']['post']['responses'][200]['content']['application/json']
type Bootstrap = paths['/api/v1/sync/bootstrap']['get']['responses'][200]['content']['application/json']
type MutationContext = paths['/api/v1/sync/context']['get']['responses'][200]['content']['application/json']
type ChangePage = paths['/api/v1/sync/changes']['get']['responses'][200]['content']['application/json']
type ImportPreview = paths['/api/v1/imports/preview']['post']['responses'][200]['content']['application/json']
type ImportStart = paths['/api/v1/imports']['post']['responses'][201]['content']['application/json']
type ImportDetails = paths['/api/v1/imports/{id}']['get']['responses'][200]['content']['application/json']
type Capabilities = paths['/api/v1/capabilities']['get']['responses'][200]['content']['application/json']
type UploadRequest = paths['/api/v1/uploads']['post']['requestBody']['content']['application/json']
type UploadStarted = paths['/api/v1/uploads']['post']['responses'][201]['content']['application/json']
type UploadCompleted = paths['/api/v1/uploads/{id}/complete']['post']['responses'][200]['content']['application/json']
type AttachmentMetadata = paths['/api/v1/attachments/{id}/metadata']['get']['responses'][200]['content']['application/json']
type AttachmentDownload = paths['/api/v1/attachments/{id}']['get']['responses'][206]['content']['image/png']
type ThumbnailDownload = paths['/api/v1/attachments/{id}/thumbnail']['get']['responses'][200]['content']['image/webp']
type ExportDownload = paths['/api/v1/export']['get']['responses'][200]['content']['application/zip']
type ProblemBody = { code: string; message: string; requestId: string; retryable: boolean }

type Route = keyof paths & string
type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete'
type VerbFor<P extends Route> = P extends Route
  ? { [M in Verb]: M extends keyof paths[P] ? NonNullable<paths[P][M]> extends never ? never : M : never }[Verb]
  : never
type Operation<P extends Route, M extends VerbFor<P>> = P extends Route ? M extends keyof paths[P] ? NonNullable<paths[P][M]> : never : never
type OperationParameters<Op> = Op extends { parameters: infer P } ? P : never
type ParameterValues<P> = P extends object ? { [K in keyof P as NonNullable<P[K]> extends never ? never : K]: NonNullable<P[K]> } : never
type RequiredKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T]
type OperationBody<Op> = Op extends { requestBody: { content: infer C } } ? C : never
type BodyChoice<C> = { [M in keyof C]: { mediaType: M; data: C[M] } }[keyof C]
type OperationArguments<Op> =
  ([ParameterValues<OperationParameters<Op>>] extends [never] ? { params?: never }
    : [RequiredKeys<ParameterValues<OperationParameters<Op>>>] extends [never]
      ? { params?: ParameterValues<OperationParameters<Op>> } : { params: ParameterValues<OperationParameters<Op>> })
  & ([OperationBody<Op>] extends [never] ? { body?: never }
    : Op extends { requestBody?: unknown }
      ? 'requestBody' extends OptionalKeys<Op> ? { body?: BodyChoice<OperationBody<Op>> } : { body: BodyChoice<OperationBody<Op>> }
    : { body?: never })

type OptionalKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T]

type ClientAuth = { bearer?: string; cookie?: string; accountId?: string }

function client(auth: ClientAuth = {}) {
  return {
    request<P extends Route, M extends VerbFor<P>>(route: P, method: M, args: OperationArguments<Operation<NoInfer<P>, NoInfer<M>>>) {
      return operationRequest(route, method, args, auth)
    }
  }
}

const origin = 'http://127.0.0.1:5173'
const password = 'synthetic-r5-client-password'
const setupOwner = { username: 'r5-client-owner', displayName: 'R5 Client Owner', password }
let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined
let app: FastifyInstance | undefined
let mediaRoot: string | undefined
let baseUrl: string

async function json<T>(response: Response): Promise<T> {
  return await response.json() as T
}

function cookieFrom(response: Response) {
  const value = response.headers.get('set-cookie')
  if (!value) throw new Error('Authentication route did not set a session cookie.')
  return value.split(';')[0]!
}

function headers(token: string, accountId: string, extra: Record<string, string> = {}) {
  return { authorization: `Bearer ${token}`, 'openkeep-account-id': accountId, ...extra }
}

async function operationRequest<P extends Route, M extends VerbFor<P>>(
  route: P, method: M, args: OperationArguments<Operation<NoInfer<P>, NoInfer<M>>>, auth: ClientAuth = {}
) {
  const typedArgs = args as OperationArguments<Operation<P, M>> & {
    params?: { path?: Record<string, string | number>; query?: Record<string, string | number | boolean | undefined>; header?: Record<string, string | number | undefined> }
    body?: { mediaType: string; data: unknown }
  }
  let path = route as string
  for (const [key, value] of Object.entries(typedArgs.params?.path ?? {})) path = path.replace(`{${key}}`, encodeURIComponent(String(value)))
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(typedArgs.params?.query ?? {})) if (value !== undefined) query.set(key, String(value))
  const suffix = query.size ? `?${query}` : ''
  const requestHeaders: Record<string, string> = { ...headers(auth.bearer ?? '', auth.accountId ?? '') }
  if (!auth.bearer) delete requestHeaders.authorization
  if (!auth.accountId) delete requestHeaders['openkeep-account-id']
  if (auth.cookie) requestHeaders.cookie = auth.cookie
  for (const [key, value] of Object.entries(typedArgs.params?.header ?? {})) if (value !== undefined) requestHeaders[key] = String(value)
  let requestBody: RequestInit['body']
  if (typedArgs.body) {
    requestHeaders['content-type'] = typedArgs.body.mediaType
    requestBody = typedArgs.body.mediaType === 'application/json'
      ? JSON.stringify(typedArgs.body.data)
      : typedArgs.body.data as RequestInit['body']
  }
  const response = await fetch(`${baseUrl}${path}${suffix}`, {
    method: method.toUpperCase(), headers: requestHeaders,
    ...(requestBody === undefined ? {} : { body: requestBody })
  })
  return response
}

function api<T>() {
  return async <P extends Route, M extends VerbFor<P>>(
    authenticated: ReturnType<typeof client>, path: P, method: M, args: OperationArguments<Operation<NoInfer<P>, NoInfer<M>>>
  ) => {
    const response = await authenticated.request(path, method, args)
    return { response, body: response.status === 204 ? undefined as T : await json<T>(response) }
  }
}

function noteBody(title: string): CreateNoteRequest {
  return { type: 'text', title, content: { format: 'markdown', value: `Synthetic body for ${title}` } }
}

async function createApiToken(cookie: string, accountId: string, operationId: string, scopes: Array<'notes:read' | 'notes:write' | 'media:read' | 'media:write' | 'reminders:read' | 'reminders:write' | 'export' | 'import'>) {
  const response = await client({ cookie, accountId }).request('/api/v1/tokens', 'post', {
    params: { header: { Origin: origin, 'idempotency-key': operationId } },
    body: { mediaType: 'application/json', data: { name: 'R5 external smoke', password, scopes, expiresAt: null } }
  })
  expect(response.status, await response.clone().text()).toBe(201)
  return await json<{ secret: string }>(response)
}

beforeAll(async () => {
  database = await createTestDatabase()
  mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r5-client-'))
  const config: ServerConfig = {
    port: 0, host: '127.0.0.1', baseUrl: origin, databaseUrl: database.connectionString,
    cookieSecure: false, tokenSecret: 'synthetic-r5-generated-client-token-secret', trustProxy: false,
    loginRateLimit: 100, trashRetentionDays: 7, mediaRoot, staticRoot: null
  }
  app = await buildApp({ db: database.db, config })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('The smoke server did not bind a TCP port.')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await app?.close()
  await database?.stop()
  if (mediaRoot) await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('generated API external-client smoke', () => {
  it('runs documented account operations over real HTTP with generated types', async () => {
    const setup = await client().request('/api/v1/auth/setup', 'post', {
      params: { header: { Origin: origin } },
      body: { mediaType: 'application/json', data: setupOwner }
    })
    expect(setup.status, await setup.clone().text()).toBe(201)
    const owner = await json<{ user: { id: string } }>(setup)
    const ownerCookie = cookieFrom(setup)
    const ownerToken = await createApiToken(ownerCookie, owner.user.id, 'r5-owner-full-token', [
      'notes:read', 'notes:write', 'reminders:read', 'reminders:write', 'media:read', 'media:write', 'export', 'import'
    ])
    const writer = await createApiToken(ownerCookie, owner.user.id, 'r5-write-only-context', ['notes:write', 'media:write'])
    const ownerApi = client({ bearer: ownerToken.secret, accountId: owner.user.id })
    const writerApi = client({ bearer: writer.secret, accountId: owner.user.id })
    const typeContractExamples = () => {
      // @ts-expect-error ZIP preview requires a generated binary body and its media type.
      ownerApi.request('/api/v1/imports/preview', 'post', { params: { query: { kind: 'openkeep' } } })
      ownerApi.request('/api/v1/notes/{id}', 'patch', {
        // @ts-expect-error Note edits require the generated If-Match header.
        params: { path: { id: 'synthetic-note-id' }, header: { 'idempotency-key': 'synthetic-operation-id' } },
        body: { mediaType: 'application/json', data: {} as NoteEditRequest }
      })
      ownerApi.request('/api/v1/notes/{id}/reorder', 'post', {
        // @ts-expect-error Reorder also requires a generated If-Match header.
        params: { path: { id: 'synthetic-note-id' }, header: { 'idempotency-key': 'synthetic-operation-id' } },
        body: { mediaType: 'application/json', data: { targetId: 'another-note', direction: 'before' } }
      })
    }
    void typeContractExamples
    const context = await api<MutationContext>()(writerApi, '/api/v1/sync/context', 'get', {})
    const sessionOnly = await api<ProblemBody>()(writerApi, '/api/v1/tokens', 'get', {})
    expect(sessionOnly.response.status).toBe(403)
    expect(sessionOnly.body.code).toBe('SESSION_REQUIRED')
    expect(context.response.status).toBe(200)
    expect(context.body.accountId).toBe(owner.user.id)
    expect(Object.keys(context.body).sort()).toEqual(['accountId', 'epoch', 'lineageStartedAt', 'serverTime'])
    expect((await client().request('/api/v1/sync/context', 'get', {})).status).toBe(401)
    expect((await api<ProblemBody>()(writerApi, '/api/v1/sync/bootstrap', 'get', {})).response.status).toBe(403)
    const initialSync = await api<Bootstrap>()(ownerApi, '/api/v1/sync/bootstrap', 'get', { params: { query: { limit: 500 } } })
    expect(initialSync.response.status).toBe(200)
    const epoch = String(initialSync.body.epoch)

    const secondAccount = await createAccount(database!.db, {
      username: 'r5-client-second', displayName: 'R5 Client Second', password
    })
    const secondLogin = await client().request('/api/v1/auth/login', 'post', {
      params: { header: { Origin: origin } },
      body: { mediaType: 'application/json', data: { username: 'r5-client-second', password } }
    })
    expect(secondLogin.status, await secondLogin.clone().text()).toBe(200)
    const secondToken = await createApiToken(cookieFrom(secondLogin), secondAccount.id, 'r5-second-read-token', ['notes:read'])
    const secondApi = client({ bearer: secondToken.secret, accountId: secondAccount.id })

    const capturedInput = noteBody('Lost response capture')
    const captureKey = randomUUID()
    const lostResponse = await ownerApi.request('/api/v1/notes', 'post', {
      params: { header: { 'idempotency-key': captureKey, 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: capturedInput }
    })
    expect(lostResponse.status).toBe(201)
    await lostResponse.body?.cancel()

    const captureRetry = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes', 'post', {
      params: { header: { 'idempotency-key': captureKey, 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: capturedInput }
    })
    expect(captureRetry.response.status, JSON.stringify(captureRetry.body)).toBe(201)
    expect(captureRetry.body).toMatchObject({ title: capturedInput.title, plainText: expect.stringContaining('Synthetic body') })

    const targetCreate = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes', 'post', {
      params: { header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: noteBody('Reorder target') }
    })
    expect(targetCreate.response.status).toBe(201)
    const reorderBody: ReorderRequest = { targetId: captureRetry.body.id, direction: 'before' }
    const reordered = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes/{id}/reorder', 'post', {
      params: { path: { id: targetCreate.body.id }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch, 'if-match': String(targetCreate.body.revision) } },
      body: { mediaType: 'application/json', data: reorderBody }
    })
    expect(reordered.response.status, JSON.stringify(reordered.body)).toBe(200)
    expect(reordered.body.id).toBe(targetCreate.body.id)

    const thirdCreate = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes', 'post', {
      params: { header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: noteBody('Pagination note') }
    })
    expect(thirdCreate.response.status).toBe(201)
    const firstPage = await api<NotesPage>()(ownerApi, '/api/v1/notes', 'get', { params: { query: { limit: 1 } } })
    expect(firstPage.response.status).toBe(200)
    expect(firstPage.body.notes).toHaveLength(1)
    expect(firstPage.body.nextCursor).toEqual(expect.any(String))
    const nextPage = await api<NotesPage>()(ownerApi, '/api/v1/notes', 'get', { params: { query: { limit: 1, cursor: firstPage.body.nextCursor! } } })
    expect(nextPage.body.notes).toHaveLength(1)
    expect(nextPage.body.notes[0]!.id).not.toBe(firstPage.body.notes[0]!.id)

    const batchRequest: BatchRequest = { actions: [
      { id: thirdCreate.body.id, action: 'archive', expectedRevision: thirdCreate.body.revision, operationId: randomUUID() },
      { id: randomUUID(), action: 'archive', expectedRevision: 1, operationId: randomUUID() }
    ] }
    const batch = await api<BatchResponse>()(ownerApi, '/api/v1/notes/batch', 'post', {
      params: { header: { 'sync-epoch': epoch } }, body: { mediaType: 'application/json', data: batchRequest }
    })
    expect(batch.response.status).toBe(200)
    expect(batch.body.results.map((item) => item.ok)).toEqual([true, false])
    expect(batch.body.results[1]?.code).toBe('NOTE_NOT_FOUND')

    const reminderRequest: ReminderRequest = {
      noteId: captureRetry.body.id, localDateTime: '2032-02-03T09:30', timeZone: 'Europe/Prague'
    }
    const createdReminder = await api<ReminderResponse>()(ownerApi, '/api/v1/reminders', 'post', {
      params: { header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: reminderRequest }
    })
    expect(createdReminder.response.status, JSON.stringify(createdReminder.body)).toBe(201)
    const reminderEdit: ReminderEditRequest = { localDateTime: '2032-02-04T10:45', timeZone: 'Europe/Prague' }
    const editedReminder = await api<ReminderEditResponse>()(ownerApi, '/api/v1/reminders/{id}', 'patch', {
      params: { path: { id: createdReminder.body.id }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch, 'if-match': String(createdReminder.body.revision) } },
      body: { mediaType: 'application/json', data: reminderEdit }
    })
    expect(editedReminder.response.status).toBe(200)
    expect(editedReminder.body.revision).toBe(createdReminder.body.revision + 1)
    const staleReminder = await api<ProblemBody>()(ownerApi, '/api/v1/reminders/{id}', 'patch', {
      params: { path: { id: createdReminder.body.id }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch, 'if-match': String(createdReminder.body.revision) } },
      body: { mediaType: 'application/json', data: reminderEdit }
    })
    expect(staleReminder.response.status).toBe(412)
    expect(staleReminder.body.code).toBe('STALE_REVISION')

    const importNoteId = randomUUID()
    const archive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({
      format: 'openkeep-export', version: 2,
      notes: [{ id: importNoteId, type: 'text', title: 'HTTP import', document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Imported over HTTP' }] }] } } }]
    })) }))
    const expectedDigest = createHash('sha256').update(archive).digest('hex')
    const preview = await api<ImportPreview>()(ownerApi, '/api/v1/imports/preview', 'post', {
      params: { query: { kind: 'openkeep' } },
      body: { mediaType: 'application/zip', data: new Blob([Uint8Array.from(archive)], { type: 'application/zip' }) }
    })
    expect(preview.response.status, JSON.stringify(preview.body)).toBe(200)
    expect(preview.body).toMatchObject({ canApply: true, digest: expectedDigest, epoch: 1 })
    const importKey = randomUUID()
    const importHeaders = { 'sync-epoch': String(preview.body.epoch), 'idempotency-key': importKey }
    const imported = await api<ImportStart>()(ownerApi, '/api/v1/imports', 'post', {
      params: { query: { kind: 'openkeep', acceptWarnings: true }, header: importHeaders },
      body: { mediaType: 'application/zip', data: new Blob([Uint8Array.from(archive)], { type: 'application/zip' }) }
    })
    expect(imported.response.status, JSON.stringify(imported.body)).toBe(201)
    const importRetry = await api<ImportStart>()(ownerApi, '/api/v1/imports', 'post', {
      params: { query: { kind: 'openkeep', acceptWarnings: true }, header: importHeaders },
      body: { mediaType: 'application/zip', data: new Blob([Uint8Array.from(archive)], { type: 'application/zip' }) }
    })
    expect(importRetry.response.status).toBe(201)
    expect(importRetry.body.id).toBe(imported.body.id)
    await vi.waitFor(async () => {
      const status = await api<ImportDetails>()(ownerApi, '/api/v1/imports/{id}', 'get', { params: { path: { id: imported.body.id } } })
      expect(status.response.status).toBe(200)
      expect(status.body.status).toBe('succeeded')
    }, { timeout: 15_000, interval: 50 })
    const changedArchive = Buffer.from(zipSync({ 'manifest.json': strToU8(JSON.stringify({
      format: 'openkeep-export', version: 2,
      notes: [{ id: randomUUID(), type: 'text', title: 'Changed HTTP import', document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } } }]
    })) }))
    const importConflict = await api<ProblemBody>()(ownerApi, '/api/v1/imports', 'post', {
      params: { query: { kind: 'openkeep', acceptWarnings: true }, header: importHeaders },
      body: { mediaType: 'application/zip', data: new Blob([Uint8Array.from(changedArchive)], { type: 'application/zip' }) }
    })
    expect(importConflict.response.status).toBe(409)
    expect(importConflict.body.code).toBe('OPERATION_CONFLICT')

    const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#cc3300' } }).png().toBuffer()
    const uploadRequest: UploadRequest = { filename: 'tiny.png', mediaType: 'image/png', kind: 'image', size: png.length }
    const stagedUpload = await api<UploadStarted>()(ownerApi, '/api/v1/uploads', 'post', {
      params: { header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: uploadRequest }
    })
    expect(stagedUpload.response.status).toBe(201)
    const contentUpload = await ownerApi.request('/api/v1/uploads/{id}/content', 'put', {
      params: { path: { id: stagedUpload.body.uploadId }, header: { 'sync-epoch': epoch, 'operation-origin-epoch': epoch, 'operation-queued-at': context.body.serverTime } },
      body: { mediaType: 'image/png', data: new Blob([Uint8Array.from(png)], { type: 'image/png' }) }
    })
    expect(contentUpload.status).toBe(200)
    const staleContent = await ownerApi.request('/api/v1/uploads/{id}/content', 'put', {
      params: { path: { id: stagedUpload.body.uploadId }, header: { 'sync-epoch': epoch, 'operation-origin-epoch': randomUUID(), 'operation-queued-at': context.body.serverTime } },
      body: { mediaType: 'image/png', data: new Blob([new Uint8Array(png.length).fill(106)], { type: 'image/png' }) }
    })
    expect(staleContent.status).toBe(409)
    expect(staleContent.headers.get('content-type')).toContain('application/json')
    expect((await json<ProblemBody>(staleContent)).code).toBe('STALE_EPOCH')
    const completedUpload = await api<UploadCompleted>()(ownerApi, '/api/v1/uploads/{id}/complete', 'post', {
      params: { path: { id: stagedUpload.body.uploadId }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } }
    })
    const completedErrorCode = (completedUpload.body as unknown as { code?: unknown }).code
    const completedError = typeof completedErrorCode === 'string' ? completedErrorCode : 'unexpected-error-response'
    expect(completedUpload.response.status, completedError).toBe(200)
    expect(completedUpload.body.state).toBe('ready')

    const attachment = await api<AttachmentMetadata>()(ownerApi, '/api/v1/attachments/{id}/metadata', 'get', {
      params: { path: { id: completedUpload.body.id } }
    })
    expect(attachment.response.status).toBe(200)
    expect(attachment.body.mediaType).toBe('image/png')
    const download = await ownerApi.request('/api/v1/attachments/{id}', 'get', {
      params: { path: { id: attachment.body.id }, header: { Range: 'bytes=0-7' } }
    })
    expect(download.status).toBe(206)
    expect(download.headers.get('content-type')).toContain('image/png')
    expect(download.headers.get('content-range')).toBe(`bytes 0-7/${png.length}`)
    const rangeBytes: AttachmentDownload = await download.blob()
    expect(rangeBytes.size).toBe(8)
    expect(Buffer.from(await rangeBytes.arrayBuffer())).toEqual(png.subarray(0, 8))
    const fullDownload = await ownerApi.request('/api/v1/attachments/{id}', 'get', { params: { path: { id: attachment.body.id } } })
    expect(fullDownload.status).toBe(200)
    expect(Buffer.from(await fullDownload.arrayBuffer())).toEqual(png)
    const badRange = await ownerApi.request('/api/v1/attachments/{id}', 'get', {
      params: { path: { id: attachment.body.id }, header: { Range: `bytes=${png.length + 10}-` } }
    })
    expect(badRange.status).toBe(416)
    expect(badRange.headers.get('content-type')).toContain('application/json')
    expect((await json<ProblemBody>(badRange)).code).toBe('INVALID_RANGE')
    const thumbnail = await ownerApi.request('/api/v1/attachments/{id}/thumbnail', 'get', {
      params: { path: { id: attachment.body.id } }
    })
    expect(thumbnail.status).toBe(200)
    expect(thumbnail.headers.get('content-type')).toContain('image/webp')
    const thumbnailBytes: ThumbnailDownload = await thumbnail.blob()
    expect(thumbnailBytes.type).toContain('image/webp')
    const webp = Buffer.from(await thumbnailBytes.arrayBuffer())
    expect(webp.subarray(0, 4).toString()).toBe('RIFF')
    expect(webp.subarray(8, 12).toString()).toBe('WEBP')

    const exported = await ownerApi.request('/api/v1/export', 'get', { params: { query: { format: 'json' } } })
    expect(exported.status).toBe(200)
    expect(exported.headers.get('content-type')).toContain('application/zip')
    const exportBlob: ExportDownload = await exported.blob()
    expect(exportBlob.type).toContain('application/zip')
    expect(exportBlob.size).toBeGreaterThan(0)
    const exportedFiles = unzipSync(new Uint8Array(await exportBlob.arrayBuffer()))
    expect(JSON.parse(new TextDecoder().decode(exportedFiles['manifest.json'])).notes).toContainEqual(expect.objectContaining({ id: captureRetry.body.id }))

    const stream = await ownerApi.request('/api/v1/sync/events', 'get', { params: { query: { epoch, after: 0 } } })
    expect(stream.status).toBe(200)
    const streamMediaType: keyof paths['/api/v1/sync/events']['get']['responses'][200]['content'] = 'text/event-stream'
    expect(stream.headers.get('content-type')).toContain(streamMediaType)
    const reader = stream.body!.getReader()
    const eventText: paths['/api/v1/sync/events']['get']['responses'][200]['content']['text/event-stream'] = new TextDecoder().decode((await reader.read()).value)
    expect(eventText).toContain('retry: 2000')
    await reader.cancel()

    const purgeCandidate = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes', 'post', {
      params: { header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch } },
      body: { mediaType: 'application/json', data: noteBody('Purge and replay') }
    })
    expect(purgeCandidate.response.status).toBe(201)
    const trashed = await api<CreateNoteResponse>()(ownerApi, '/api/v1/notes/{id}/trash', 'post', {
      params: { path: { id: purgeCandidate.body.id }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch, 'if-match': String(purgeCandidate.body.revision) } }
    })
    expect(trashed.response.status).toBe(200)
    expect(trashed.body.trashed).toBe(true)
    const purged = await api<PurgeResponse>()(ownerApi, '/api/v1/notes/{id}/purge', 'post', {
      params: { path: { id: purgeCandidate.body.id }, header: { 'idempotency-key': randomUUID(), 'sync-epoch': epoch, 'if-match': String(trashed.body.revision) } }
    })
    expect(purged.response.status).toBe(200)
    expect(purged.body.deleted).toBe(true)
    const replay = await api<ChangePage>()(ownerApi, '/api/v1/sync/changes', 'get', {
      params: { query: { epoch, after: trashed.body.cursor, limit: 100 } }
    })
    expect(replay.response.status).toBe(200)
    expect(replay.body.events).toContainEqual(expect.objectContaining({ resourceId: purgeCandidate.body.id, kind: 'note.purged' }))

    const scopeDenied = await api<ProblemBody>()(secondApi, '/api/v1/reminders', 'get', { params: { query: { all: true } } })
    expect(scopeDenied.response.status).toBe(403)
    expect(scopeDenied.body.code).toBe('INSUFFICIENT_SCOPE')
    const foreignNote = await api<ProblemBody>()(secondApi, '/api/v1/notes/{id}', 'get', { params: { path: { id: captureRetry.body.id } } })
    expect(foreignNote.response.status).toBe(404)
    expect(foreignNote.body.code).toBe('NOTE_NOT_FOUND')
    const changedAccount = await api<ProblemBody>()(client({ bearer: ownerToken.secret, accountId: secondAccount.id }), '/api/v1/notes', 'get', {})
    expect(changedAccount.response.status).toBe(409)
    expect(changedAccount.body.code).toBe('ACCOUNT_CHANGED')

    const capabilities = await api<Capabilities>()(ownerApi, '/api/v1/capabilities', 'get', {})
    expect(capabilities.response.status).toBe(200)
    expect(capabilities.body.optionalWorkers).toEqual(['ocr', 'transcription'])
    expect(capabilities.body.push.enabled).toBe(false)

    const privateReference = await fetch(`${baseUrl}/api/docs/json`)
    expect(privateReference.status).toBe(401)
    const authorizedReference = await fetch(`${baseUrl}/api/docs/json`, { headers: { authorization: `Bearer ${ownerToken.secret}` } })
    expect(authorizedReference.status).toBe(200)
    expect(authorizedReference.headers.get('content-type')).toContain('json')
    const reference = await json<{
      openapi: string
      components: { securitySchemes: Record<string, { type: string; scheme?: string; in?: string; name?: string }> }
      security: Array<Record<string, string[]>>
      paths: Record<string, Record<string, { security?: Array<Record<string, string[]>> }>>
    }>(authorizedReference)
    expect(reference.openapi).toMatch(/^3\./)
    expect(reference.paths).toHaveProperty('/api/v1/notes')
    expect(reference.components.securitySchemes.sessionAuth).toMatchObject({ type: 'apiKey', in: 'cookie' })
    expect(reference.components.securitySchemes.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' })
    expect(reference.security).toEqual([{ sessionAuth: [] }, { bearerAuth: [] }])
    expect(reference.paths['/api/v1/auth/setup']?.post?.security).toEqual([])
    expect(reference.paths['/api/v1/tokens']?.post?.security).toEqual([{ sessionAuth: [] }])
    expect(reference.paths['/api/v1/notes']?.get?.security).toBeUndefined()
  }, 120_000)
})
