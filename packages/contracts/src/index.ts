import { Type, type Static } from '@sinclair/typebox'
import { Value, ValueErrorType } from '@sinclair/typebox/value'
export { singlePreviewUrl } from './link-preview'
export { archiveLimits } from './archive-limits'
export { compareManual, manualMove } from './order'
export { searchTerms, type NoteQuery } from './search'

export const ProblemSchema = Type.Object({
  code: Type.String(),
  message: Type.String(),
  requestId: Type.String(),
  retryable: Type.Boolean(),
  fields: Type.Optional(Type.Record(Type.String(), Type.String()))
}, { additionalProperties: false })

export const PreferencesSchema = Type.Object({
  theme: Type.Union([Type.Literal('system'), Type.Literal('light'), Type.Literal('dark')], { default: 'system' }),
  layout: Type.Union([Type.Literal('masonry'), Type.Literal('grid'), Type.Literal('list')], { default: 'masonry' }),
  density: Type.Union([Type.Literal('comfortable'), Type.Literal('compact')], { default: 'comfortable' }),
  sort: Type.Optional(Type.Union([Type.Literal('manual'), Type.Literal('created'), Type.Literal('modified')], { default: 'manual' })),
  linkPreviews: Type.Optional(Type.Boolean({ default: false })),
  checklistMoveChecked: Type.Optional(Type.Boolean({ default: true })),
  checklistNewItem: Type.Optional(Type.Union([Type.Literal('top'), Type.Literal('bottom'), Type.Literal('after-current')], { default: 'bottom' }))
}, { additionalProperties: false })

export const UserSchema = Type.Object({
  id: Type.String(),
  username: Type.String(),
  displayName: Type.String(),
  isOwner: Type.Boolean(),
  preferences: PreferencesSchema,
  preferencesRevision: Type.Integer(),
  createdAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const CredentialsSchema = Type.Object({
  username: Type.String({ minLength: 3, maxLength: 32, pattern: '^[A-Za-z0-9._-]+$' }),
  password: Type.String({ minLength: 12, maxLength: 256 })
}, { additionalProperties: false })

export const SetupRequestSchema = Type.Object({
  ...CredentialsSchema.properties,
  displayName: Type.String({ minLength: 1, maxLength: 80 })
}, { additionalProperties: false })

export const SessionSchema = Type.Object({
  id: Type.String(),
  createdAt: Type.String({ format: 'date-time' }),
  lastUsedAt: Type.String({ format: 'date-time' }),
  expiresAt: Type.String({ format: 'date-time' }),
  current: Type.Boolean()
}, { additionalProperties: false })

export const TokenScopeSchema = Type.Union([
  Type.Literal('notes:read'), Type.Literal('notes:write'),
  Type.Literal('media:read'), Type.Literal('media:write'),
  Type.Literal('reminders:read'), Type.Literal('reminders:write'),
  Type.Literal('export'), Type.Literal('import')
])

export const TokenSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  scopes: Type.Array(TokenScopeSchema),
  createdAt: Type.String({ format: 'date-time' }),
  lastUsedAt: Type.Union([Type.Null(), Type.String({ format: 'date-time' })]),
  expiresAt: Type.Union([Type.Null(), Type.String({ format: 'date-time' })]),
  revokedAt: Type.Union([Type.Null(), Type.String({ format: 'date-time' })])
}, { additionalProperties: false })

export const LabelSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  revision: Type.Integer(),
  createdAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const AttachmentSchema = Type.Object({
  id: Type.String(),
  filename: Type.String(),
  mediaType: Type.String(),
  kind: Type.Union([Type.Literal('image'), Type.Literal('drawing'), Type.Literal('audio')]),
  size: Type.Integer(),
  state: Type.Union([Type.Literal('staged'), Type.Literal('uploading'), Type.Literal('ready'), Type.Literal('failed')]),
  createdAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const RecurrenceSchema = Type.Object({
  frequency: Type.Union([Type.Literal('daily'), Type.Literal('weekdays'), Type.Literal('weekly'), Type.Literal('monthly'), Type.Literal('yearly')]),
  interval: Type.Integer({ minimum: 1, maximum: 365 })
}, { additionalProperties: false })

export const ReminderSchema = Type.Object({
  id: Type.String(), noteId: Type.String(), noteTitle: Type.Optional(Type.String()),
  localDateTime: Type.String(), timeZone: Type.String(), recurrence: Type.Union([RecurrenceSchema, Type.Null()]),
  nextAt: Type.String({ format: 'date-time' }),
  status: Type.Union([Type.Literal('scheduled'), Type.Literal('paused'), Type.Literal('completed'), Type.Literal('cancelled')]),
  revision: Type.Integer(), createdAt: Type.String({ format: 'date-time' }), updatedAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const NotificationSchema = Type.Object({
  id: Type.String(), reminderId: Type.String(), noteId: Type.String(), occurrenceAt: Type.String({ format: 'date-time' }),
  title: Type.String(), createdAt: Type.String({ format: 'date-time' }),
  readAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  dismissedAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()])
}, { additionalProperties: false })

export const PushSubscriptionSchema = Type.Object({
  id: Type.String(), userAgent: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }), revokedAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()])
}, { additionalProperties: false })

