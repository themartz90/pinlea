import { expect, test, type Page } from '@playwright/test'
import type * as Local from '../src/local'
import type * as Summaries from '../src/summaries'
import type { SyncManager } from '../src/sync'
import type { Note } from '@openkeep/contracts'
import type { ContentDocument } from '@openkeep/content'

declare global {
  interface Window { r3: { db: Local.AccountDatabase; manager: SyncManager; note: Note } }
}

async function harness(page: Page) {
  await page.route('**/r3-harness', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>R3 isolated persistence fixture</title>' }))
  await page.goto('/r3-harness')
  await page.evaluate(async () => {
    const localPath = '/src/local.ts'; const syncPath = '/src/sync.ts'
    const { AccountDatabase } = await import(localPath)
    const { SyncManager } = await import(syncPath)
    const db = new AccountDatabase(`r3-correction-${crypto.randomUUID()}`)
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    const note: Note = { id: crypto.randomUUID(), type: 'text', title: 'Base', plainText: 'Base',
      document: { version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Base' }] }] } } as Note['document'],
      checklist: null, revision: 1, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z',
      pinned: false, archived: false, trashed: false, rank: 1, labelIds: [], attachmentIds: [], color: 'neutral', background: null, drawing: null, audioAttachmentId: null, extractedText: '' }
    await db.transaction('rw', [db.notes, db.summaries, db.remoteNotes, db.meta], async () => {
      await db.notes.put(note); await db.remoteNotes.put(note)
      await db.meta.put({ key: 'sync', accountId: db.accountId, epoch: 1, cursor: 1, initialized: true })
    })
    window.r3 = { db, manager: new SyncManager(db), note }
  })
}

test('a live board notices changes on either side of a full page of pinned notes', async ({ page }) => {
  await harness(page)
  await page.evaluate(async () => {
    const localPath = '/src/local.ts'
    const path = '/src/summaries.ts'
    const { AccountDatabase }: typeof Local = await import(localPath)
    const { querySummaries }: typeof Summaries = await import(path)
    const { db, note } = window.r3
    await db.transaction('rw', [db.notes, db.summaries], () => db.notes.bulkPut([
      { ...note, id: 'first', title: 'First', rank: 2, pinned: true },
      { ...note, id: 'second', title: 'Second', rank: 3, pinned: true }
    ]))
    const subscription = AccountDatabase.liveQuery(() => querySummaries(db, { sort: 'manual' }, 1))
      .subscribe(({ notes, hasMore }) => { document.body.textContent = `${notes[0]?.title} / ${hasMore ? 'more' : 'end'}` })
    window.addEventListener('pagehide', () => subscription.unsubscribe(), { once: true })
  })
  const setArchived = (id: string, archived = true) => page.evaluate(async ({ id, archived }) => {
    const { db, note } = window.r3
    await db.transaction('rw', [db.notes, db.summaries], () => db.notes.update(id === 'base' ? note.id : id, { archived }))
  }, { id, archived })
  const board = page.locator('body')
  await expect(board).toHaveText('First / more')
  await setArchived('first')
  await expect(board).toHaveText('Second / more')
  await setArchived('base')
  await expect(board).toHaveText('Second / end')
  await setArchived('base', false)
  await expect(board).toHaveText('Second / more')
  await setArchived('second')
  await expect(board).toHaveText('Base / end')
})

test('reads the board in batches and paginates across the pinned boundary', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const path = '/src/summaries.ts'
    const { querySummaries }: typeof Summaries = await import(path)
    const { db, note } = window.r3
    await db.transaction('rw', [db.notes, db.summaries], () => db.notes.bulkPut([1, 2, 3, 4].map(rank => ({
      ...note, id: crypto.randomUUID(), rank, pinned: true, title: `Pinned ${rank}`,
      hasReminder: rank === 2, plainText: rank === 3 ? 'https://example.test/' : 'Text'
    }))))
    const read = async (limit: number, filters = {}) => {
      const { notes, hasMore } = await querySummaries(db, { sort: 'manual', ...filters }, limit)
      return { titles: notes.map(row => row.title), hasMore }
    }
    // Per-row cursor callbacks keep a read transaction open and block the next save.
    const open = IDBIndex.prototype.openCursor
    let cursors = 0
    IDBIndex.prototype.openCursor = function (...args) {
      if (this.objectStore.name === 'summaries') cursors++
      return open.apply(this, args)
    }
    try {
      const first = await read(3)
      const boundary = await read(4)
      const all = await read(5)
      const filtered = await read(3, { reminder: false, url: false })
      return { first, boundary, all, filtered, cursors }
    } finally { IDBIndex.prototype.openCursor = open }
  })
  const pinned = ['Pinned 1', 'Pinned 2', 'Pinned 3', 'Pinned 4']
  expect(result.first).toEqual({ titles: pinned.slice(0, 3), hasMore: true })
  expect(result.boundary).toEqual({ titles: pinned, hasMore: true })
  expect(result.all).toEqual({ titles: [...pinned, 'Base'], hasMore: false })
  expect(result.filtered).toEqual({ titles: ['Pinned 1', 'Pinned 4', 'Base'], hasMore: false })
  expect(result.cursors).toBe(0)
})

test('sparse filters cross batches without losing tied ranks and dates in any sort order', async ({ page }) => {
  await harness(page)
  const pages = await page.evaluate(async () => {
    const path = '/src/summaries.ts'
    const { querySummaries, summarize }: typeof Summaries = await import(path)
    const { db, note } = window.r3
    await db.summaries.bulkPut(Array.from({ length: 1100 }, (_, index) => summarize({
      ...note, id: String(index).padStart(4, '0'), title: `Row ${index}`, pinned: index < 1060,
      color: [3, 517, 1059, 1080].includes(index) ? 'mint' : 'neutral'
    })))
    const results = []
    for (const sort of ['manual', 'created', 'modified'] as const) {
      for (const limit of [2, 4]) {
        const { notes, hasMore } = await querySummaries(db, { color: 'mint', sort, q: 'Base' }, limit)
        results.push({ titles: notes.map(row => row.title), hasMore })
      }
    }
    return results
  })
  expect(pages).toEqual(Array(3).fill([
    { titles: ['Row 3', 'Row 517'], hasMore: true },
    { titles: ['Row 3', 'Row 517', 'Row 1059', 'Row 1080'], hasMore: false }
  ]).flat())
})

