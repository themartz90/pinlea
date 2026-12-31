import { compareManual, searchTerms, singlePreviewUrl, type Note, type NoteQuery } from '@openkeep/contracts'
import { Dexie } from 'dexie'
import type { AccountDatabase } from './local'

export type LocalSummary = Omit<Note, 'document' | 'checklist' | 'drawing' | 'extractedText'> & {
  section: string; createdOrder: number; modifiedOrder: number; tokens: string[]
  localEpoch?: number | string
  localWriteId?: string
  previewTruncated?: boolean
  previewUrl?: string | null
  drawingPreviewId?: string | null
  checklistTotal: number; checklistChecked: number; hasUrl: boolean; hasDrawing: boolean; hasReminder: boolean
}

export function summarize(note: Note, hasReminder = note.hasReminder ?? false): LocalSummary {
  const { document, checklist, drawing, extractedText, ...summary } = note
  return { ...summary, previewUrl: note.type === 'text' ? singlePreviewUrl(note.plainText, true) : null, plainText: note.plainText.slice(0, 1200), previewTruncated: note.plainText.length > 1200,
    section: `${note.trashed ? 'trashed' : note.archived ? 'archived' : 'active'}:${note.pinned ? 'pinned' : 'other'}`,
    createdOrder: -Date.parse(note.createdAt), modifiedOrder: -Date.parse(note.updatedAt),
    tokens: searchTerms(`${note.title} ${note.plainText} ${extractedText}`),
    checklistTotal: checklist?.length ?? 0, checklistChecked: checklist?.filter((item) => item.checked).length ?? 0,
    hasDrawing: Boolean(drawing), drawingPreviewId: drawing?.previewAttachmentId ?? null, hasReminder,
    hasUrl: /https?:\/\/|mailto:/i.test(`${note.title} ${note.plainText}`) || /"href"\s*:\s*"(?:https?:\/\/|mailto:)/i.test(JSON.stringify(document)) }
}

export function summaryAfterChanges(note: Note, changes: object, hasReminder?: boolean) {
  const updated = structuredClone(note)
  for (const [path, value] of Object.entries(changes)) Dexie.setByKeyPath(updated, path, value)
  return summarize(updated, updated.hasReminder ?? hasReminder)
}

const summaryBatchSize = 512
const orderFields = {
  manual: ['rank', 'createdAt', 'id'],
  created: ['createdOrder', 'id'],
  modified: ['modifiedOrder', 'id']
} as const

export async function querySummaries(db: AccountDatabase, query: NoteQuery, limit = 100) {
  const terms = searchTerms(query.q ?? '')
  const matches = (note: LocalSummary) => (!query.labelId || note.labelIds.includes(query.labelId)) && (!query.color || note.color === query.color)
    && (!query.type || note.type === query.type) && terms.every((term) => note.tokens.includes(term))
    && (query.url === undefined || note.hasUrl === query.url) && (query.reminder === undefined || note.hasReminder === query.reminder)
    && (!query.media || (query.media === 'audio' ? Boolean(note.audioAttachmentId) : query.media === 'drawing' ? note.hasDrawing
      : query.media === 'image' ? note.attachmentIds.some((id) => id !== note.audioAttachmentId) : Boolean(note.attachmentIds.length || note.audioAttachmentId || note.hasDrawing)))
  if (terms.length) {
    const counts = await Promise.all(terms.map(async (term) => ({ term, count: await db.summaries.where('tokens').equals(term).count() })))
    const rarest = counts.sort((a, b) => a.count - b.count)[0]!
    if (rarest.count < 1000) {
      const ids = await db.summaries.where('tokens').equals(rarest.term).primaryKeys()
      const rows = (await db.summaries.bulkGet(ids)).filter((note): note is LocalSummary => Boolean(note && note.section.startsWith(`${query.state ?? 'active'}:`) && matches(note)))
      rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (query.sort === 'manual' ? compareManual(a, b)
        : (query.sort === 'created' ? a.createdOrder - b.createdOrder : a.modifiedOrder - b.modifiedOrder) || a.id.localeCompare(b.id)))
      return { notes: rows.slice(0, limit), hasMore: rows.length > limit }
    }
  }
  // A Dexie filter walks the index one row at a time, blocking saves while
  // it scans the board. Read bounded batches and apply the predicate here.
  const fields = orderFields[query.sort ?? 'modified']
  const index = `[section+${fields.join('+')}]`
  const result: LocalSummary[] = []
  for (const pinned of ['pinned', 'other']) {
    const section = `${query.state ?? 'active'}:${pinned}`
    let after: (string | number)[] = [section, -Infinity]
    let size = Math.min(summaryBatchSize, limit + 1 - result.length)
    while (true) {
      const rows = await db.summaries.where(index).between(after, [section, Infinity], false).limit(size).toArray()
      for (const note of rows) {
        if (!matches(note)) continue
        if (result.length === limit) return { notes: result, hasMore: true }
        result.push(note)
      }
      const last = rows.at(-1)
      if (!last || rows.length < size) break
      // Include the tie-breaker so equal ranks and timestamps stay on the page.
      after = [section, ...fields.map(field => last[field])]
      size = summaryBatchSize
    }
  }
  return { notes: result, hasMore: false }
}
