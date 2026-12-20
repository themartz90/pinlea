import type { Attachment, InboxNotification, Label, Note, NoteResponse, PersonalToken, Preferences, ProcessingJob, PushSubscription, Reminder, Session, User } from '@openkeep/contracts'

export type NoteHistoryEntry = { revision: number; title: string; createdAt: string }
import type { ChecklistItem, ContentDocument } from '@openkeep/content'
import { accountChangedError, assertAccountBinding, currentAccountBinding } from './identity'
import { beginUpdateMutation } from './updateSafety'

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message)
  }
}

type SyncOptionsProvider = () => Promise<SyncOptions>
let syncOptionsProvider: SyncOptionsProvider | null = null

export function setSyncOptionsProvider(provider: SyncOptionsProvider) {
  syncOptionsProvider = provider
}

export function clearSyncOptionsProvider(provider: SyncOptionsProvider) {
  if (syncOptionsProvider === provider) syncOptionsProvider = null
}

async function mutationSyncOptions(init: RequestInit = {}) {
  const method = (init.method ?? 'GET').toUpperCase()
  if (['GET', 'HEAD', 'OPTIONS'].includes(method) || !syncOptionsProvider) return {}
  return syncOptionsProvider()
}

export async function accountFetch(path: string, init: RequestInit = {}, expectedAccountId?: string) {
  const binding = currentAccountBinding()
  assertAccountBinding(binding)
  const explicitAccountId = expectedAccountId ?? new Headers(init.headers).get('openkeep-account-id') ?? undefined
  const accountId = explicitAccountId ?? binding?.accountId
  if (binding && explicitAccountId && binding.accountId !== explicitAccountId) throw accountChangedError()
  const options = await mutationSyncOptions(init)
  assertAccountBinding(binding)
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...syncHeaders(options),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
      ...(accountId ? { 'openkeep-account-id': accountId } : {})
    }
  })
  assertAccountBinding(binding)
  const publicEndpoint = ['/api/v1/capabilities', '/api/v1/auth/setup', '/api/v1/auth/login'].includes(path.split('?')[0]!)
  if (response.ok && !publicEndpoint && accountId && response.headers.get('openkeep-account-id') !== accountId) throw accountChangedError()
  return response
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const finish = ['GET', 'HEAD', 'OPTIONS'].includes((init.method ?? 'GET').toUpperCase()) ? () => {} : beginUpdateMutation()
  try {
  const binding = currentAccountBinding()
  const response = await accountFetch(path, init)
  if (response.status === 204) return undefined as T
  const body = await response.json()
  assertAccountBinding(binding)
  if (!response.ok) throw new ApiError(response.status, body.code ?? 'UNKNOWN', body.message ?? 'The request failed.')
  return body as T
  } finally { finish() }
}

export function getMe() {
  return api<{ user: User }>('/api/v1/me')
}

export function updatePreferences(user: User, preferences: Preferences) {
  return api<{ user: User; cursor: number; epoch: number | string }>('/api/v1/me/preferences', {
    method: 'PATCH',
    headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${user.preferencesRevision}"` },
    body: JSON.stringify(preferences)
  })
}

export function updateProfileRequest(displayName: string) {
  return api<{ user: User; cursor: number; epoch: number | string }>('/api/v1/me', {
    method: 'PATCH',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ displayName })
  })
}

export function changePasswordRequest(currentPassword: string, newPassword: string) {
  return api<{ user: User }>('/api/v1/auth/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword })
  })
}

export function listSessionsRequest() {
  return api<{ sessions: Session[] }>('/api/v1/sessions')
}