for (const mismatch of ['restored account', 'legacy restored epoch', 'different local writer'] as const) {
  test(`preserves an independent edit to a pre-bootstrap capture: ${mismatch}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async mismatch => {
      const { db, manager } = window.r3
      await db.meta.delete('sync')
      const key = crypto.randomUUID()
      const note = await manager.capture({ id: key, type: 'text', title: 'Initial capture' }, key)
      const original = await db.outbox.get(key)
      const epoch = mismatch === 'restored account' ? crypto.randomUUID() : mismatch === 'legacy restored epoch' ? 2 : 1
      await db.meta.put({ key: 'sync', accountId: db.accountId, epoch, cursor: 0, initialized: true })
      const editor = { ...note, localEpoch: 1, localWriteId: mismatch === 'different local writer' ? crypto.randomUUID() : key }
      let rejected = false
      try { await manager.save(editor, { title: 'Independent edit' }, crypto.randomUUID()) } catch { rejected = true }
      return { rejected, original, queue: await db.outbox.toArray(), current: (await db.notes.get(key))?.title,
        preserved: (await db.drafts.toArray()).map(draft => draft.values.title) }
    }, mismatch)
    expect(result.rejected).toBe(true)
    expect(result.queue).toEqual([result.original])
    expect(result.current).toBe('Initial capture')
    expect(result.preserved).toEqual(['Independent edit'])
  })
}

test('a closed capture does not force another note out of its typing delay', async ({ page }) => {
  await page.clock.install()
  await harness(page)
  await page.clock.pauseAt(new Date(Date.now() + 30_000))
  const state = await page.evaluate(async () => {
    const { db, manager } = window.r3
    const active = await manager.capture({ type: 'text', title: 'Typing' }, crypto.randomUUID(), undefined, undefined, false, true)
    const closed = await manager.capture({ type: 'text', title: 'Done' }, crypto.randomUUID(), undefined, undefined, false, true)
    const sent: string[] = []
    window.fetch = async (_, options) => {
      const { title } = JSON.parse(String(options?.body))
      sent.push(title)
      return new Response(JSON.stringify({ ...(title === 'Done' ? closed : active), revision: 1, epoch: 1, cursor: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush(closed.localWriteId)
    const pending = await db.outbox.toArray()
    await manager.stop()
    return { sent, pending: pending.length, stillTyping: pending[0]?.operationId === active.localWriteId && !pending[0]?.dispatched }
  })
  expect(state).toEqual({ sent: ['Done'], pending: 1, stillTyping: true })
})

test('uses the first capture receipt that arrives after journaling an edit but before queueing it', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager } = window.r3
    await db.meta.delete('sync')
    const capture = await manager.capture({ type: 'text', title: 'First capture' }, crypto.randomUUID())
    const receipt = { key: 'automatic:first', token: crypto.randomUUID(), epoch: capture.localEpoch }
    const input = { attachmentIds: ['uploaded-image'] }
    await db.drafts.put({ ...receipt, accountId: db.accountId, noteId: capture.id, baseNote: capture, values: input, updatedAt: capture.updatedAt })
    await db.meta.put({ key: 'sync', accountId: db.accountId, epoch: 1, cursor: 0, initialized: true })
    window.fetch = async () => new Response(JSON.stringify({ ...capture, revision: 1, epoch: 1, cursor: 1 }), { headers: { 'openkeep-account-id': db.accountId } })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    const saved = await manager.save(capture, input, crypto.randomUUID(), receipt)
    return { epoch: saved.localEpoch, queue: await db.outbox.toArray(), drafts: await db.drafts.count() }
  })
  expect(result.epoch).toBe(1)
  expect(result.queue).toHaveLength(1)
  expect(result.queue[0]).toMatchObject({ kind: 'update', epoch: 1, baseRevision: 1, payload: { attachmentIds: ['uploaded-image'] } })
  expect(result.drafts).toBe(0)
})

for (const mismatch of ['restored account', 'legacy restore', 'restored draft', 'stale local receipt', 'different writer', 'different content'] as const) {
  test(`a pre-bootstrap receipt cannot adopt a changed base: ${mismatch}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async mismatch => {
      const { db, manager } = window.r3
      await db.meta.delete('sync')
      const capture = await manager.capture({ type: 'text', title: 'First capture' }, crypto.randomUUID())
      const epoch = mismatch === 'legacy restore' ? 2 : ['restored account', 'restored draft', 'stale local receipt'].includes(mismatch) ? crypto.randomUUID() : 1
      await db.meta.put({ key: 'sync', accountId: db.accountId, epoch, cursor: 1, initialized: true })
      await db.outbox.clear()
      await db.transaction('rw', [db.notes, db.summaries], () => db.notes.put({ ...capture, revision: 1, localEpoch: mismatch === 'stale local receipt' ? 1 : epoch,
        localWriteId: mismatch === 'different writer' ? crypto.randomUUID() : capture.localWriteId,
        title: mismatch === 'different content' ? 'Other' : capture.title }))
      const base = await manager.ownEditingBase(capture)
      const receipt = mismatch === 'restored draft' ? { key: 'automatic:first', token: crypto.randomUUID(), epoch } : undefined
      if (receipt) await db.drafts.put({ ...receipt, accountId: db.accountId, noteId: capture.id, baseNote: capture, values: { title: 'My next edit' }, updatedAt: capture.updatedAt })
      let blocked = false
      try { await manager.save(base, { title: 'My next edit' }, crypto.randomUUID(), receipt) } catch { blocked = true }
      return { revision: base.revision, blocked, queued: await db.outbox.count(), drafts: await db.drafts.count() }
    }, mismatch)
    expect(result).toEqual({ revision: 0, blocked: true, queued: 0, drafts: 1 })
  })
}

