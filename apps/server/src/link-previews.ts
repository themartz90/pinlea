import type { Kysely, Transaction } from 'kysely'
import type { Database } from '@openkeep/db'
import { singlePreviewUrl, type LinkPreview } from '@openkeep/contracts'
import { Problem } from './problem'
import { requireOperationLineage, type MutationSyncOptions } from './sync'
import { fetchLinkPreview } from './preview-fetch'

type Db = Kysely<Database> | Transaction<Database>
async function context(db: Db, ownerId: string, noteId: string) {
  const note = await db.selectFrom('notes').select(['plain_text', 'type', 'trashed_at']).where('owner_id', '=', ownerId).where('id', '=', noteId).executeTakeFirst()
  if (!note || note.trashed_at) throw new Problem(404, 'NOT_FOUND', 'Note not found.')
  const user = await db.selectFrom('users').select(['preferences', 'preferences_revision']).where('id', '=', ownerId).executeTakeFirstOrThrow()
  if (user.preferences.linkPreviews !== true) throw new Problem(403, 'PREVIEWS_DISABLED', 'Enable link previews in Settings first.')
  const url = note.type === 'text' ? singlePreviewUrl(note.plain_text) : null
  if (!url) throw new Problem(422, 'NO_PREVIEW_URL', 'This note does not contain a previewable web URL.')
  return { url, consentRevision: user.preferences_revision }
}
export async function readLinkPreview(db: Db, ownerId: string, noteId: string) {
  const current = await context(db, ownerId, noteId)
  const owner = await db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', ownerId).executeTakeFirstOrThrow()
  return await db.selectFrom('link_previews').selectAll().where('owner_id', '=', ownerId).where('note_id', '=', noteId).where('url', '=', current.url).where('epoch', '=', owner.sync_epoch).where('fetched_at', '>', new Date(Date.now() - 86400000)).executeTakeFirst() ?? null
}
export function presentPreview(row: NonNullable<Awaited<ReturnType<typeof readLinkPreview>>>): LinkPreview {
  return { url: row.url, title: row.title, description: row.description, domain: new URL(row.url).hostname, status: row.status,
    imageUrl: row.image ? `/api/v1/notes/${encodeURIComponent(row.note_id)}/link-preview/image` : null, fetchedAt: row.fetched_at.toISOString() }
}
export function createPreviewService(db: Kysely<Database>, fetcher = fetchLinkPreview) {
  let active = 0
  const owners = new Map<string, number>()
  return async function create(ownerId: string, noteId: string, options: MutationSyncOptions) {
    if (options.epoch === undefined) throw new Problem(428, 'EPOCH_REQUIRED', 'A current sync epoch is required.')
    const start = await db.transaction().execute(async trx => {
      const owner = await trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
      requireOperationLineage(owner, options)
      const current = await context(trx, ownerId, noteId)
      const cached = await readLinkPreview(trx, ownerId, noteId)
      return { ...current, epoch: owner.sync_epoch, cached }
    })
    if (start.cached && Date.now() - start.cached.fetched_at.getTime() < 86400000) return presentPreview(start.cached)
    if (active >= 4 || (owners.get(ownerId) ?? 0) >= 2) throw new Problem(429, 'PREVIEW_BUSY', 'Preview loading is busy. Try again shortly.', true)
    active++; owners.set(ownerId, (owners.get(ownerId) ?? 0) + 1)
    try {
      const result = await fetcher(start.url)
      return await db.transaction().execute(async trx => {
        const owner = await trx.selectFrom('owner_streams').selectAll().where('owner_id', '=', ownerId).forUpdate().executeTakeFirstOrThrow()
        requireOperationLineage(owner, { epoch: start.epoch, ...options })
        const current = await context(trx, ownerId, noteId)
        if (current.url !== start.url || current.consentRevision !== start.consentRevision) throw new Problem(409, 'PREVIEW_CHANGED', 'The note or preview setting changed while loading.')
        const published = await readLinkPreview(trx, ownerId, noteId)
        if (published && (published.status === 'ready' || result.status !== 'ready')) return presentPreview(published)
        const row = await trx.insertInto('link_previews').values({ owner_id: ownerId, note_id: noteId, epoch: start.epoch, url: start.url, ...result, fetched_at: new Date() })
          .onConflict(conflict => conflict.columns(['owner_id', 'note_id']).doUpdateSet({ epoch: start.epoch, url: start.url, ...result, fetched_at: new Date() })).returningAll().executeTakeFirstOrThrow()
        const excess = await trx.selectFrom('link_previews').select('note_id').where('owner_id', '=', ownerId).orderBy('fetched_at', 'desc').orderBy('note_id').offset(500).execute()
        if (excess.length) await trx.deleteFrom('link_previews').where('owner_id', '=', ownerId).where('note_id', 'in', excess.map(item => item.note_id)).execute()
        return presentPreview(row)
      })
    } finally { active--; const count = (owners.get(ownerId) ?? 1) - 1; if (count) owners.set(ownerId, count); else owners.delete(ownerId) }
  }
}
