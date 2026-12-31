import { afterEach, expect, it, vi } from 'vitest'
import { emptyDocument, markdownToContent } from '@openkeep/content'
import { AutomaticSave, automaticInput, type AutomaticValues } from './automaticSave'
import type { AccountDatabase, LocalDraft, LocalNote } from './local'
afterEach(() => vi.unstubAllGlobals())
const values = (title: string): AutomaticValues => ({ type: 'text', title, sourceMode: true, sourceDraft: '', richDocument: emptyDocument(), items: [], color: 'neutral', background: null, labelIds: [], attachmentIds: [], drawing: null, drawingPreviewSource: '', audioAttachmentId: null })
function fixture() {
  vi.stubGlobal('navigator', { locks: undefined })
  const rows = new Map<string, LocalDraft>()
  const base: LocalNote = { id: crypto.randomUUID(), title: '', document: emptyDocument(), plainText: '', type: 'text', checklist: null, color: 'neutral', background: null, labelIds: [], attachmentIds: [], drawing: null, audioAttachmentId: null, extractedText: '', pinned: false, archived: false, trashed: false, revision: 1, rank: 0, createdAt: '2026-11-18T00:00:00Z', updatedAt: '2026-11-18T00:00:00Z' }
  const db = { accountId: 'test', transaction: async (_mode: string, _tables: unknown, callback: () => Promise<unknown>) => callback(),
    meta: { get: async () => ({ epoch: 'epoch' }) }, conflicts: { get: async () => undefined }, notes: { get: async () => base },
    drafts: { get: async (key: string) => rows.get(key), put: async (row: LocalDraft) => { rows.set(row.key, row) }, delete: async (key: string) => { rows.delete(key) }, update: async () => 1 } } as unknown as AccountDatabase
  const persistence = { ownBase: async (note: LocalNote) => note, create: vi.fn(async () => base), save: vi.fn(async () => base) }
  return { db, base, rows, persistence }
}
it('counts title characters like the API and leaves the original draft intact', () => {
  const title = '📌'.repeat(1000)
  expect(automaticInput(values(title), null).input.title).toBe(title)
  const long = values(title + 'x')
  expect(() => automaticInput(long, null)).toThrow('Shorten the title')
  expect(long.title).toBe(title + 'x')
})

it('creates a body-only rich capture once, while an empty styled capture creates nothing', async () => {
  const f = fixture()
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, kind: 'capture', timestamp: () => f.base.createdAt })
  session.offer({ ...values(''), sourceMode: false, color: 'lemon', pinned: true })
  await session.flush()
  expect(f.persistence.create).not.toHaveBeenCalled()
  session.offer({ ...values(''), sourceMode: false, richDocument: markdownToContent('**One word**'), color: 'lemon', pinned: true })
  expect((await session.flush()).error).toBe('')
  expect(f.persistence.create).toHaveBeenCalledTimes(1)
  expect(f.persistence.create.mock.calls[0]).toBeDefined()
  session.dispose()
})
it('keeps the draft and its save on the same base when the first server receipt arrives between them', async () => {
  const f = fixture()
  const pending = { ...f.base, revision: 0, localWriteId: 'original', localEpoch: 1 }
  const acknowledged = { ...pending, revision: 1 }
  let current = pending
  const save = vi.fn(async (base: LocalNote) => {
    if (base.revision !== [...f.rows.values()][0]?.baseNote?.revision) throw new Error('Different editing bases')
    return { ...current, attachmentIds: ['image'] }
  })
  const persistence = { ...f.persistence, ownBase: async () => current, save }
  const session = new AutomaticSave({ db: f.db, persistence, noteId: pending.id, base: pending, kind: 'editor', timestamp: () => pending.createdAt })
  f.db.conflicts.get = vi.fn(async () => {
    current = acknowledged
    await session.refreshBase()
    return undefined
  }) as unknown as typeof f.db.conflicts.get
  session.offer({ ...values(''), attachmentIds: ['image'] })
  const result = await session.flush()
  expect(result.error).toBe('')
  expect(save).toHaveBeenCalledTimes(1)
  expect(result.base).toMatchObject({ revision: 1, attachmentIds: ['image'] })
  session.dispose()
})