for (const action of ['delete', 'rename'] as const) {
  test(`older replay and bootstrap preserve the acknowledged label ${action}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async action => {
      const { db, manager, note } = window.r3
      const label = { id: crypto.randomUUID(), name: 'Before', revision: 1, createdAt: note.createdAt, updatedAt: note.updatedAt }
      const assigned = { ...note, labelIds: [label.id] }
      const reply = (payload: unknown) => new Response(JSON.stringify(payload), { headers: { 'openkeep-account-id': db.accountId } })
      await db.labels.put(label)
      window.fetch = async () => reply({ ...label, name: 'After', revision: 2, epoch: 1, cursor: 9, noteRevisions: [] })
      if (action === 'delete') await manager.deleteLabel(label)
      else await manager.renameLabel(label, 'After')
      const read = async () => ({ label: (await db.labels.get(label.id))?.name ?? null, assigned: (await db.notes.get(note.id))?.labelIds.length })
      window.fetch = async () => reply({ events: [
        { cursor: 2, resourceType: 'label', kind: 'label.created', payload: label },
        { cursor: 3, resourceType: 'note', kind: 'note.updated', payload: assigned }
      ], nextCursor: 3, hasMore: false })
      await manager.catchUp()
      const replay = await read()
      db.close()
      await db.open()
      window.fetch = async () => reply({ notes: [assigned], labels: [label], epoch: 1, cursor: 4 })
      await manager.bootstrap()
      const snapshot = await read()
      window.fetch = async () => reply({ notes: [assigned], labels: [label], epoch: 2, cursor: 1 })
      await manager.bootstrap()
      return { replay, snapshot, restored: await read() }
    }, action)
    const expected = action === 'delete' ? { label: null, assigned: 0 } : { label: 'After', assigned: 1 }
    expect(result).toEqual({ replay: expected, snapshot: expected, restored: { label: 'Before', assigned: 1 } })
  })
}

test('a late note acknowledgement cannot reassign an already deleted label', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const label = { id: crypto.randomUUID(), name: 'Temporary', revision: 1, createdAt: note.createdAt, updatedAt: note.updatedAt }
    const assigned = { ...note, labelIds: [label.id] }
    await db.transaction('rw', [db.labels, db.notes, db.summaries, db.remoteNotes], async () => {
      await db.labels.put(label)
      await db.notes.put(assigned)
      await db.remoteNotes.put(assigned)
    })
    await manager.save(assigned, { title: 'Edited' }, crypto.randomUUID())
    await manager.flush()
    const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'openkeep-account-id': db.accountId } })
    let respond!: (value: Response) => void
    let dispatch!: () => void
    const sent = new Promise<void>(resolve => { dispatch = resolve })
    const delayed = new Promise<Response>(resolve => { respond = resolve })
    window.fetch = async (path) => {
      if (String(path).includes('/labels/')) return reply({ id: label.id, deleted: true, epoch: 1, cursor: 9, noteRevisions: [] })
      if (String(path).includes('/changes')) return reply({ events: [], nextCursor: 1, hasMore: false })
      dispatch()
      return delayed
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    const flushing = manager.flush()
    await sent
    await manager.deleteLabel(label)
    respond(reply({ ...assigned, title: 'Edited', revision: 2, epoch: 1, cursor: 7 }))
    await flushing
    return { local: (await db.notes.get(note.id))?.labelIds, remote: (await db.remoteNotes.get(note.id))?.labelIds, pending: await db.outbox.count() }
  })
  expect(result).toEqual({ local: [], remote: [], pending: 0 })
})

for (const kind of ['restore', 'purge'] as const) for (const remoteState of ['unchanged', 'stale', 'missing'] as const) {
  test(`round 3 bootstrap ${kind} against ${remoteState} trash`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async ({ kind, remoteState }) => {
      const { db, manager, note } = window.r3
      const trash = { ...note, trashed: true }
      await db.transaction('rw', [db.notes, db.summaries, db.remoteNotes], async () => { await db.notes.put(trash); await db.remoteNotes.put(trash) })
      await manager[kind](trash, crypto.randomUUID())
      window.fetch = async () => new Response(JSON.stringify({ epoch: 1, cursor: 2, notes: remoteState === 'missing' ? [] : [{ ...trash, revision: remoteState === 'stale' ? 2 : 1 }], labels: [], nextPage: null }), { headers: { 'openkeep-account-id': db.accountId } })
      await manager.bootstrap()
      const before = { pending: await db.outbox.count(), conflicts: await db.conflicts.count() }
      let sent = 0
      window.fetch = async (_path, init) => {
        if (init?.method !== 'GET') sent++
        return new Response(JSON.stringify(kind === 'purge' ? { id: note.id, deleted: true, revision: 2, epoch: 1, cursor: 3 } : { ...note, revision: 2, epoch: 1, cursor: 3 }), { headers: { 'openkeep-account-id': db.accountId } })
      }
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
      await manager.flush(); db.close(); await db.open()
      return { before, sent, pending: await db.outbox.count(), conflict: await db.conflicts.get(note.id), local: await db.notes.get(note.id) }
    }, { kind, remoteState })
    expect(result.before).toEqual(remoteState === 'unchanged' ? { pending: 1, conflicts: 0 } : { pending: 0, conflicts: 1 })
    expect(result.sent).toBe(remoteState === 'unchanged' ? 1 : 0)
    expect(result.pending).toBe(0)
    if (remoteState !== 'unchanged') expect(result.conflict?.local.trashed).toBe(kind === 'purge')
    else if (kind === 'purge') expect(result.local).toBeUndefined()
    else expect(result.local).toMatchObject({ trashed: false, revision: 2 })
  })
}

for (const scenario of ['lost-create-ack', 'rejected-head', 'uncertain-update'] as const) {
  test(`round 3 actual v7 migration ${scenario}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async (scenario) => {
      const { db: seed, note } = window.r3
      const localPath = '/src/local.ts'; const syncPath = '/src/sync.ts'
      const { AccountDatabase } = await import(localPath); const { SyncManager } = await import(syncPath)
      const Dexie = Object.getPrototypeOf(AccountDatabase.prototype).constructor
      const accountId = `${seed.accountId}-v7`
      const legacy = new Dexie(`openkeep-account-${accountId}`)
      legacy.version(7).stores({ notes: 'id, updatedAt, archived, trashed', remoteNotes: 'id', outbox: 'operationId, noteId, queuedAt, queueOrder, status', meta: 'key', conflicts: 'noteId', labels: 'id, name', drafts: 'key, noteId, updatedAt', summaries: 'id, section, *tokens, [section+rank+createdAt+id], [section+createdOrder+id], [section+modifiedOrder+id]', remoteTombstones: 'id' })
      await legacy.open()
      const create = scenario === 'lost-create-ack'
      const base = { ...note, revision: create ? 0 : 1 }
      const head = { accountId, epoch: 1, operationId: crypto.randomUUID(), noteId: note.id, kind: create ? 'create' : 'update', payload: create ? { id: note.id, type: 'text', title: 'Original create', content: { format: 'markdown', value: 'Original body  \n' } } : { title: scenario === 'rejected-head' ? 'x'.repeat(1001) : 'First edit' }, baseRevision: base.revision, queuedAt: note.updatedAt, queueOrder: 1, status: scenario === 'rejected-head' ? 'rejected' : 'pending', dispatched: true }
      const follower = { ...head, operationId: crypto.randomUUID(), kind: 'update', payload: { title: 'Later correction', content: { format: 'markdown', value: 'Exact later body  \n' } }, queueOrder: 2, status: 'pending', dispatched: false }
      await legacy.table('notes').put({ ...base, title: 'Later correction' })
      if (!create) await legacy.table('remoteNotes').put(note)
      await legacy.table('meta').put({ key: 'sync', accountId, epoch: 1, cursor: 1, initialized: true })
      await legacy.table('outbox').bulkPut([head, follower]); legacy.close()
      const db: Local.AccountDatabase = new AccountDatabase(accountId); await db.open(); const manager: SyncManager = new SyncManager(db)
      const migrated = await db.outbox.orderBy('queueOrder').toArray()
      const drafts = await db.drafts.toArray()
      const sent: Array<{ method: string; revision: string | null; key: string | null; body: string }> = []
      window.fetch = async (_path, init) => {
        if (!init?.method || init.method === 'GET') return new Response(JSON.stringify({ epoch: 1, cursor: 2, notes: [{ ...note, revision: create ? 1 : 2 }], labels: [], nextPage: null }), { headers: { 'openkeep-account-id': accountId } })
        const headers = new Headers(init.headers)
        sent.push({ method: init.method, revision: headers.get('if-match'), key: headers.get('idempotency-key'), body: String(init.body) })
        return new Response(JSON.stringify({ ...note, title: sent.length === 1 && scenario !== 'rejected-head' ? 'First edit' : 'Later correction', revision: create ? sent.length : sent.length + 1, epoch: 1, cursor: 3 + sent.length }), { headers: { 'openkeep-account-id': accountId } })
      }
      await manager.bootstrap()
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
      if (!create) {
        const recovery = drafts.find((draft) => draft.recoveryOperation?.operationId === follower.operationId)!
        await manager.saveRecoveryCopy(recovery.baseNote!, { title: 'Later correction', content: { format: 'markdown', value: recovery.values.sourceDraft } }, crypto.randomUUID(), recovery)
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
      }
      db.close(); await db.open()
      return { head, follower, migrated, drafts, sent, pending: await db.outbox.count(), local: await db.notes.get(note.id), remainingDrafts: await db.drafts.toArray() }
    }, scenario)
    if (scenario === 'lost-create-ack') {
      expect(result.migrated[0]).toEqual(result.head)
      expect(result.migrated[1]?.predecessorId).toBe(result.head.operationId)
      expect(result.sent).toHaveLength(2)
      expect(JSON.parse(result.sent[0]!.body)).toEqual(result.head.payload)
      expect(result.sent[0]!.key).toBe(result.head.operationId)
      expect(result.sent[1]!.revision).toBe('"1"')
      expect(result.local).toMatchObject({ title: 'Later correction', revision: 2 })
    } else {
      expect(result.migrated).toEqual(scenario === 'rejected-head' ? [] : [result.head])
      expect(result.drafts.find((draft) => draft.recoveryOperation?.operationId === result.follower.operationId)?.recoveryOperation).toEqual(result.follower)
      expect(result.drafts.some((draft) => draft.values.title === 'Later correction')).toBe(true)
      expect(result.drafts.some((draft) => draft.values.sourceDraft === 'Exact later body  \n')).toBe(true)
      if (scenario === 'rejected-head') expect(result.drafts.find((draft) => draft.recoveryOperation?.operationId === result.head.operationId)?.recoveryOperation).toEqual(result.head)
      else { expect(result.sent[0]!.key).toBe(result.head.operationId); expect(JSON.parse(result.sent[0]!.body)).toEqual(result.head.payload) }
    }
    expect(result.pending).toBe(0)
  })
}

test('round 3 rejected conversion correction releases genuine later edits as recoverable copies', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const raw = '- [ ] Original task  \n'
    await manager.convert(note, raw, crypto.randomUUID())
    const head = (await db.outbox.toArray())[0]!
    await db.outbox.update(head.operationId, { dispatched: true })
    const converted = (await db.notes.get(note.id))!
    await manager.save(converted, { title: 'Genuine later title', checklist: converted.checklist }, crypto.randomUUID())
    const successor = (await db.outbox.orderBy('queueOrder').toArray())[1]!
    window.fetch = async () => new Response(JSON.stringify({ code: 'INVALID_NOTE_CONTENT', message: 'Synthetic conversion rejection' }), { status: 422 })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    const recovery = (await db.drafts.toArray())[0]!
    await manager.convert(recovery.baseNote!, '- [x] Corrected task  \n', crypto.randomUUID(), recovery, { title: 'Corrected conversion' })
    const preserved = await db.drafts.toArray()
    await manager.capture({ type: 'text', title: 'Independent progress' }, crypto.randomUUID())
    window.fetch = async (_path, init) => {
      const payload = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ ...note, ...(payload.type ? { id: payload.id, title: payload.title } : { ...await db.notes.get(note.id) }), revision: 2, epoch: 1, cursor: 5 }), { headers: { 'openkeep-account-id': db.accountId } })
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    const later = preserved.find((draft) => draft.recoveryOperation?.operationId === successor.operationId)!
    await manager.saveRecoveryCopy(later.baseNote!, { title: later.values.title, checklist: later.values.items }, crypto.randomUUID(), later)
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
    db.close(); await db.open()
    return { raw, successor, preserved, pending: await db.outbox.count(), notes: await db.notes.toArray() }
  })
  expect(result.preserved.find((draft) => draft.recoveryOperation?.operationId === result.successor.operationId)?.recoveryOperation).toEqual(result.successor)
  expect(result.preserved.some((draft) => draft.values.title === 'Genuine later title')).toBe(true)
  expect(result.preserved.some((draft) => draft.values.sourceDraft === result.raw)).toBe(true)
  expect(result.pending).toBe(0)
  expect(result.notes.some((note) => note.title === 'Independent progress')).toBe(true)
  expect(result.notes.some((note) => note.title === 'Genuine later title')).toBe(true)
})

