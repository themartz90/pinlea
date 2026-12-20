import { createHash } from 'node:crypto'
import type { Pool } from 'pg'

export type Mutation = {
  epoch: number
  operationId: string
  noteId: string
  expectedRevision: number
  kind: 'upsert' | 'delete'
  content?: string
}

export type MutationResult = {
  epoch: number
  cursor: number
  revision: number
  noteId: string
  kind: 'upsert' | 'delete'
  duplicate: boolean
}

export type NoteEvent = {
  epoch: number
  cursor: number
  operationId: string
  noteId: string
  revision: number
  kind: 'upsert' | 'delete'
  content: string | null
}

export type Snapshot = {
  epoch: number
  cursor: number
  notes: Array<{ id: string; revision: number; content: string }>
}

export class SyncError extends Error {
  constructor(public readonly code: string) {
    super(code)
    this.name = 'SyncError'
  }
}

export const schema = `
  CREATE TABLE owners (
    id TEXT PRIMARY KEY,
    sync_epoch INTEGER NOT NULL DEFAULT 1,
    next_cursor BIGINT NOT NULL DEFAULT 1
  );
  CREATE TABLE notes (
    owner_id TEXT NOT NULL REFERENCES owners(id),
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content TEXT,
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (owner_id, id)
  );
  CREATE TABLE operation_receipts (
    owner_id TEXT NOT NULL REFERENCES owners(id),
    operation_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    result JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, operation_id)
  );
  CREATE TABLE note_events (
    owner_id TEXT NOT NULL REFERENCES owners(id),
    cursor BIGINT NOT NULL,
    epoch INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    note_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    content TEXT,
    PRIMARY KEY (owner_id, cursor)
  );
`

function fingerprint(mutation: Mutation) {
  return createHash('sha256').update(JSON.stringify({
    epoch: mutation.epoch,
    noteId: mutation.noteId,
    expectedRevision: mutation.expectedRevision,
    kind: mutation.kind,
    content: mutation.content ?? null,
  })).digest('hex')
}