export const ProcessingJobSchema = Type.Object({
  id: Type.String(), attachmentId: Type.String(),
  kind: Type.Union([Type.Literal('ocr'), Type.Literal('transcription')]),
  language: Type.Union([Type.Literal('eng'), Type.Literal('ces')]),
  status: Type.Union([Type.Literal('queued'), Type.Literal('running'), Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled')]),
  progress: Type.Integer(), attempts: Type.Integer(), cancelRequested: Type.Boolean(),
  resultText: Type.Union([Type.String(), Type.Null()]), error: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }), updatedAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const DrawingSchema = Type.Object({
  version: Type.Literal(1),
  width: Type.Literal(640),
  height: Type.Literal(480),
  backgroundAttachmentId: Type.Union([Type.Null(), Type.String()]),
  previewAttachmentId: Type.Optional(Type.Union([Type.Null(), Type.String()])),
  strokes: Type.Array(Type.Object({
    id: Type.String(),
    tool: Type.Union([Type.Literal('pen'), Type.Literal('marker'), Type.Literal('highlighter')]),
    color: Type.String({ pattern: '^#[0-9a-fA-F]{6}$' }),
    size: Type.Number({ minimum: 1, maximum: 64 }),
    points: Type.Array(Type.Object({
      x: Type.Number(), y: Type.Number(), pressure: Type.Optional(Type.Number({ minimum: 0, maximum: 1 }))
    }, { additionalProperties: false }), { maxItems: 10000 })
  }, { additionalProperties: false }), { maxItems: 1000 })
}, { additionalProperties: false })

export const NoteSummarySchema = Type.Object({
  hasReminder: Type.Optional(Type.Boolean()),
  id: Type.String(),
  title: Type.String(),
  plainText: Type.String(),
  type: Type.Union([Type.Literal('text'), Type.Literal('checklist')]),
  color: Type.String(),
  background: Type.Union([Type.Null(), Type.String()]),
  labelIds: Type.Array(Type.String()),
  rank: Type.Number(),
  attachmentIds: Type.Array(Type.String()),
  extractedText: Type.String(),
  revision: Type.Integer(),
  pinned: Type.Boolean(),
  archived: Type.Boolean(),
  trashed: Type.Boolean(),
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const ContentDocumentSchema = Type.Object({
  version: Type.Literal(1),
  document: Type.Object({ type: Type.Literal('doc') }, { additionalProperties: true })
}, { additionalProperties: false })

export const ChecklistItemSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  text: Type.String({ maxLength: 5000 }),
  checked: Type.Boolean(),
  parentId: Type.Union([Type.Null(), Type.String()])
}, { additionalProperties: false })

export const ContentInputSchema = Type.Union([
  Type.Object({ format: Type.Literal('json'), value: ContentDocumentSchema }, { additionalProperties: false }),
  Type.Object({ format: Type.Literal('markdown'), value: Type.String({ maxLength: 500000 }) }, { additionalProperties: false })
])

export const NoteSchema = Type.Object({
  ...NoteSummarySchema.properties,
  document: Type.Union([Type.Null(), ContentDocumentSchema]),
  checklist: Type.Union([Type.Null(), Type.Array(ChecklistItemSchema)]),
  drawing: Type.Union([Type.Null(), DrawingSchema]),
  audioAttachmentId: Type.Union([Type.String(), Type.Null()])
}, { additionalProperties: false })

export const SyncEpochSchema = Type.Union([Type.Integer({ minimum: 1 }), Type.String({ format: 'uuid' })])

export const NoteResponseSchema = Type.Object({
  ...NoteSchema.properties,
  cursor: Type.Integer(),
  epoch: SyncEpochSchema
}, { additionalProperties: false })

export const SyncEventSchema = Type.Object({
  epoch: SyncEpochSchema,
  cursor: Type.Integer(),
  operationId: Type.String(),
  resourceType: Type.String(),
  resourceId: Type.String(),
  revision: Type.Union([Type.Null(), Type.Integer()]),
  kind: Type.String(),
  payload: Type.Unknown()
}, { additionalProperties: false })

export const SyncOptionsSchema = Type.Object({
  'sync-epoch': Type.Optional(SyncEpochSchema),
  'operation-origin-epoch': Type.Optional(SyncEpochSchema),
  'operation-queued-at': Type.Optional(Type.String({ format: 'date-time' }))
})

export const MutationResultSchema = Type.Object({
  cursor: Type.Integer(),
  epoch: SyncEpochSchema
}, { additionalProperties: false })

const errors = {
  400: ProblemSchema,
  401: ProblemSchema,
  403: ProblemSchema,
  404: ProblemSchema,
  409: ProblemSchema,
  410: ProblemSchema,
  412: ProblemSchema,
  413: ProblemSchema,
  415: ProblemSchema,
  416: ProblemSchema,
  422: ProblemSchema,
  428: ProblemSchema,
  429: ProblemSchema,
  500: ProblemSchema
}

export const NoteRevisionSchema = Type.Object({
  revision: Type.Integer(), title: Type.String(),
  document: Type.Union([ContentDocumentSchema, Type.Null()]),
  checklist: Type.Union([Type.Array(ChecklistItemSchema), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })

export const ImportProgressSchema = Type.Object({
  id: Type.String(), kind: Type.String(), status: Type.String(), progress: Type.Integer(), total: Type.Integer(),
  epoch: SyncEpochSchema, sourceState: Type.String(), retryAvailable: Type.Boolean(), sourceDeleteAfter: Type.String(), retainedSourceBytes: Type.Integer(),
  report: Type.Unknown(), error: Type.Union([Type.String(), Type.Null()]), createdAt: Type.String(), updatedAt: Type.String()
})

const ReminderInputSchema = Type.Object({
  noteId: Type.String(), localDateTime: Type.String(), timeZone: Type.String({ minLength: 1, maxLength: 100 }),
  recurrence: Type.Optional(RecurrenceSchema)
}, { additionalProperties: false })

export const LinkPreviewSchema = Type.Object({
  url: Type.String(), title: Type.String(), description: Type.String(), domain: Type.String(),
  status: Type.Union([Type.Literal('ready'), Type.Literal('unavailable')]),
  imageUrl: Type.Union([Type.String(), Type.Null()]), fetchedAt: Type.String({ format: 'date-time' })
}, { additionalProperties: false })
export type LinkPreview = Static<typeof LinkPreviewSchema>

export const routeSchemas = {
  getLinkPreview: { tags: ['Notes'], summary: 'Read a locally cached preview without contacting the website', params: Type.Object({ id: Type.String() }), response: { 200: Type.Object({ preview: Type.Union([LinkPreviewSchema, Type.Null()]) }), ...errors } },
  createLinkPreview: { tags: ['Notes'], summary: 'Fetch and cache a preview for a single-URL note when account opt-in is enabled', params: Type.Object({ id: Type.String() }), headers: Type.Object({ ...SyncOptionsSchema.properties, 'sync-epoch': Type.String({ minLength: 1 }) }), response: { 200: Type.Object({ preview: LinkPreviewSchema }), ...errors } },
  getLinkPreviewImage: { tags: ['Notes'], summary: 'Read the locally cached preview thumbnail', params: Type.Object({ id: Type.String() }), response: { 200: Type.Any(), ...errors } },
  setupStatus: {
    tags: ['Authentication'], summary: 'Check whether first-run owner setup is required',
    response: { 200: Type.Object({ required: Type.Boolean() }) }
  },
  setup: {
    tags: ['Authentication'], summary: 'Create the first owner account',
    body: SetupRequestSchema,
    response: { 201: Type.Object({ user: UserSchema }), ...errors }
  },
  login: {
    tags: ['Authentication'], summary: 'Log in with a local account',
    body: CredentialsSchema,
    response: { 200: Type.Object({ user: UserSchema }), ...errors }
  },
  logout: {
    tags: ['Authentication'], summary: 'Revoke the current browser session',
    response: { 204: Type.Null(), ...errors }
  },
  rotate: {
    tags: ['Authentication'], summary: 'Rotate the current browser session',
    response: { 200: Type.Object({ user: UserSchema }), ...errors }
  },
  me: {
    tags: ['Account'], summary: 'Read the authenticated account',
    response: { 200: Type.Object({ user: UserSchema }), ...errors }
  },
  updateProfile: {
    tags: ['Account'], summary: 'Update the authenticated account display name',
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({
      displayName: Type.String({ minLength: 1, maxLength: 80 })
    }, { additionalProperties: false }),
    response: {
      200: Type.Intersect([Type.Object({ user: UserSchema }), MutationResultSchema]),
      ...errors
    }
  },
  changePassword: {
    tags: ['Authentication'], summary: 'Change the authenticated account password and revoke other browser sessions',
    body: Type.Object({
      currentPassword: Type.String({ minLength: 1, maxLength: 256 }),
      newPassword: Type.String({ minLength: 12, maxLength: 256 })
    }, { additionalProperties: false }),
    response: { 200: Type.Object({ user: UserSchema }), ...errors }
  },
  mutationContext: {
    tags: ['Synchronization'], summary: 'Read account binding and mutation lineage without reading notes',
    response: { 200: Type.Object({ accountId: Type.String(), epoch: SyncEpochSchema, lineageStartedAt: Type.String({ format: 'date-time' }), serverTime: Type.String({ format: 'date-time' }) }), ...errors }
  },
  preferences: {
    tags: ['Account'], summary: 'Update account preferences',
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: PreferencesSchema,
    response: {
      200: Type.Intersect([Type.Object({ user: UserSchema }), MutationResultSchema]),
      ...errors
    }
  },
  sessions: {
    tags: ['Authentication'], summary: 'List active sessions for this account',
    response: { 200: Type.Object({ sessions: Type.Array(SessionSchema) }), ...errors }
  },
  revokeSession: {
    tags: ['Authentication'], summary: 'Revoke an owned session',
    params: Type.Object({ id: Type.String() }),
    response: { 204: Type.Null(), ...errors }
  },
  tokens: {
    tags: ['API tokens'], summary: 'List personal API tokens',
    response: { 200: Type.Object({ tokens: Type.Array(TokenSchema) }), ...errors }
  },
  createToken: {
    tags: ['API tokens'], summary: 'Create a scoped personal API token',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({
      name: Type.String({ minLength: 1, maxLength: 80 }),
      password: Type.String({ minLength: 12, maxLength: 256 }),
      scopes: Type.Array(TokenScopeSchema, { minItems: 1, uniqueItems: true }),
      expiresAt: Type.Optional(Type.Union([Type.Null(), Type.String({ format: 'date-time' })]))
    }, { additionalProperties: false }),
    response: {
      201: Type.Intersect([
        Type.Object({ token: TokenSchema, secret: Type.String() }),
        MutationResultSchema
      ]),
      ...errors
    }
  },
  revokeToken: {
    tags: ['API tokens'], summary: 'Revoke an owned personal API token',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Intersect([Type.Object({ token: TokenSchema }), MutationResultSchema]), ...errors }
  },
  subscribePush: {
    tags: ['Notifications'], summary: 'Register an owned Web Push subscription when the server enables push',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({
      endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
      keys: Type.Object({ p256dh: Type.String(), auth: Type.String() }, { additionalProperties: false }),
      userAgent: Type.Optional(Type.String({ maxLength: 500 }))
    }, { additionalProperties: false }),
    response: { 201: Type.Intersect([PushSubscriptionSchema, MutationResultSchema]), ...errors }
  },
  listPushSubscriptions: {
    tags: ['Notifications'], summary: 'List active owned push subscriptions',
    response: { 200: Type.Object({ subscriptions: Type.Array(PushSubscriptionSchema) }), ...errors }
  },
  revokePushSubscription: {
    tags: ['Notifications'], summary: 'Revoke an owned push subscription',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Intersect([PushSubscriptionSchema, MutationResultSchema]), ...errors }
  },
  listNoteHistory: {
    tags: ['History'], summary: 'List retained revisions of an owned note',
    params: Type.Object({ id: Type.String() }),
    response: { 200: Type.Object({ revisions: Type.Array(NoteRevisionSchema) }), ...errors }
  },
  restoreNoteHistory: {
    tags: ['History'], summary: 'Restore a retained snapshot as a new note revision',
    params: Type.Object({ id: Type.String(), revision: Type.Integer({ minimum: 1 }) }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'if-match': Type.String(), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  createReminder: {
    tags: ['Reminders'], summary: 'Schedule a reminder for an owned active note',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: ReminderInputSchema,
    response: { 201: Type.Intersect([ReminderSchema, MutationResultSchema]), ...errors }
  },
  listReminders: {
    tags: ['Reminders'], summary: 'List upcoming reminders, optionally including inactive reminders',
    querystring: Type.Object({ all: Type.Optional(Type.Boolean()), noteId: Type.Optional(ReminderInputSchema.properties.noteId) }),
    response: { 200: Type.Object({ reminders: Type.Array(ReminderSchema) }), ...errors }
  },
  updateReminder: {
    tags: ['Reminders'], summary: 'Edit reminder time, time zone, or recurrence with a revision precondition',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'if-match': Type.String(), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Omit(ReminderInputSchema, ['noteId']),
    response: { 200: Type.Intersect([ReminderSchema, MutationResultSchema]), ...errors }
  },
  snoozeReminder: {
    tags: ['Reminders'], summary: 'Snooze one occurrence without changing the recurring schedule',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'if-match': Type.String(), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({ minutes: Type.Integer({ minimum: 1, maximum: 1440 }) }),
    response: { 200: Type.Intersect([ReminderSchema, MutationResultSchema]), ...errors }
  },
  closeReminder: {
    tags: ['Reminders'], summary: 'Complete or cancel a reminder with a revision precondition',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'if-match': Type.String(), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({ status: Type.Union([Type.Literal('completed'), Type.Literal('cancelled')]) }),
    response: { 200: Type.Intersect([ReminderSchema, MutationResultSchema]), ...errors }
  },
  listNotifications: {
    tags: ['Notifications'], summary: 'List the owned in-app notification inbox',
    response: { 200: Type.Object({ notifications: Type.Array(NotificationSchema) }), ...errors }
  },
  updateNotification: {
    tags: ['Notifications'], summary: 'Mark an owned notification read or dismissed',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({ action: Type.Union([Type.Literal('read'), Type.Literal('dismiss')]) }),
    response: { 200: Type.Intersect([NotificationSchema, MutationResultSchema]), ...errors }
  },
  createProcessingJob: {
    tags: ['Processing'], summary: 'Queue optional local OCR or transcription for an owned attachment',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({
      kind: Type.Union([Type.Literal('ocr'), Type.Literal('transcription')]),
      language: Type.Union([Type.Literal('eng'), Type.Literal('ces')])
    }, { additionalProperties: false }),
    response: { 201: Type.Intersect([ProcessingJobSchema, MutationResultSchema]), ...errors }
  },
  listProcessingJobs: {
    tags: ['Processing'], summary: 'List owned processing jobs, optionally for one attachment',
    querystring: Type.Object({ attachmentId: Type.Optional(Type.String()) }),
    response: { 200: Type.Object({ jobs: Type.Array(ProcessingJobSchema) }), ...errors }
  },
  cancelProcessingJob: {
    tags: ['Processing'], summary: 'Cancel an owned queued or running processing job',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Intersect([ProcessingJobSchema, MutationResultSchema]), ...errors }
  },
  retryProcessingJob: {
    tags: ['Processing'], summary: 'Retry an owned failed or cancelled processing job',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Intersect([ProcessingJobSchema, MutationResultSchema]), ...errors }
  },
  createUpload: {
    tags: ['Media'], summary: 'Create a staged media upload',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({
      filename: Type.String({ minLength: 1, maxLength: 255 }),
      mediaType: Type.String({ maxLength: 100 }),
      kind: Type.Union([Type.Literal('image'), Type.Literal('drawing'), Type.Literal('audio')]),
      size: Type.Integer({ minimum: 1, maximum: 52428800 })
    }, { additionalProperties: false }),
    response: { 201: Type.Object({ uploadId: Type.String(), ...MutationResultSchema.properties }), ...errors }
  },
  uploadContent: {
    tags: ['Media'], summary: 'Write binary content into a staged upload',
    params: Type.Object({ id: Type.String() }),
    headers: SyncOptionsSchema,
    body: Type.Unknown(),
    response: { 200: Type.Object({ id: Type.String(), state: Type.Literal('uploading') }), ...errors }
  },
  completeUpload: {
    tags: ['Media'], summary: 'Validate and atomically finalize an owned upload',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: AttachmentSchema, ...errors }
  },
  getAttachment: {
    tags: ['Media'], summary: 'Stream an owned attachment with optional byte range',
    params: Type.Object({ id: Type.String() }),
    querystring: Type.Object({ accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }),
    response: { 200: Type.String(), 206: Type.String(), ...errors }
  },
  attachmentMetadata: {
    tags: ['Media'], summary: 'Read owned attachment metadata and media kind',
    params: Type.Object({ id: Type.String() }),
    response: { 200: AttachmentSchema, ...errors }
  },
  thumbnail: {
    tags: ['Media'], summary: 'Read an owned image thumbnail',
    params: Type.Object({ id: Type.String() }),
    querystring: Type.Object({ accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }),
    response: { 200: Type.String(), ...errors }
  },
  deleteAttachment: {
    tags: ['Media'], summary: 'Delete an unreferenced owned attachment',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Object({ id: Type.String(), deleted: Type.Literal(true), ...MutationResultSchema.properties }), ...errors }
  },
  listLabels: {
    tags: ['Labels'], summary: 'List labels owned by this account',
    response: { 200: Type.Object({ labels: Type.Array(LabelSchema) }), ...errors }
  },
  createLabel: {
    tags: ['Labels'], summary: 'Create an owned label',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 80 }) }, { additionalProperties: false }),
    response: { 201: Type.Object({ ...LabelSchema.properties, ...MutationResultSchema.properties }), ...errors }
  },
  updateLabel: {
    tags: ['Labels'], summary: 'Rename an owned label',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties, 'if-match': Type.Optional(Type.String()), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 80 }) }, { additionalProperties: false }),
    response: { 200: Type.Object({ ...LabelSchema.properties, ...MutationResultSchema.properties }), ...errors }
  },
  deleteLabel: {
    tags: ['Labels'], summary: 'Delete an owned label and remove its assignments',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties, 'if-match': Type.Optional(Type.String()), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    response: { 200: Type.Object({ id: Type.String(), deleted: Type.Literal(true), noteRevisions: Type.Array(Type.Object({ id: Type.String(), fromRevision: Type.Integer(), toRevision: Type.Integer() })), ...MutationResultSchema.properties }), ...errors }
  },
  search: {
    tags: ['Search'], summary: 'Search owned notes with explicit filters',
    querystring: Type.Object({
      q: Type.Optional(Type.String({ maxLength: 500 })),
      labelId: Type.Optional(Type.String()),
      color: Type.Optional(Type.String()),
      type: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('checklist')])),
      state: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('archived'), Type.Literal('trashed')])),
      sort: Type.Optional(Type.Union([Type.Literal('manual'), Type.Literal('created'), Type.Literal('modified')])),
      media: Type.Optional(Type.Union([Type.Literal('any'), Type.Literal('image'), Type.Literal('audio'), Type.Literal('drawing')])),
      url: Type.Optional(Type.Boolean()),
      reminder: Type.Optional(Type.Boolean()),
      cursor: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }))
    }),
    response: { 200: Type.Object({ notes: Type.Array(NoteSummarySchema), nextCursor: Type.Union([Type.Null(), Type.String()]) }), ...errors }
  },
  createNote: {
    tags: ['Notes'], summary: 'Create a text or checklist note',
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    body: Type.Object({
      id: Type.Optional(Type.String({ format: 'uuid' })),
      type: Type.Union([Type.Literal('text'), Type.Literal('checklist')]),
      title: Type.String({ maxLength: 1000 }),
      content: Type.Optional(ContentInputSchema),
      checklist: Type.Optional(Type.Array(ChecklistItemSchema, { maxItems: 1000 })),
      labelIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      drawing: Type.Optional(DrawingSchema),
      audioAttachmentId: Type.Optional(Type.String()),
      color: Type.Optional(Type.String({ maxLength: 40 })),
      background: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 80 })])),
      pinned: Type.Optional(Type.Boolean()),
      archived: Type.Optional(Type.Boolean())
    }, { additionalProperties: false }),
    response: { 201: NoteResponseSchema, ...errors }
  },
  getNote: {
    tags: ['Notes'], summary: 'Read an owned note',
    params: Type.Object({ id: Type.String() }),
    response: { 200: NoteSchema, ...errors }
  },
  updateNote: {
    tags: ['Notes'], summary: 'Update an owned note with revision and idempotency checks',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({
      type: Type.Optional(Type.Union([Type.Literal('text'), Type.Literal('checklist')])),
      title: Type.Optional(Type.String({ maxLength: 1000 })),
      content: Type.Optional(ContentInputSchema),
      checklist: Type.Optional(Type.Array(ChecklistItemSchema, { maxItems: 1000 })),
      labelIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      drawing: Type.Optional(DrawingSchema),
      audioAttachmentId: Type.Optional(Type.Union([Type.Null(), Type.String()])),
      color: Type.Optional(Type.String({ maxLength: 40 })),
      background: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 80 })])),
      pinned: Type.Optional(Type.Boolean()),
      archived: Type.Optional(Type.Boolean())
    }, { additionalProperties: false, minProperties: 1 }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  convertNote: {
    tags: ['Notes'], summary: 'Explicitly convert a text task list into a checklist',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({ source: Type.String({ maxLength: 500000 }), itemIdMode: Type.Optional(Type.Literal('operation', {
      description: 'Derive item IDs from the idempotency key so they stay stable while an offline edit waits for its revision. Omit to use the committed revision.'
    })), metadata: Type.Optional(Type.Object({
      title: Type.Optional(Type.String({ maxLength: 1000 })),
      color: Type.Optional(Type.String({ maxLength: 40 })),
      background: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 80 })])),
      labelIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
      drawing: Type.Optional(DrawingSchema), audioAttachmentId: Type.Optional(Type.Union([Type.Null(), Type.String()])),
      pinned: Type.Optional(Type.Boolean()), archived: Type.Optional(Type.Boolean())
    }, { additionalProperties: false })) }, { additionalProperties: false }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  convertNoteToText: {
    tags: ['Notes'], summary: 'Explicitly convert a checklist note into a text note',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({
      metadata: Type.Optional(Type.Object({
        title: Type.Optional(Type.String({ maxLength: 1000 })),
        color: Type.Optional(Type.String({ maxLength: 40 })),
        background: Type.Optional(Type.Union([Type.Null(), Type.String({ maxLength: 80 })])),
        labelIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
        attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 100, uniqueItems: true })),
        drawing: Type.Optional(DrawingSchema), audioAttachmentId: Type.Optional(Type.Union([Type.Null(), Type.String()])),
        pinned: Type.Optional(Type.Boolean()), archived: Type.Optional(Type.Boolean())
      }, { additionalProperties: false }))
    }, { additionalProperties: false }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  trashNote: {
    tags: ['Notes'], summary: 'Move an owned note to trash with a tombstone event',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  purgeNote: {
    tags: ['Notes'], summary: 'Permanently purge an owned note and retire its ID',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties,
      'if-match': Type.Optional(Type.String()),
      'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    response: {
      200: Type.Object({ ...MutationResultSchema.properties, id: Type.String(), deleted: Type.Literal(true), revision: Type.Integer() }),
      ...errors
    }
  },
  restoreNote: {
    tags: ['Notes'], summary: 'Restore an owned note from trash',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties, 'if-match': Type.Optional(Type.String()), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  reorderNote: {
    tags: ['Notes'], summary: 'Move a note before or after another owned note',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({
      ...SyncOptionsSchema.properties, 'if-match': Type.Optional(Type.String()), 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 })
    }),
    body: Type.Object({
      targetId: Type.String(), direction: Type.Union([Type.Literal('before'), Type.Literal('after')])
    }, { additionalProperties: false }),
    response: { 200: NoteResponseSchema, ...errors }
  },
  batchNotes: {
    tags: ['Notes'], summary: 'Apply bounded note actions with explicit per-item results',
    headers: Type.Object({ ...SyncOptionsSchema.properties }),
    body: Type.Object({
      actions: Type.Array(Type.Object({
        id: Type.String(),
        action: Type.Union([Type.Literal('archive'), Type.Literal('unarchive'), Type.Literal('trash'), Type.Literal('restore'), Type.Literal('purge')]),
        expectedRevision: Type.Integer({ minimum: 1 }),
        operationId: Type.String({ minLength: 8, maxLength: 128 })
      }), { minItems: 1, maxItems: 50 })
    }, { additionalProperties: false }),
    response: {
      200: Type.Object({
        results: Type.Array(Type.Object({
          id: Type.String(), ok: Type.Boolean(), code: Type.Optional(Type.String()), result: Type.Optional(Type.Unknown())
        }, { additionalProperties: false }))
      }), ...errors
    }
  },
  bootstrap: {
    tags: ['Synchronization'], summary: 'Read a consistent note snapshot and replay watermark',
    querystring: Type.Object({ page: Type.Optional(Type.String({ maxLength: 1000 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
    response: {
      200: Type.Object({ epoch: SyncEpochSchema, lineageStartedAt: Type.String({ format: 'date-time' }), serverTime: Type.String({ format: 'date-time' }), cursor: Type.Integer(), notes: Type.Array(NoteSchema), labels: Type.Array(LabelSchema), nextPage: Type.Union([Type.String(), Type.Null()]) }),
      ...errors
    }
  },
  changes: {
    tags: ['Synchronization'], summary: 'Replay ordered changes after a cursor',
    querystring: Type.Object({
      epoch: SyncEpochSchema, after: Type.Integer({ minimum: 0 }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 }))
    }),
    response: {
      200: Type.Object({
        events: Type.Array(SyncEventSchema), nextCursor: Type.Integer(), hasMore: Type.Boolean(), serverTime: Type.String({ format: 'date-time' })
      }),
      ...errors
    }
  },
  events: {
    tags: ['Synchronization'], summary: 'Receive authenticated server-sent change notifications',
    querystring: Type.Object({ epoch: SyncEpochSchema, after: Type.Integer({ minimum: 0 }), accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }),
    response: { 200: Type.String(), ...errors }
  },
  listNotes: {
    tags: ['Notes'], summary: 'List notes owned by the authenticated account',
    querystring: Type.Object({
      cursor: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      archived: Type.Optional(Type.Boolean())
    }),
    response: {
      200: Type.Object({ notes: Type.Array(NoteSummarySchema), nextCursor: Type.Union([Type.Null(), Type.String()]) }),
      ...errors
    }
  },
  previewImport: {
    tags: ['Import and export'], summary: 'Validate an import archive and return its per-note preview',
    querystring: Type.Object({ kind: Type.Union([Type.Literal('openkeep'), Type.Literal('takeout')]) }),
    response: { 200: Type.Object({ kind: Type.String(), total: Type.Integer(), entries: Type.Array(Type.Unknown()), warnings: Type.Array(Type.String()), canApply: Type.Boolean(), digest: Type.String(), epoch: SyncEpochSchema }), ...errors }
  },
  startImport: {
    tags: ['Import and export'], summary: 'Stage a bounded import for durable background processing',
    querystring: Type.Object({ kind: Type.Union([Type.Literal('openkeep'), Type.Literal('takeout')]), acceptWarnings: Type.Optional(Type.Boolean()) }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'sync-epoch': SyncEpochSchema, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 201: Type.Object({ id: Type.String(), status: Type.String(), total: Type.Integer(), warnings: Type.Array(Type.String()), ...MutationResultSchema.properties }), ...errors }
  },
  cancelImport: {
    tags: ['Import and export'], summary: 'Cancel an active import without committing more notes',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Object({ id: Type.String(), status: Type.String(), ...MutationResultSchema.properties }), ...errors }
  },
  retryImport: {
    tags: ['Import and export'], summary: 'Retry failed or cancelled import entries using the staged archive',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Object({ id: Type.String(), status: Type.String(), ...MutationResultSchema.properties }), ...errors }
  },
  getImport: {
    tags: ['Import and export'], summary: 'Read durable import progress and the per-note report',
    params: Type.Object({ id: Type.String() }),
    response: { 200: ImportProgressSchema, ...errors }
  },
  listImports: {
    tags: ['Import and export'], summary: 'List the latest 100 imports owned by this account',
    response: { 200: Type.Object({ imports: Type.Array(ImportProgressSchema) }), ...errors }
  },
  discardImportSource: {
    tags: ['Import and export'], summary: 'Cancel an import and discard retained source files without deleting imported notes',
    params: Type.Object({ id: Type.String() }),
    headers: Type.Object({ ...SyncOptionsSchema.properties, 'idempotency-key': Type.String({ minLength: 8, maxLength: 128 }) }),
    response: { 200: Type.Object({ id: Type.String(), ...MutationResultSchema.properties }), ...errors }
  },
  exportAccount: {
    tags: ['Import and export'], summary: 'Download an OpenKeep ZIP export with notes, history, reminders, and owned media',
    querystring: Type.Object({ format: Type.Optional(Type.Union([Type.Literal('json'), Type.Literal('markdown'), Type.Literal('text'), Type.Literal('html')])), accountId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }),
    response: { 200: Type.Unknown(), ...errors }
  },
  capabilities: {
    tags: ['Service'], summary: 'Read supported API and content capabilities',
    response: {
      200: Type.Object({
        apiVersion: Type.Literal('v1'),
        contentVersions: Type.Array(Type.Integer()),
        registration: Type.Literal('closed'),
        optionalWorkers: Type.Array(Type.String()),
        push: Type.Object({ enabled: Type.Boolean(), publicKey: Type.Union([Type.String(), Type.Null()]) }),
        trashRetentionDays: Type.Integer()
      })
    }
  }
}