test('round 3 recovery copy atomically consumes only its owned token', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const path = '/src/queueRecovery.ts'; const { queueRecoveryDraft } = await import(path)
    const recovery = queueRecoveryDraft({ accountId: db.accountId, epoch: 1, operationId: crypto.randomUUID(), noteId: note.id, kind: 'update', payload: { title: 'Recovered' }, baseRevision: 1, queuedAt: note.updatedAt, queueOrder: 1, status: 'pending' }, note, 'Review the preserved edit.')
    await db.drafts.put(recovery)
    const outcomes = await Promise.allSettled([manager.saveRecoveryCopy(note, { title: 'Recovered copy A' }, crypto.randomUUID(), recovery), manager.saveRecoveryCopy(note, { title: 'Recovered copy B' }, crypto.randomUUID(), recovery)])
    return { accepted: outcomes.filter((value) => value.status === 'fulfilled').length, pending: await db.outbox.count(), drafts: await db.drafts.count() }
  })
  expect(result).toEqual({ accepted: 1, pending: 1, drafts: 0 })
})

test('round 4 explicit recovery copy starts a fresh intent and freezes its retry', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const path = '/src/queueRecovery.ts'; const { queueRecoveryDraft } = await import(path)
    const oldTimestamp = new Date(Date.now() - 40 * 86400_000).toISOString()
    const original = { accountId: db.accountId, epoch: 1, operationId: crypto.randomUUID(), noteId: note.id, kind: 'update' as const, payload: { title: 'Aged request' }, baseRevision: 1, queuedAt: oldTimestamp, queueOrder: 1, status: 'pending' as const, dispatched: true }
    const recovery = queueRecoveryDraft(original, note, 'Review the old request.')
    await db.drafts.put(recovery); await db.outbox.put(original)
    const decidedAt = Date.now()
    await manager.saveRecoveryCopy(note, { title: 'Fresh copy decision' }, crypto.randomUUID(), recovery)
    const copy = (await db.outbox.toArray()).find((row) => row.kind === 'create')!
    const retainedOriginal = await db.outbox.get(original.operationId)
    // Simulate a transport failure after dispatch. Retrying must retain the envelope.
    const attempts: Array<{ key: string | null; time: string | null; body: string }> = []
    window.fetch = async (_path, init) => {
      const headers = new Headers(init?.headers)
      attempts.push({ key: headers.get('idempotency-key'), time: headers.get('operation-queued-at'), body: String(init?.body) })
      throw new TypeError('Synthetic lost acknowledgement')
    }
    await db.outbox.delete(original.operationId)
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush(); db.close(); await db.open(); await manager.flush()
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    return { decidedAt, copy, attempts, original: retainedOriginal, expectedOriginal: original }
  })
  expect(Date.parse(result.copy.queuedAt)).toBeGreaterThanOrEqual(result.decidedAt)
  expect(result.attempts).toHaveLength(2)
  expect(result.attempts[1]).toEqual(result.attempts[0])
  expect(result.attempts[0]?.time).toBe(result.copy.queuedAt)
  expect(result.original).toEqual(result.expectedOriginal)
})