export async function applyMutation(
  pool: Pool,
  ownerId: string,
  mutation: Mutation,
  options?: {
    beforeCommit?: (result: MutationResult) => void | Promise<void>
    afterCommit?: (result: MutationResult) => void | Promise<void>
  },
): Promise<MutationResult> {
  if (mutation.kind === 'upsert' && typeof mutation.content !== 'string') {
    throw new SyncError('INVALID_MUTATION')
  }

  const client = await pool.connect()
  let result: MutationResult
  try {
    await client.query('BEGIN')
    const owner = await client.query<{
      sync_epoch: number
      next_cursor: string
    }>('SELECT sync_epoch, next_cursor FROM owners WHERE id = $1 FOR UPDATE', [ownerId])
    if (!owner.rowCount) throw new SyncError('OWNER_NOT_FOUND')
    if (owner.rows[0].sync_epoch !== mutation.epoch) throw new SyncError('STALE_EPOCH')

    const payloadFingerprint = fingerprint(mutation)
    const receipt = await client.query<{
      fingerprint: string
      result: MutationResult
    }>('SELECT fingerprint, result FROM operation_receipts WHERE owner_id = $1 AND operation_id = $2', [ownerId, mutation.operationId])
    if (receipt.rowCount) {
      if (receipt.rows[0].fingerprint !== payloadFingerprint) {
        throw new SyncError('OPERATION_CONFLICT')
      }
      result = { ...receipt.rows[0].result, duplicate: true }
      await client.query('COMMIT')
      return result
    }

    const existing = await client.query<{
      revision: number
      deleted: boolean
    }>('SELECT revision, deleted FROM notes WHERE owner_id = $1 AND id = $2 FOR UPDATE', [ownerId, mutation.noteId])
    const note = existing.rows[0]
    if (note?.deleted || (!note && mutation.kind === 'delete')) {
      throw new SyncError('NOTE_DELETED')
    }
    const currentRevision = note?.revision ?? 0
    if (currentRevision !== mutation.expectedRevision) {
      throw new SyncError('STALE_REVISION')
    }

    const revision = currentRevision + 1
    const content = mutation.kind === 'upsert' ? mutation.content! : null
    if (note) {
      await client.query(
        'UPDATE notes SET revision = $3, content = $4, deleted = $5 WHERE owner_id = $1 AND id = $2',
        [ownerId, mutation.noteId, revision, content, mutation.kind === 'delete'],
      )
    } else {
      await client.query(
        'INSERT INTO notes (owner_id, id, revision, content, deleted) VALUES ($1, $2, $3, $4, FALSE)',
        [ownerId, mutation.noteId, revision, content],
      )
    }

    const cursor = Number(owner.rows[0].next_cursor)
    await client.query('UPDATE owners SET next_cursor = $2 WHERE id = $1', [ownerId, cursor + 1])
    await client.query(
      `INSERT INTO note_events
        (owner_id, cursor, epoch, operation_id, note_id, revision, kind, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ownerId, cursor, mutation.epoch, mutation.operationId, mutation.noteId, revision, mutation.kind, content],
    )
    result = {
      epoch: mutation.epoch,
      cursor,
      revision,
      noteId: mutation.noteId,
      kind: mutation.kind,
      duplicate: false,
    }
    await client.query(
      'INSERT INTO operation_receipts (owner_id, operation_id, fingerprint, result) VALUES ($1, $2, $3, $4)',
      [ownerId, mutation.operationId, payloadFingerprint, JSON.stringify(result)],
    )
    await options?.beforeCommit?.(result)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  await options?.afterCommit?.(result)
  return result
}

export async function getChanges(
  pool: Pool,
  ownerId: string,
  epoch: number,
  afterCursor: number,
): Promise<NoteEvent[]> {
  const owner = await pool.query<{ sync_epoch: number }>(
    'SELECT sync_epoch FROM owners WHERE id = $1',
    [ownerId],
  )
  if (!owner.rowCount) throw new SyncError('OWNER_NOT_FOUND')
  if (owner.rows[0].sync_epoch !== epoch) throw new SyncError('STALE_EPOCH')

  const events = await pool.query<{
    epoch: number
    cursor: string
    operation_id: string
    note_id: string
    revision: number
    kind: 'upsert' | 'delete'
    content: string | null
  }>(
    `SELECT epoch, cursor, operation_id, note_id, revision, kind, content
     FROM note_events
     WHERE owner_id = $1 AND epoch = $2 AND cursor > $3
     ORDER BY cursor ASC
     LIMIT 1000`,
    [ownerId, epoch, afterCursor],
  )
  return events.rows.map((event) => ({
    epoch: event.epoch,
    cursor: Number(event.cursor),
    operationId: event.operation_id,
    noteId: event.note_id,
    revision: event.revision,
    kind: event.kind,
    content: event.content,
  }))
}

export async function bootstrap(
  pool: Pool,
  ownerId: string,
  options?: { beforeNotes?: () => void | Promise<void> },
): Promise<Snapshot> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const owner = await client.query<{ sync_epoch: number; next_cursor: string }>(
      'SELECT sync_epoch, next_cursor FROM owners WHERE id = $1',
      [ownerId],
    )
    if (!owner.rowCount) throw new SyncError('OWNER_NOT_FOUND')
    await options?.beforeNotes?.()
    const notes = await client.query<{ id: string; revision: number; content: string }>(
      'SELECT id, revision, content FROM notes WHERE owner_id = $1 AND NOT deleted ORDER BY id',
      [ownerId],
    )
    await client.query('COMMIT')
    return {
      epoch: owner.rows[0].sync_epoch,
      cursor: Number(owner.rows[0].next_cursor) - 1,
      notes: notes.rows,
    }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