export function revokeSessionRequest(id: string) {
  return api<void>(`/api/v1/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export function listTokensRequest() {
  return api<{ tokens: PersonalToken[] }>('/api/v1/tokens')
}
export function createTokenRequest(input: { name: string; password: string; scopes: string[] }) {
  return api<{ token: PersonalToken; secret: string }>('/api/v1/tokens', { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(input) })
}
export function revokeTokenRequest(id: string) {
  return api(`/api/v1/tokens/${id}`, { method: 'DELETE', headers: { 'idempotency-key': crypto.randomUUID() } })
}

export function getSetupStatus() {
  return api<{ required: boolean }>('/api/v1/auth/setup')
}

export function setupOwner(input: { username: string; displayName: string; password: string }) {
  return api<{ user: User }>('/api/v1/auth/setup', { method: 'POST', body: JSON.stringify(input) })
}

export function login(input: { username: string; password: string }) {
  return api<{ user: User }>('/api/v1/auth/login', { method: 'POST', body: JSON.stringify(input) })
}

export function logout() {
  return api<void>('/api/v1/auth/logout', { method: 'POST' })
}

export type SyncOptions = { epoch?: number | string; originEpoch?: number | string | undefined; queuedAt?: string; accountId?: string }

export type CreateNoteInput = {
  id?: string
  type: 'text' | 'checklist'
  title: string
  content?: { format: 'markdown'; value: string } | { format: 'json'; value: ContentDocument }
  checklist?: ChecklistItem[]
  pinned?: boolean
  archived?: boolean
  labelIds?: string[]
  attachmentIds?: string[]
  drawing?: Note['drawing']
  audioAttachmentId?: string
  color?: string
  background?: string | null
}

export function listNotes(archived = false, cursor?: string) {
  const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
  return api<{ notes: Note[]; nextCursor: string | null }>(`/api/v1/notes?archived=${archived}&limit=100${suffix}`)
}

export function getNote(id: string) {
  return api<Note>(`/api/v1/notes/${id}`)
}

function syncHeaders(options: SyncOptions = {}) {
  return {
    ...(options.accountId ? { 'openkeep-account-id': options.accountId } : {}),
    ...(options.epoch !== undefined ? { 'sync-epoch': String(options.epoch) } : {}),
    ...(options.originEpoch !== undefined ? { 'operation-origin-epoch': String(options.originEpoch) } : {}),
    ...(options.queuedAt ? { 'operation-queued-at': options.queuedAt } : {})
  }
}

export function createNote(input: CreateNoteInput, operationId: string, options: SyncOptions = {}) {
  return api<NoteResponse>('/api/v1/notes', {
    method: 'POST',
    headers: { 'idempotency-key': operationId, ...syncHeaders(options) },
    body: JSON.stringify(input)
  })
}

export function updateNote(id: string, revision: number, input: Record<string, unknown>, operationId: string, options: SyncOptions = {}) {
  return api<NoteResponse>(`/api/v1/notes/${id}`, {
    method: 'PATCH',
    headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) },
    body: JSON.stringify(input)
  })
}

export function convertNote(id: string, source: string, revision: number, operationId: string, options: SyncOptions = {}, metadata?: Record<string, unknown>, itemIdMode?: 'operation') {
  return api<NoteResponse>(`/api/v1/notes/${id}/convert-to-checklist`, {
    method: 'POST',
    headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) },
    body: JSON.stringify({ source, ...(metadata ? { metadata } : {}), ...(itemIdMode ? { itemIdMode } : {}) })
  })
}

export function convertNoteToText(id: string, revision: number, operationId: string, options: SyncOptions = {}, metadata?: Record<string, unknown>) {
  return api<NoteResponse>(`/api/v1/notes/${id}/convert-to-text`, {
    method: 'POST',
    headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) },
    body: JSON.stringify({ ...(metadata ? { metadata } : {}) })
  })
}

export function trashNote(id: string, revision: number, operationId: string, options: SyncOptions = {}) {
  return api<NoteResponse>(`/api/v1/notes/${id}/trash`, {
    method: 'POST',
    headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) }
  })
}

export function createLabelRequest(name: string, operationId: string, options: SyncOptions = {}) {
  return api<Label & { cursor: number; epoch: number | string }>('/api/v1/labels', {
    method: 'POST', headers: { 'idempotency-key': operationId, ...syncHeaders(options) }, body: JSON.stringify({ name })
  })
}

export function renameLabelRequest(id: string, name: string, revision: number, operationId: string, options: SyncOptions = {}) {
  return api<Label & { cursor: number; epoch: number | string }>(`/api/v1/labels/${id}`, {
    method: 'PATCH', headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) }, body: JSON.stringify({ name })
  })
}

export function deleteLabelRequest(id: string, revision: number, operationId: string, options: SyncOptions = {}) {
  return api<{ id: string; deleted: true; noteRevisions: Array<{ id: string; fromRevision: number; toRevision: number }>; cursor: number; epoch: number | string }>(`/api/v1/labels/${id}`, {
    method: 'DELETE', headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) }
  })
}

export function searchNotes(filters: Record<string, string | undefined>) {
  const query = new URLSearchParams()
  Object.entries(filters).forEach(([key, value]) => { if (value) query.set(key, value) })
  return api<{ notes: Note[]; nextCursor: string | null }>(`/api/v1/search?${query}`)
}

export function restoreNoteRequest(id: string, revision: number, operationId: string, options: SyncOptions = {}) {
  return api<NoteResponse>(`/api/v1/notes/${id}/restore`, {
    method: 'POST', headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) }
  })
}

export function purgeNoteRequest(id: string, revision: number, operationId: string, options: SyncOptions = {}) {
  return api<{ id: string; deleted: true; revision: number; cursor: number; epoch: number | string }>(`/api/v1/notes/${id}/purge`, {
    method: 'POST', headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) }
  })
}

export function reorderNoteRequest(id: string, targetId: string, direction: 'before' | 'after', revision: number, operationId: string, options: SyncOptions = {}) {
  return api<NoteResponse>(`/api/v1/notes/${id}/reorder`, {
    method: 'POST', headers: { 'idempotency-key': operationId, 'if-match': `"${revision}"`, ...syncHeaders(options) },
    body: JSON.stringify({ targetId, direction })
  })
}

export function getCapabilities() {
  return api<{ trashRetentionDays: number; push: { enabled: boolean; publicKey: string | null } }>('/api/v1/capabilities')
}

export function listNoteHistoryRequest(noteId: string) {
  return api<{ revisions: NoteHistoryEntry[] }>(`/api/v1/notes/${noteId}/history`)
}
export function attachmentMetadataRequest(id: string) {
  return api<Attachment>(`/api/v1/attachments/${id}/metadata`)
}
export function restoreNoteHistoryRequest(noteId: string, historyRevision: number, currentRevision: number) {
  return api<NoteResponse>(`/api/v1/notes/${noteId}/history/${historyRevision}/restore`, {
    method: 'POST', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${currentRevision}"` }
  })
}