for (const raw of ['- [ ] Original task', '  ### Unsupported heading\r\n<div>literal HTML</div>\n\n- [x] Task  \n']) {
  test(`round 4 raw conversion source copies literally: ${raw.startsWith('-') ? 'task' : 'unsupported formatting'}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async (raw) => {
      const { db, manager, note } = window.r3
      const path = '/src/queueRecovery.ts'; const { queueRecoveryDraft } = await import(path)
      const recovery = queueRecoveryDraft({ accountId: db.accountId, epoch: 1, operationId: crypto.randomUUID(), noteId: note.id, kind: 'convert', payload: { source: raw }, baseRevision: 1, queuedAt: note.updatedAt, queueOrder: 1, status: 'rejected', dispatched: true }, note, 'Original raw conversion.')
      await db.drafts.put(recovery)
      await manager.saveRecoveryCopy(note, { title: 'Literal source' }, crypto.randomUUID(), recovery, { kind: 'literal-source', source: raw })
      const copy = (await db.notes.toArray()).find((row) => row.id !== note.id)!
      return { copy, original: await db.notes.get(note.id), drafts: await db.drafts.count() }
    }, raw)
    expect(result.copy.type).toBe('text')
    expect((result.copy.document as ContentDocument).document.content?.[0]).toMatchObject({ type: 'codeBlock', content: [{ type: 'text', text: raw }] })
    expect(result.original?.title).toBe('Base')
    expect(result.drafts).toBe(0)
  })
}

for (const status of ['pending', 'rejected'] as const) {
  test(`preserves an old-lineage draft beside a ${status} current-lineage edit`, async ({ page }) => {
    await harness(page)
    const state = await page.evaluate(async (status) => {
      const { db, manager, note } = window.r3
      const epoch = crypto.randomUUID()
      await db.meta.update('sync', { epoch })
      await manager.save(note, { title: 'Legitimate new-lineage edit' }, crypto.randomUUID())
      const tail = (await db.outbox.toArray())[0]!
      if (status === 'rejected') await db.outbox.update(tail.operationId, { status, dispatched: true })
      const receipt = { key: 'old-lineage-editor', token: crypto.randomUUID(), epoch: 1 }
      await db.drafts.put({ ...receipt, accountId: db.accountId, noteId: note.id, baseNote: note, values: { title: 'Old independent edit' }, updatedAt: note.updatedAt })
      let blocked = false
      try { await manager.save(note, { title: 'Old independent edit' }, crypto.randomUUID(), receipt) } catch { blocked = true }
      db.close(); await db.open()
      return { blocked, drafts: await db.drafts.toArray(), operations: await db.outbox.toArray(), local: await db.notes.get(note.id), epoch }
    }, status)
    expect(state.blocked).toBe(true)
    expect(state.drafts).toHaveLength(1)
    expect(state.operations).toHaveLength(1)
    expect(state.operations[0]).toMatchObject({ epoch: state.epoch, payload: { title: 'Legitimate new-lineage edit' } })
    expect(state.local?.title).toBe('Legitimate new-lineage edit')
  })
}

test('keeps independent offline editors separate while a genuine follow-on edit coalesces safely', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    await manager.save(note, { title: 'First editor', color: 'mint' }, crypto.randomUUID())
    let blocked = false
    try { await manager.save(note, { title: 'Independent second editor' }, crypto.randomUUID()) } catch { blocked = true }
    const independent = await db.drafts.toArray()
    const current = (await db.notes.get(note.id))!
    await manager.save(current, { title: 'Follow-on edit' }, crypto.randomUUID())
    const merged = await db.outbox.toArray()
    await db.outbox.update(merged[0]!.operationId, { dispatched: true })
    const frozen = JSON.stringify((await db.outbox.toArray())[0])
    await manager.save((await db.notes.get(note.id))!, { title: 'After dispatch' }, crypto.randomUUID())
    return { blocked, independent, merged, frozen, after: await db.outbox.orderBy('queueOrder').toArray() }
  })
  expect(state.blocked).toBe(true)
  expect(state.independent).toHaveLength(1)
  expect(state.merged).toHaveLength(1)
  expect(state.merged[0]!.payload).toMatchObject({ title: 'Follow-on edit', color: 'mint' })
  expect(state.after).toHaveLength(2)
  expect(JSON.stringify(state.after[0])).toBe(state.frozen)
  expect(state.after[1]).toHaveProperty('predecessorId', state.after[0]!.operationId)
})

for (const acknowledged of [false, true]) {
  test(`accepts a follow-on edit from the capture result ${acknowledged ? 'after' : 'before'} its acknowledgement`, async ({ page }) => {
    await harness(page)
    const state = await page.evaluate(async (acknowledged) => {
      const { db, manager } = window.r3
      const captured = await manager.capture({ type: 'text', title: 'Capture result', content: { format: 'markdown', value: 'Captured body' } }, crypto.randomUUID())
      if (acknowledged) {
        window.fetch = async () => new Response(JSON.stringify({ ...captured, revision: 1, epoch: 1, cursor: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
        await manager.flush()
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
      }
      await manager.save(captured, { title: 'Follow-on from capture result' }, crypto.randomUUID())
      return { rows: await db.outbox.toArray(), drafts: await db.drafts.count(), note: await db.notes.get(captured.id) }
    }, acknowledged)
    expect(state.rows).toHaveLength(1)
    expect(state.rows[0]).toMatchObject({ kind: acknowledged ? 'update' : 'create', baseRevision: acknowledged ? 1 : 0, payload: { title: 'Follow-on from capture result' } })
    expect(state.drafts).toBe(0)
    expect(state.note?.title).toBe('Follow-on from capture result')
  })
}

test('does not promote an authored precondition after replay caches a newer revision then bootstrap repeats it', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    await manager.save(note, { title: 'Authored from revision one' }, crypto.randomUUID())
    const newer = { ...note, title: 'Other writer revision two', revision: 2 }
    window.fetch = async (path) => new Response(JSON.stringify(String(path).includes('/changes')
      ? { events: [{ cursor: 2, resourceType: 'note', kind: 'note.updated', payload: newer }], nextCursor: 2, hasMore: false }
      : { epoch: 1, cursor: 2, notes: [newer], labels: [], nextPage: null }), { headers: { 'openkeep-account-id': db.accountId } })
    await manager.catchUp()
    const afterReplay = await db.notes.get(note.id)
    await manager.bootstrap()
    db.close(); await db.open()
    return { afterReplay, queued: await db.outbox.toArray(), conflicts: await db.conflicts.toArray() }
  })
  expect(state.afterReplay?.revision).toBe(1)
  expect(state.queued).toHaveLength(0)
  expect(state.conflicts[0]).toMatchObject({ local: { title: 'Authored from revision one' }, remote: { title: 'Other writer revision two', revision: 2 } })
})

test('retains capture acknowledgement identity through an unchanged bootstrap for an already-open media editor', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager } = window.r3
    const captured = await manager.capture({ type: 'text', title: 'Open before ACK', content: { format: 'markdown', value: 'Base' } }, crypto.randomUUID())
    const committed = { ...captured, revision: 1 }
    delete committed.localWriteId; delete committed.localEpoch
    window.fetch = async (_path, init) => new Response(JSON.stringify(init?.method === 'POST' ? { ...committed, epoch: 1, cursor: 2 }
      : { epoch: 1, cursor: 2, notes: [committed], labels: [], nextPage: null }), { headers: { 'openkeep-account-id': db.accountId } })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush()
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    await manager.bootstrap()
    await manager.save(captured, { title: 'Media editor save' }, crypto.randomUUID())
    return { rows: await db.outbox.toArray() }
  })
  expect(state.rows).toHaveLength(1)
  expect(state.rows[0]).toMatchObject({ kind: 'update', baseRevision: 1 })
})

for (const interruption of ['offline', 'stale bootstrap', 'split replay'] as const) {
  test(`keeps normalized sibling ranks when a reorder receipt arrives before replay: ${interruption}`, async ({ page }) => {
    await harness(page)
    const result = await page.evaluate(async interruption => {
      const { db, manager, note } = window.r3
      const [a, b, c] = ['A', 'B', 'C'].map((title, i) => ({
        ...note, id: crypto.randomUUID(), title, rank: i === 2 ? -1 : 0, createdAt: `2026-11-16T00:00:0${i}.000Z`
      })) as [Note, Note, Note]
      await db.transaction('rw', [db.notes, db.summaries, db.remoteNotes], async () => {
        await db.notes.clear(); await db.remoteNotes.clear()
        await db.notes.bulkPut([a, b, c]); await db.remoteNotes.bulkPut([a, b, c])
      })
      const id = crypto.randomUUID()
      await manager.reorder(c, a, 'after', id)
      const committed = [a, c, b].map((item, index) => ({ ...item, revision: 2, rank: index + 1 }))
      const response = (body: unknown) => Response.json(body, { headers: { 'openkeep-account-id': db.accountId } })

      const events = [committed[0], committed[2], committed[1]].map((item, index) => ({
        cursor: index + 2, resourceType: 'note', kind: 'note.reordered', operationId: id, payload: item
      }))
      let replayAvailable = false
      let releaseSnapshot!: () => void
      const heldSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve })
      let downloads = 0
      const receiptKeys: string[] = []
      const replayCursors: number[] = []
      window.fetch = async (path, init) => {
        const url = new URL(String(path), location.origin)
        if (url.pathname.endsWith('/reorder')) {
          receiptKeys.push(new Headers(init?.headers).get('idempotency-key')!)
          return response({ ...committed[1], epoch: 1, cursor: 4 })
        }
        if (url.pathname.endsWith('/bootstrap')) {
          downloads++
          await heldSnapshot
          return response({ epoch: 1, cursor: 1, notes: [a, b, c], labels: [], nextPage: null })
        }
        const after = Number(url.searchParams.get('after'))
        if (!replayAvailable && interruption === 'stale bootstrap') {
          return Response.json({ code: 'CURSOR_EXPIRED', message: 'Cursor expired' }, { status: 410 })
        }
        if (!replayAvailable && (interruption !== 'split replay' || after !== 1)) throw new TypeError('Replay temporarily unavailable')
        if (replayAvailable) replayCursors.push(after)
        const event = events.find(item => item.cursor > after)
        return response({ events: event ? [event] : [], nextCursor: event?.cursor ?? after, hasMore: (event?.cursor ?? after) < 4 })
      }
      let bootstrap: Promise<void> | undefined
      if (interruption === 'stale bootstrap') {
        const original = manager.bootstrap.bind(manager)
        let calls = 0
        manager.bootstrap = (...args) => {
          const pending = original(...args)
          if (++calls === 2) releaseSnapshot()
          return pending
        }
        bootstrap = manager.bootstrap()
      }
      const board = async () => (await db.summaries.orderBy('[section+rank+createdAt+id]').toArray()).map(item => item.title)
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
      await manager.flush()
      await bootstrap
      db.close()
      await db.open()
      const beforeReplay = { board: await board(), pending: await db.outbox.count(), cursor: (await db.meta.get('sync'))?.cursor }
      replayAvailable = true
      await manager.flush()
      return { beforeReplay, afterReplay: await board(), pending: await db.outbox.count(), receiptKeys, replayCursors, downloads, id }
    }, interruption)
    expect(result.beforeReplay).toEqual({ board: ['A', 'C', 'B'], pending: 1, cursor: 1 })
    expect(result.afterReplay).toEqual(result.beforeReplay.board)
    expect(result.pending).toBe(0)
    expect(result.receiptKeys).toEqual([result.id, result.id])
    expect(result.replayCursors).toEqual([1, 2, 3])
    expect(result.downloads).toBe(interruption === 'stale bootstrap' ? 1 : 0)
  })
}

for (const removal of ['success', 'purge', 'purge-ack'] as const) {
  test(`reconciles a dense optimistic section after move ${removal}, including replay, reload and pending text`, async ({ page }) => {
    await harness(page)
    const state = await page.evaluate(async (removal) => {
      const { db, manager, note } = window.r3
      const notes = ['A', 'B', 'C', 'D', 'E'].map((title, index) => ({ ...note, id: crypto.randomUUID(), title, rank: 0, trashed: removal === 'purge-ack', createdAt: `2026-11-16T00:00:0${index}.000Z` }))
      await db.transaction('rw', [db.notes, db.summaries, db.remoteNotes], async () => { await db.notes.clear(); await db.remoteNotes.clear(); await db.notes.bulkPut(notes); await db.remoteNotes.bulkPut(notes) })
      if (removal === 'purge-ack') await manager.purge(notes[2]!, crypto.randomUUID())
      await manager.reorder((await db.notes.get(notes[2]!.id))!, notes[4]!, 'before', crypto.randomUUID())
      await manager.save((await db.notes.get(notes[3]!.id))!, { title: 'D pending text' }, crypto.randomUUID())
      const optimistic = await db.notes.toArray()
      if (optimistic.filter((value) => value.rank !== 0).length !== 5) throw new Error('Fixture did not trigger dense renumbering')
      const concurrent = { ...notes[4]!, rank: 1, revision: 2 }
      const accepted = { ...notes[2]!, rank: 0.5, revision: 2 }
      window.fetch = async (path) => {
        const url = String(path)
        if (url.includes('/purge')) return new Response(JSON.stringify({ id: notes[2]!.id, deleted: true, cursor: 3, epoch: 1, revision: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
        if (url.includes('/reorder')) return new Response(JSON.stringify({ ...accepted, cursor: 3, epoch: 1 }), { headers: { 'openkeep-account-id': db.accountId } })
        if (!url.includes('/changes')) throw new Error('Synthetic offline text request')
        return new Response(JSON.stringify({ events: [
          { cursor: 2, resourceType: 'note', kind: 'note.reordered', payload: concurrent },
          { cursor: 3, resourceType: 'note', kind: removal !== 'success' ? 'note.purged' : 'note.reordered', payload: removal !== 'success' ? { id: accepted.id } : accepted }
        ], nextCursor: 3, hasMore: false }), { headers: { 'openkeep-account-id': db.accountId } })
      }
      if (removal !== 'purge') { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); await manager.flush() }
      await manager.catchUp()
      db.close(); await db.open()
      const remaining = (await db.notes.toArray()).filter((value) => removal === 'success' || value.id !== accepted.id)
      remaining.sort((a, b) => a.rank - b.rank || a.createdAt.localeCompare(b.createdAt))
      const server = notes.filter((value) => removal === 'success' || value.id !== accepted.id).map((value) => value.id === concurrent.id ? concurrent : value.id === accepted.id ? accepted : value)
      server.sort((a, b) => a.rank - b.rank || a.createdAt.localeCompare(b.createdAt))
      const localPath = '/src/local.ts'; const syncPath = '/src/sync.ts'
      const { AccountDatabase } = await import(localPath); const { SyncManager } = await import(syncPath)
      const second = new AccountDatabase(`${db.accountId}-second`)
      window.fetch = async () => new Response(JSON.stringify({ epoch: 1, cursor: 3, notes: server, labels: [], nextPage: null }), { headers: { 'openkeep-account-id': second.accountId } })
      await new SyncManager(second).bootstrap()
      const secondOrder = (await second.notes.toArray()).sort((a: Note, b: Note) => a.rank - b.rank || a.createdAt.localeCompare(b.createdAt)).map((value: Note) => value.id)
      return { order: remaining.map((value) => value.id), serverOrder: server.map((value) => value.id), secondOrder, pending: await db.outbox.toArray(), text: (await db.notes.get(notes[3]!.id))!.title }
    }, removal)
    expect(state.order).toEqual(state.serverOrder)
    expect(state.order).toEqual(state.secondOrder)
    expect(state.text).toBe('D pending text')
    expect(state.pending.some((value) => value.kind === 'update' && 'title' in value.payload && value.payload.title === 'D pending text')).toBe(true)
  })
}

for (const lateCreateReceipt of [false, true]) test(`retries an already dispatched legacy conversion with its original receipt key and request body (late create receipt: ${lateCreateReceipt})`, async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async lateCreateReceipt => {
    const { db, manager, note } = window.r3
    const key = crypto.randomUUID()
    const predecessor = crypto.randomUUID()
    if (lateCreateReceipt) await db.outbox.put({ operationId: predecessor, noteId: note.id, kind: 'create',
      payload: { type: 'text', id: note.id, title: note.title }, baseRevision: 0, queueOrder: 0,
      queuedAt: note.createdAt, status: 'sending', dispatched: true, accountId: db.accountId })
    const payload = { source: '- [ ] Task', metadata: { pinned: true } }
    await db.outbox.put({ operationId: key, noteId: note.id, kind: 'convert', payload, baseRevision: 1, queueOrder: 1,
      queuedAt: note.createdAt, status: 'sending', dispatched: true, accountId: db.accountId,
      ...(lateCreateReceipt ? { predecessorId: predecessor } : { epoch: 1 }) })
    let sent: unknown
    window.fetch = async (path, init) => {
      if (String(path).endsWith('/notes')) return Response.json({ ...note, revision: 1, epoch: 1, cursor: 1 },
        { headers: { 'openkeep-account-id': db.accountId } })
      const headers = new Headers(init?.headers)
      sent = { key: headers.get('idempotency-key'), body: JSON.parse(String(init?.body)),
        revision: headers.get('if-match'), origin: headers.get('operation-origin-epoch') }
      return Response.json({ ...note, revision: 2, pinned: true, type: 'checklist', document: null,
        checklist: [{ id: `${note.id}:item:2:0`, text: 'Task', checked: false, parentId: null }], epoch: 1, cursor: 2
      }, { headers: { 'openkeep-account-id': db.accountId } })
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    return { sent, expected: { key, body: payload, revision: '"1"', origin: lateCreateReceipt ? null : '1' }, pending: await db.outbox.count() }
  }, lateCreateReceipt)
  expect(result.sent).toEqual(result.expected)
  expect(result.pending).toBe(0)
})

test('validates raw conversion before consuming its draft and explicitly renews a rejected conversion with metadata', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const raw = '- [ ] Small task' + ' '.repeat(500_001)
    const receipt = { key: 'raw-conversion', token: crypto.randomUUID(), epoch: 1 }
    await db.drafts.put({ ...receipt, accountId: db.accountId, noteId: note.id, baseNote: note,
      values: { title: 'Edited metadata', sourceMode: true, sourceDraft: raw }, updatedAt: note.updatedAt })
    let rejectedLength = false
    try { await manager.convert(note, raw, crypto.randomUUID(), receipt, { title: 'Edited metadata', color: 'mint' }) } catch { rejectedLength = true }
    const retainedRaw = (await db.drafts.get(receipt.key))?.values.sourceDraft === raw
    const before = await db.outbox.count()
    await manager.convert(note, '- [ ] First conversion', crypto.randomUUID(), receipt, { title: 'Edited metadata', color: 'mint' })
    const oldId = (await db.outbox.toArray())[0]!.operationId
    window.fetch = async () => new Response(JSON.stringify({ code: 'INVALID_NOTE_CONTENT', message: 'Synthetic definitive conversion rejection' }), { status: 422 })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    const recovery = (await db.drafts.toArray())[0]!
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    await manager.convert(recovery.baseNote!, '- [x] Explicit corrected conversion', crypto.randomUUID(), recovery, { title: 'Recovered metadata', color: 'ocean' })
    const renewed = (await db.outbox.toArray())[0]!
    let sentMetadata: unknown
    window.fetch = async (_path, init) => {
      sentMetadata = JSON.parse(String(init?.body)).metadata
      return new Response(JSON.stringify({ ...await db.notes.get(note.id), epoch: 1, cursor: 2, revision: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    db.close(); await db.open()
    return { rejectedLength, retainedRaw, before, recovery: { source: recovery.values.sourceDraft, title: recovery.values.title, replaces: recovery.replacesOperationId }, oldId,
      renewed, sentMetadata, pending: await db.outbox.count(), local: await db.notes.get(note.id), drafts: await db.drafts.count() }
  })
  expect(state.rejectedLength).toBe(true)
  expect(state.retainedRaw).toBe(true)
  expect(state.before).toBe(0)
  expect(state.recovery).toEqual({ source: '- [ ] First conversion', title: 'Edited metadata', replaces: state.oldId })
  expect(state.renewed.operationId).not.toBe(state.oldId)
  expect(state.renewed).toMatchObject({ kind: 'convert', dispatched: false, payload: { source: '- [x] Explicit corrected conversion', itemIdMode: 'operation', metadata: { title: 'Recovered metadata', color: 'ocean' } } })
  expect(state.sentMetadata).toEqual({ title: 'Recovered metadata', color: 'ocean' })
  expect(state.local).toMatchObject({ title: 'Recovered metadata', color: 'ocean', type: 'checklist', revision: 2 })
  expect(state.local?.checklist?.[0]?.id).toBe(`${state.renewed.noteId}:item:op-${state.renewed.operationId}:0`)
  expect(state.pending).toBe(0)
  expect(state.drafts).toBe(0)
})

test('preserves raw conversion and canonical intent when another writer already converted the note', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const source = '- [ ] Exact raw task  \n'
    await manager.convert(note, source, crypto.randomUUID(), undefined, { title: 'My conversion metadata' })
    window.fetch = async (_path, init) => init?.method === 'POST'
      ? new Response(JSON.stringify({ code: 'CONVERSION_NOT_APPLICABLE', message: 'Synthetic concurrent conversion' }), { status: 409 })
      : new Response(JSON.stringify({ ...note, type: 'checklist', document: null, checklist: [], title: 'Other writer', revision: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    db.close(); await db.open()
    return { source, drafts: await db.drafts.toArray(), conflicts: await db.conflicts.toArray(), pending: await db.outbox.count() }
  })
  expect(state.pending).toBe(0)
  expect(state.drafts[0]!.values.sourceDraft).toBe(state.source)
  expect(state.conflicts[0]).toMatchObject({ local: { title: 'My conversion metadata', type: 'checklist' }, remote: { title: 'Other writer', revision: 2 } })
})

test('validates before consuming drafts and lets a corrected edit renew a definitive invalid create', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const receipt = { key: 'capture-invalid', token: 'owned-token', epoch: 1 }
    const title = 'x'.repeat(1001)
    await db.drafts.put({ ...receipt, accountId: db.accountId, noteId: note.id, baseNote: null, values: { type: 'text', title, body: 'Exact raw text' }, updatedAt: note.updatedAt })
    let errors = 0
    try { await manager.capture({ type: 'text', title }, crypto.randomUUID(), undefined, receipt) } catch { errors++ }
    try { await manager.save(note, { title }, crypto.randomUUID(), receipt) } catch { errors++ }
    const preserved = await db.drafts.get(receipt.key)
    const before = await db.outbox.count()
    const id = crypto.randomUUID(); const operationId = crypto.randomUUID()
    await db.transaction('rw', [db.notes, db.summaries, db.outbox], async () => {
      await db.notes.put({ ...note, id, revision: 0, title })
      await db.outbox.put({ accountId: db.accountId, epoch: 1, noteId: id, operationId, kind: 'create', payload: { id, type: 'text', title }, baseRevision: 0, queuedAt: note.updatedAt, queueOrder: 1, status: 'pending', dispatched: true })
    })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    window.fetch = async () => new Response(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Synthetic title validation' }), { status: 400 })
    await manager.flush()
    const rejected = await db.outbox.get(operationId)
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    await manager.save((await db.notes.get(id))!, { title: 'Corrected title', audioAttachmentId: null }, crypto.randomUUID())
    const renewed = (await db.outbox.toArray())[0]!
    const local = (await db.notes.get(id))!
    window.fetch = async () => new Response(JSON.stringify({ ...local, revision: 1, cursor: 2, epoch: 1 }), { headers: { 'openkeep-account-id': db.accountId } })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    db.close(); await db.open()
    return { errors, preserved: preserved?.values, before, rejected: rejected?.status, renewed, localTitle: local.title, afterReload: (await db.notes.get(id))?.title, pending: await db.outbox.count() }
  })
  expect(result.errors).toBe(2)
  expect(result.preserved).toMatchObject({ title: 'x'.repeat(1001), body: 'Exact raw text' })
  expect(result.before).toBe(0)
  expect(result.rejected).toBe('rejected')
  expect(result.renewed).toMatchObject({ status: 'pending', dispatched: false, payload: { title: 'Corrected title' } })
  expect(result.renewed.payload).not.toHaveProperty('audioAttachmentId')
  expect(result.localTitle).toBe('Corrected title')
  expect(result.afterReload).toBe('Corrected title')
  expect(result.pending).toBe(0)
})

test('does not recreate a purged note from a delayed acknowledgement and preserves the local conflict after reload', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    await manager.save(note, { title: 'Local intent before purge' }, crypto.randomUUID())
    let release!: (response: Response) => void
    let dispatched!: () => void
    const sent = new Promise<void>((resolve) => { dispatched = resolve })
    const held = new Promise<Response>((resolve) => { release = resolve })
    window.fetch = async (path) => {
      if (String(path).includes('/sync/changes')) return new Response(JSON.stringify({ events: [{ cursor: 3, resourceType: 'note', kind: 'note.purged', payload: { id: note.id } }], nextCursor: 3, hasMore: false }), { headers: { 'openkeep-account-id': db.accountId } })
      dispatched(); return held
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    const sending = manager.flush(); await sent
    await manager.catchUp()
    release(new Response(JSON.stringify({ ...note, title: 'Old ACK', revision: 2, epoch: 1, cursor: 2 }), { headers: { 'openkeep-account-id': db.accountId } }))
    await sending
    db.close(); await db.open()
    return { local: await db.notes.get(note.id), remote: await db.remoteNotes.get(note.id), conflict: await db.conflicts.get(note.id), pending: await db.outbox.count() }
  })
  expect(state.remote).toBeUndefined()
  expect(state.local?.title).toBe('Local intent before purge')
  expect(state.conflict).toMatchObject({ remote: null, local: { title: 'Local intent before purge' } })
  expect(state.pending).toBe(0)
})

test('renews an invalid head using the correction already queued before its rejection arrives', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    const id = crypto.randomUUID(); const operationId = crypto.randomUUID()
    await db.transaction('rw', [db.notes, db.summaries, db.outbox], async () => {
      await db.notes.put({ ...note, id, revision: 0, title: 'x'.repeat(1001) })
      await db.outbox.put({ accountId: db.accountId, epoch: 1, operationId, noteId: id, kind: 'create', payload: { id, type: 'text', title: 'x'.repeat(1001) }, baseRevision: 0, queuedAt: note.updatedAt, queueOrder: 1, status: 'pending' })
    })
    let release!: (response: Response) => void; let dispatched!: () => void
    const sent = new Promise<void>((resolve) => { dispatched = resolve })
    const held = new Promise<Response>((resolve) => { release = resolve })
    const requests: Array<{ key: string | null; title: string }> = []
    window.fetch = async (_path, init) => {
      const payload = JSON.parse(String(init?.body))
      requests.push({ key: new Headers(init?.headers).get('idempotency-key'), title: payload.title })
      if (requests.length === 1) { dispatched(); return held }
      return new Response(JSON.stringify({ ...note, id, title: payload.title, revision: 1, epoch: 1, cursor: 2 }), { headers: { 'openkeep-account-id': db.accountId } })
    }
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    const flushing = manager.flush(); await sent
    await manager.save((await db.notes.get(id))!, { title: 'Correction already queued' }, crypto.randomUUID())
    release(new Response(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Synthetic invalid legacy title' }), { status: 400 }))
    await flushing
    db.close(); await db.open()
    return { requests, operationId, pending: await db.outbox.count(), note: await db.notes.get(id) }
  })
  expect(state.requests).toHaveLength(2)
  expect(state.requests[0]!.key).toBe(state.operationId)
  expect(state.requests[1]!.key).not.toBe(state.operationId)
  expect(state.requests[1]!.title).toBe('Correction already queued')
  expect(state.pending).toBe(0)
  expect(state.note).toMatchObject({ title: 'Correction already queued', revision: 1 })
})

for (const failure of [{ status: 404, code: 'NOTE_NOT_FOUND' }, { status: 409, code: 'INCOMPATIBLE_REORDER' }]) {
  test(`reconciles dense rejected ranks (${failure.code}) and preserves the subsequent text across reload`, async ({ page }) => {
    await harness(page)
    const state = await page.evaluate(async (failure) => {
      const { db, manager, note } = window.r3
      const notes = ['A', 'B', 'C', 'D'].map((title, index) => ({ ...note, id: crypto.randomUUID(), title, createdAt: `2026-11-16T00:00:0${index}.000Z` }))
      await db.transaction('rw', [db.notes, db.summaries, db.remoteNotes], async () => { await db.notes.clear(); await db.remoteNotes.clear(); await db.notes.bulkPut(notes); await db.remoteNotes.bulkPut(notes) })
      await manager.reorder(notes[3]!, notes[1]!, 'before', crypto.randomUUID())
      const optimistic = (await db.notes.toArray()).map((item) => item.rank)
      await manager.save((await db.notes.get(notes[3]!.id))!, { title: 'D later edit' }, crypto.randomUUID())
      window.fetch = async (path) => {
        const body = String(path).includes('/reorder') ? { code: failure.code, message: 'Synthetic rejected destination' }
          : String(path).includes('/sync/changes') ? { events: [], nextCursor: 1, hasMore: false }
          : { ...notes[3], title: 'D later edit', revision: 2, cursor: 2, epoch: 1 }
        return new Response(JSON.stringify(body), { status: String(path).includes('/reorder') ? failure.status : 200, headers: { 'openkeep-account-id': db.accountId } })
      }
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
      await manager.flush()
      db.close(); await db.open()
      return { optimistic, notes: await db.notes.orderBy('createdAt').toArray().catch(() => db.notes.toArray()), pending: await db.outbox.count(), conflicts: await db.conflicts.count() }
    }, failure)
    expect(new Set(state.optimistic).size).toBeGreaterThan(1)
    expect(state.notes.map((note) => note.rank)).toEqual([1, 1, 1, 1])
    expect(state.notes.some((note) => note.title === 'D later edit')).toBe(true)
    expect(state.pending).toBe(0)
    expect(state.conflicts).toBe(0)
  })
}

test('refreshes an upgraded reminder projection and reboots an expired cursor without conflicting with a pending edit', async ({ page }) => {
  await harness(page)
  const result = await page.evaluate(async () => {
    const { db: seed, note } = window.r3
    const localPath = '/src/local.ts'; const syncPath = '/src/sync.ts'
    const { AccountDatabase } = await import(localPath); const { SyncManager } = await import(syncPath)
    const Dexie = Object.getPrototypeOf(AccountDatabase.prototype).constructor
    const accountId = `${seed.accountId}-upgrade`
    const legacy = new Dexie(`openkeep-account-${accountId}`)
    legacy.version(6).stores({ notes: 'id, updatedAt, archived, trashed', remoteNotes: 'id',
      outbox: 'operationId, noteId, queuedAt, queueOrder, status', meta: 'key', conflicts: 'noteId', labels: 'id, name', drafts: 'key, noteId, updatedAt',
      summaries: 'id, section, *tokens, [section+rank+createdAt+id], [section+createdOrder+id], [section+modifiedOrder+id]' })
    await legacy.open()
    await legacy.table('notes').put({ ...note, title: 'Pending local title' })
    const summaryPath = '/src/summaries.ts'; const { summarize } = await import(summaryPath)
    await legacy.table('summaries').put(summarize({ ...note, title: 'Pending local title' }))
    await legacy.table('remoteNotes').put(note)
    await legacy.table('meta').put({ key: 'sync', accountId, epoch: 1, cursor: 9, initialized: true })
    await legacy.table('outbox').put({ accountId, epoch: 1, operationId: crypto.randomUUID(), noteId: note.id, kind: 'update', payload: { title: 'Pending local title' }, baseRevision: 1, queuedAt: note.updatedAt, queueOrder: 1, status: 'pending' })
    legacy.close()
    const db = new AccountDatabase(accountId); await db.open()
    const needsRefresh = !(await db.meta.get('sync'))!.initialized
    const manager = new SyncManager(db)
    let expired = false
    window.fetch = async (path) => String(path).includes('/sync/changes')
      ? expired ? new Response(JSON.stringify({ code: 'RESYNC_REQUIRED', message: 'Synthetic expired cursor' }), { status: 410 })
        : new Response(JSON.stringify({ events: [], nextCursor: 9, hasMore: false }), { headers: { 'openkeep-account-id': accountId } })
      : new Response(JSON.stringify({ epoch: 1, cursor: expired ? 10 : 9, notes: [{ ...note, hasReminder: true }], labels: [], nextPage: null }), { headers: { 'openkeep-account-id': accountId } })
    await manager.catchUp()
    const afterUpgrade = { note: await db.notes.get(note.id), summary: await db.summaries.get(note.id), pending: await db.outbox.count(), conflicts: await db.conflicts.count() }
    // Model an older projection at the same authoritative revision before expiry.
    await db.remoteNotes.put(note)
    expired = true; await manager.catchUp()
    db.close(); await db.open()
    const afterExpiry = { note: await db.notes.get(note.id), pending: await db.outbox.count(), conflicts: await db.conflicts.count(), cursor: (await db.meta.get('sync'))!.cursor }
    return { needsRefresh, afterUpgrade, afterExpiry }
  })
  expect(result.needsRefresh).toBe(true)
  expect(result.afterUpgrade.note).toMatchObject({ title: 'Pending local title', hasReminder: true })
  expect(result.afterUpgrade.summary?.hasReminder).toBe(true)
  expect(result.afterUpgrade.pending).toBe(1)
  expect(result.afterUpgrade.conflicts).toBe(0)
  expect(result.afterExpiry).toMatchObject({ note: { title: 'Pending local title', hasReminder: true }, pending: 1, conflicts: 0, cursor: 10 })
})

test('restarts an evicted bootstrap download without consuming pending local work', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    await manager.save(note, { title: 'Local survives eviction' }, crypto.randomUUID())
    let starts = 0
    window.fetch = async (path) => {
      if (String(path).includes('page=')) return new Response(JSON.stringify({ code: 'SNAPSHOT_EXPIRED', message: 'Synthetic eviction' }), { status: 410 })
      starts++
      return new Response(JSON.stringify({ epoch: 1, cursor: 1, labels: [], notes: starts === 1 ? [] : [note], nextPage: starts === 1 ? 'evicted-page' : null }), { headers: { 'openkeep-account-id': db.accountId } })
    }
    await manager.bootstrap()
    return { starts, local: await db.notes.get(note.id), pending: await db.outbox.count(), conflicts: await db.conflicts.count() }
  })
  expect(state).toMatchObject({ starts: 2, local: { title: 'Local survives eviction' }, pending: 1, conflicts: 0 })
})

test('rolls back a rejected conflict-copy transaction including the summary deletion hook', async ({ page }) => {
  await harness(page)
  const state = await page.evaluate(async () => {
    const { db, manager, note } = window.r3
    await db.conflicts.put({ noteId: note.id, local: note, remote: null, createdAt: note.updatedAt })
    const copy = await manager.capture({ type: 'text', title: 'Rejected copy' }, crypto.randomUUID(), note.id)
    await db.transaction('rw', [db.notes, db.summaries], () => db.notes.put(copy))
    window.fetch = async () => new Response(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Synthetic permanent copy rejection' }), { status: 422 })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })
    await manager.flush()
    return { pending: await db.outbox.count(), conflict: await db.conflicts.get(note.id), copy: await db.notes.get(copy.id), summary: await db.summaries.get(copy.id) }
  })
  expect(state.pending).toBe(0)
  expect(state.conflict).toMatchObject({ local: { title: 'Base' } })
  expect(state.conflict?.copyNoteId).toBeUndefined()
  expect(state.copy).toBeUndefined()
  expect(state.summary).toBeUndefined()
})
