import type { ColumnType, Generated } from 'kysely'

export type Timestamp = Generated<Date>
export type Json = ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown>>

export interface UsersTable {
  id: string
  username: string
  normalized_username: string
  display_name: string
  password_hash: string
  is_owner: boolean
  preferences: Json
  preferences_revision: Generated<number>
  created_at: Timestamp
}

export interface SessionsTable {
  id_hash: string
  user_id: string
  created_at: Timestamp
  last_used_at: Timestamp
  expires_at: Date
  revoked_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  replaced_by_hash: ColumnType<string | null, string | null | undefined, string | null>
}

export interface TokensTable {
  id: string
  user_id: string
  name: string
  secret_hash: string
  scopes: string[]
  created_at: Timestamp
  last_used_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  expires_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  revoked_at: ColumnType<Date | null, Date | null | undefined, Date | null>
}

export interface OwnerStreamsTable {
  replay_floor: ColumnType<string, string | number | undefined, string | number>
  owner_id: string
  sync_epoch: ColumnType<string, string | number | undefined, string | number>
  lineage_started_at: Generated<Date>
  next_cursor: ColumnType<string, string | number | undefined, string | number>
}

export interface EventsTable {
  owner_id: string
  cursor: ColumnType<string, string | number, never>
  epoch: ColumnType<string, string | number, never>
  operation_id: string
  resource_type: string
  resource_id: string
  revision: ColumnType<number | null, number | null | undefined, never>
  kind: string
  payload: ColumnType<unknown, string | undefined, never>
  created_at: Timestamp
}

export interface OperationReceiptsTable {
  resource_type: ColumnType<string | null, string | null | undefined, string | null>
  resource_id: ColumnType<string | null, string | null | undefined, string | null>
  owner_id: string
  operation_id: string
  endpoint: string
  fingerprint: string
  result: ColumnType<unknown, string, string | null>
  created_at: Timestamp
}