export type Attachment = Static<typeof AttachmentSchema>
export type ProcessingJob = Static<typeof ProcessingJobSchema>
export type Reminder = Static<typeof ReminderSchema>
export type InboxNotification = Static<typeof NotificationSchema>
export type PushSubscription = Static<typeof PushSubscriptionSchema>
export type Label = Static<typeof LabelSchema>
export type Note = Static<typeof NoteSchema>
export type NoteResponse = Static<typeof NoteResponseSchema>
export type Preferences = Static<typeof PreferencesSchema>
export type User = Static<typeof UserSchema>
export type TokenScope = Static<typeof TokenScopeSchema>
export type Session = Static<typeof SessionSchema>
export type PersonalToken = Static<typeof TokenSchema>
export type Problem = Static<typeof ProblemSchema>

export function exceedsTitleLimit(title: string, limit = routeSchemas.createNote.body.properties.title.maxLength!) {
  if (title.length <= limit) return false
  return title.length > 2 * limit || Array.from(title).length > limit
}

export function validateNoteMutation(kind: 'create' | 'update' | 'convert', input: unknown) {
  if (kind === 'create' && input && typeof input === 'object' && 'id' in input && input.id !== undefined
    && (typeof input.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id))) {
    throw new Error('Cannot save /id: Expected UUID')
  }
  const schema = kind === 'create' ? Type.Omit(routeSchemas.createNote.body, ['id']) : kind === 'convert' ? routeSchemas.convertNote.body : routeSchemas.updateNote.body
  const value = kind === 'create' && input && typeof input === 'object'
    ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'id')) : input
  for (const error of Value.Errors(schema, value)) {
    // TypeBox counts UTF-16 units. The API and importer count code points in
    // titles. Check this one constraint again and still validate every other field.
    if (error.type === ValueErrorType.StringMaxLength && (error.path === '/title' || error.path === '/metadata/title')
      && typeof error.value === 'string' && !exceedsTitleLimit(error.value, error.schema.maxLength)) continue
    throw new Error(`Cannot save ${error.path || 'note'}: ${error.message}`)
  }
}