export function createReminderRequest(input: { noteId: string; localDateTime: string; timeZone: string; recurrence?: Reminder['recurrence'] }) {
  return api<Reminder>('/api/v1/reminders', { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(input) })
}
export function listRemindersRequest(all = true, noteId?: string) {
  const query = new URLSearchParams({ all: String(all) })
  if (noteId !== undefined) query.set('noteId', noteId)
  return api<{ reminders: Reminder[] }>(`/api/v1/reminders?${query}`)
}
export function updateReminderRequest(id: string, revision: number, input: { localDateTime: string; timeZone: string; recurrence?: Reminder['recurrence'] }) {
  return api<Reminder>(`/api/v1/reminders/${id}`, { method: 'PATCH', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` }, body: JSON.stringify(input) })
}
export function snoozeReminderRequest(id: string, revision: number, minutes = 10) {
  return api<Reminder>(`/api/v1/reminders/${id}/snooze`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` }, body: JSON.stringify({ minutes }) })
}
export function closeReminderRequest(id: string, revision: number, status: 'completed' | 'cancelled') {
  return api<Reminder>(`/api/v1/reminders/${id}/close`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID(), 'if-match': `"${revision}"` }, body: JSON.stringify({ status }) })
}
export function listNotificationsRequest() {
  return api<{ notifications: InboxNotification[] }>('/api/v1/notifications')
}
export function updateNotificationRequest(id: string, action: 'read' | 'dismiss') {
  return api<InboxNotification>(`/api/v1/notifications/${id}`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ action }) })
}
export function subscribePushRequest(input: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string }) {
  return api<PushSubscription>('/api/v1/push/subscriptions', { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(input) })
}
export function revokePushSubscriptionRequest(id: string) {
  return api<PushSubscription>(`/api/v1/push/subscriptions/${id}`, { method: 'DELETE', headers: { 'idempotency-key': crypto.randomUUID() } })
}

export function createProcessingJobRequest(attachmentId: string, kind: 'ocr' | 'transcription', language: 'eng' | 'ces') {
  return api<ProcessingJob>(`/api/v1/attachments/${attachmentId}/jobs`, {
    method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ kind, language })
  })
}

export function listProcessingJobsRequest(attachmentId: string) {
  return api<{ jobs: ProcessingJob[] }>(`/api/v1/jobs?attachmentId=${encodeURIComponent(attachmentId)}`)
}

export function cancelProcessingJobRequest(id: string) {
  return api<ProcessingJob>(`/api/v1/jobs/${id}/cancel`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } })
}

export function retryProcessingJobRequest(id: string) {
  return api<ProcessingJob>(`/api/v1/jobs/${id}/retry`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } })
}

export async function createUploadRequest(file: File, kind: 'image' | 'drawing' | 'audio', operationId: string) {
  const response = await accountFetch('/api/v1/uploads', {
    method: 'POST', headers: { 'idempotency-key': operationId, 'content-type': 'application/json' },
    body: JSON.stringify({ filename: file.name, mediaType: file.type, kind, size: file.size })
  })
  const body = await response.json()
  if (!response.ok) throw new ApiError(response.status, body.code ?? 'UPLOAD_FAILED', body.message ?? 'The upload failed.')
  return body as { uploadId: string; cursor: number; epoch: number | string }
}

export async function uploadContentRequest(id: string, file: File, onProgress: (percent: number) => void) {
  onProgress(10)
  const response = await accountFetch(`/api/v1/uploads/${id}/content`, {
    method: 'PUT',
    headers: { 'content-type': file.type },
    body: file,
    credentials: 'same-origin'
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiError(response.status, body.code ?? 'UPLOAD_FAILED', body.message ?? 'The upload failed.')
  onProgress(100)
}

export async function completeUploadRequest(id: string, operationId: string) {
  const response = await accountFetch(`/api/v1/uploads/${id}/complete`, {
    method: 'POST', headers: { 'idempotency-key': operationId }
  })
  const body = await response.json()
  if (!response.ok) throw new ApiError(response.status, body.code ?? 'UPLOAD_FAILED', body.message ?? 'The upload failed.')
  return body as Attachment
}