it('creates an attachment-only capture without requiring title or text', async () => {
  const f = fixture()
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, kind: 'capture', timestamp: () => f.base.createdAt })
  session.offer({ ...values(''), attachmentIds: ['finalized-image'] })
  await session.flush()
  expect(f.persistence.create).toHaveBeenCalledTimes(1)
  session.dispose()
})
it('does not report a later failed local write durable because an older write succeeded', async () => {
  const f = fixture(); let release!: () => void; let entered!: () => void
  const waiting = new Promise<void>((resolve) => { entered = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  f.persistence.create.mockImplementationOnce(async () => { entered(); await held; return f.base })
  const put = f.db.drafts.put.bind(f.db.drafts)
  f.db.drafts.put = vi.fn(async (row: LocalDraft) => { if (row.values.title === 'Second') throw new DOMException('Storage full', 'QuotaExceededError'); return put(row) }) as unknown as typeof f.db.drafts.put
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, kind: 'capture', timestamp: () => f.base.createdAt })
  session.offer(values('First')); await waiting
  session.offer(values('Second')); release()
  const result = await session.flush()
  expect(result.durable).toBe(false); expect(result.error).toContain('Storage full')
  session.dispose()
})
it('uses the capture collision contract for a recovered proposal instead of adopting an existing note as its own edit', async () => {
  const f = fixture()
  const recovered: LocalDraft = { key: 'capture', token: 'original', accountId: f.db.accountId, noteId: f.base.id, baseNote: null, epoch: 'epoch', queuedAt: f.base.createdAt, updatedAt: f.base.createdAt, values: values('Second proposal') }
  f.rows.set(recovered.key, recovered)
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, recovered, kind: 'capture', timestamp: () => f.base.createdAt })
  session.offer(values('Second proposal')); await session.flush()
  expect(f.persistence.create).toHaveBeenCalledTimes(1)
  expect(f.persistence.save).not.toHaveBeenCalled()
  session.dispose()
})

it.each(['consumed', 'replaced'])('does not replay a %s journal snapshot during startup resume', async (state) => {
  const f = fixture()
  const recovered: LocalDraft = { key: 'capture', token: 'original', accountId: f.db.accountId, noteId: f.base.id, baseNote: null, epoch: 'epoch', queuedAt: f.base.createdAt, updatedAt: f.base.createdAt, values: values('Stale proposal') }
  if (state === 'replaced') f.rows.set(recovered.key, { ...recovered, token: 'newer', values: values('Newer proposal') })
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, recovered, kind: 'capture', resumeOnly: true, timestamp: () => f.base.createdAt })
  session.offer(values('Stale proposal')); await session.flush()
  expect(f.persistence.create).not.toHaveBeenCalled()
  expect(f.persistence.save).not.toHaveBeenCalled()
  expect(f.rows.get(recovered.key)?.token).toBe(state === 'replaced' ? 'newer' : undefined)
  session.dispose()
})

it('finishes a failed browser lock request without claiming durability and retries the same edit', async () => {
  const f = fixture()
  vi.stubGlobal('navigator', { locks: { request: vi.fn().mockRejectedValue(new Error('Lock unavailable')) } })
  const session = new AutomaticSave({ db: f.db, persistence: f.persistence, noteId: f.base.id, base: null, kind: 'capture', timestamp: () => f.base.createdAt })
  session.offer(values('Keep this edit'))
  expect(await session.flush()).toMatchObject({ durable: false, error: expect.stringContaining('retry') })
  expect(f.persistence.create).not.toHaveBeenCalled()
  vi.stubGlobal('navigator', { locks: undefined })
  session.retry()
  expect(await session.flush()).toMatchObject({ durable: true, error: '' })
  expect(f.persistence.create).toHaveBeenCalledOnce()
  session.dispose()
})