export interface NotesTable {
  owner_id: string
  id: string
  type: 'text' | 'checklist'
  title: string
  document: ColumnType<unknown, string | undefined, string | null | undefined>
  checklist: ColumnType<unknown, string | undefined, string | null | undefined>
  plain_text: string
  color: string
  background: string | null
  revision: Generated<number>
  pinned: boolean
  archived: boolean
  trashed_at: Date | null
  label_ids: Generated<string[]>
  rank: Generated<number>
  attachment_ids: Generated<string[]>
  drawing: ColumnType<unknown, string | undefined, string | null | undefined>
  audio_attachment_id: string | null
  extracted_text: Generated<string>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface NoteRevisionsTable {
  owner_id: string
  note_id: string
  revision: number
  title: string
  document: ColumnType<unknown, string | undefined, never>
  checklist: ColumnType<unknown, string | undefined, never>
  created_at: Timestamp
}

export interface RetiredIdsTable {
  owner_id: string
  id: string
  retired_at: Timestamp
}

export interface LabelsTable {
  owner_id: string
  id: string
  name: string
  normalized_name: string
  revision: Generated<number>
  created_at: Timestamp
}

export interface AttachmentsTable {
  owner_id: string
  id: string
  storage_id: string
  filename: string
  media_type: string
  kind: 'image' | 'drawing' | 'audio'
  size: number
  state: 'staged' | 'uploading' | 'ready' | 'failed'
  content_hash: string | null
  created_at: Timestamp
  updated_at: Timestamp
}

export interface ProcessingJobsTable {
  owner_id: string
  id: string
  attachment_id: string
  kind: 'ocr' | 'transcription'
  language: 'eng' | 'ces'
  status: Generated<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'>
  progress: Generated<number>
  attempts: Generated<number>
  cancel_requested: Generated<boolean>
  available_at: Generated<Date>
  lease_token: ColumnType<string | null, string | null | undefined, string | null>
  lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>
  result_text: ColumnType<string | null, string | null | undefined, string | null>
  error: ColumnType<string | null, string | null | undefined, string | null>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface RemindersTable {
  owner_id: string
  id: string
  note_id: string
  local_date_time: string
  time_zone: string
  recurrence: ColumnType<unknown, string | undefined, unknown>
  next_occurrence_at: Date
  status: Generated<'scheduled' | 'paused' | 'completed' | 'cancelled'>
  revision: Generated<number>
  lease_token: ColumnType<string | null, string | null | undefined, string | null>
  lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface NotificationsTable {
  owner_id: string
  id: string
  reminder_id: string
  note_id: string
  occurrence_at: Date
  title: string
  created_at: Timestamp
  read_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  dismissed_at: ColumnType<Date | null, Date | null | undefined, Date | null>
}

export interface PushSubscriptionsTable {
  owner_id: string
  id: string
  endpoint: string
  keys: ColumnType<unknown, string, unknown>
  user_agent: string | null
  revoked_at: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Timestamp
}

export interface PushDeliveriesTable {
  owner_id: string
  id: string
  reminder_id: string
  subscription_id: string
  occurrence_at: Date
  status: Generated<'pending' | 'sending' | 'sent' | 'failed'>
  attempts: Generated<number>
  available_at: Generated<Date>
  lease_token: ColumnType<string | null, string | null | undefined, string | null>
  lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface ImportsTable {
  archive_digest: ColumnType<string | null, string | null | undefined, string | null>
  archive_size: ColumnType<string, number | undefined, number>
  origin_epoch: ColumnType<string | null, string | undefined, string>
  source_state: Generated<'legacy' | 'staging' | 'ready' | 'deleted'>
  source_delete_after: Generated<Date>
  key_version: Generated<number>
  owner_id: string
  id: string
  kind: 'openkeep' | 'takeout'
  status: Generated<'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'>
  progress: Generated<number>
  total: Generated<number>
  report: ColumnType<unknown, string, unknown>
  error: ColumnType<string | null, string | null | undefined, string | null>
  lease_token: ColumnType<string | null, string | null | undefined, string | null>
  lease_until: ColumnType<Date | null, Date | null | undefined, Date | null>
  created_at: Timestamp
  updated_at: Timestamp
}

export interface ImportProvenanceTable {
  owner_id: string
  note_id: string
  source: string
  external_id: string
  import_id: string
  created_at: Timestamp
}

export interface Database {
  link_previews: { owner_id: string; note_id: string; url: string; epoch: string; title: string; description: string; status: 'ready' | 'unavailable'; image: Buffer | null; fetched_at: Timestamp }
  drawing_previews: { owner_id: string; note_id: string; attachment_id: string }
  bootstrap_snapshots: { owner_id: string; id: string; epoch: string; cursor: string; lineage_started_at: Date; server_time: Date; expires_at: Date; labels: ColumnType<unknown, string, string> }
  bootstrap_snapshot_notes: { owner_id: string; snapshot_id: string; position: number; payload: ColumnType<Record<string, unknown>, string, string> }
  pending_file_deletions: { storage_id: string; owner_id: string; created_at: Timestamp; kind: Generated<'media' | 'import'> }
  import_media: { owner_id: string; import_id: string; media_key: string; attachment_id: string; content_hash: string }
  users: UsersTable
  sessions: SessionsTable
  tokens: TokensTable
  owner_streams: OwnerStreamsTable
  events: EventsTable
  operation_receipts: OperationReceiptsTable
  notes: NotesTable
  note_revisions: NoteRevisionsTable
  retired_ids: RetiredIdsTable
  labels: LabelsTable
  attachments: AttachmentsTable
  processing_jobs: ProcessingJobsTable
  reminders: RemindersTable
  notifications: NotificationsTable
  push_subscriptions: PushSubscriptionsTable
  push_deliveries: PushDeliveriesTable
  imports: ImportsTable
  import_provenance: ImportProvenanceTable
}
