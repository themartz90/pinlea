import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyDocument } from '@openkeep/content'
import type { Note } from '@openkeep/contracts'
import type { AccountDatabase } from './local'
import { conflictCopyInput, SyncManager } from './sync'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('conflict recovery', () => {
  it('matches a known capture acknowledgement when JSON content keys change order', async () => {
    const base = { id: crypto.randomUUID(), type: 'text' as const, title: 'Base', document: emptyDocument(), checklist: null, plainText: '',
      color: 'neutral', background: null, revision: 0, pinned: false, archived: false, trashed: false, rank: 0, labelIds: [], attachmentIds: [],
      extractedText: '', drawing: null, audioAttachmentId: null, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z',
      localWriteId: crypto.randomUUID(), localEpoch: 1 }
    const current = { ...base, revision: 1, document: { document: base.document.document, version: 1 as const } }
    const put = vi.fn()
    const database = { accountId: 'semantic-base', notes: { get: async () => current, put: vi.fn() }, summaries: {}, drafts: {}, remoteNotes: {},
      conflicts: { count: async () => 0 }, meta: { get: async () => ({ epoch: 1 }) },
      outbox: { put, count: async () => 1, where: () => ({ equals: () => ({ sortBy: async () => [] }) }), orderBy: () => ({ last: async () => undefined }) },
      transaction: async (_mode: unknown, _tables: unknown, work: () => Promise<unknown>) => work()
    } as unknown as AccountDatabase
    vi.stubGlobal('navigator', { onLine: false })
    await new SyncManager(database).save(base, { title: 'After acknowledgement' }, crypto.randomUUID())
    expect(put).toHaveBeenCalledWith(expect.objectContaining({ kind: 'update', baseRevision: 1, authoredBase: expect.objectContaining({ revision: 1, localWriteId: base.localWriteId }) }))
  })
  it('keeps one paged bootstrap in flight when polling fires during a slow download', async () => {
    vi.useFakeTimers()
    let release!: (response: Response) => void
    const page = new Promise<Response>((resolve) => { release = resolve })
    const fetchMock = vi.fn((path: string) => path.includes('page=') ? page : Promise.resolve(new Response(JSON.stringify({ epoch: 1, cursor: 0, notes: [], labels: [], nextPage: 'second-page' }), { headers: { 'openkeep-account-id': 'slow-account' } })))
    vi.stubGlobal('fetch', fetchMock)
    const transaction = vi.fn()
    const database = { accountId: 'slow-account', meta: { get: vi.fn(async () => undefined) }, outbox: { count: vi.fn(async () => 0) }, transaction } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    const starting = manager.start()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(20_000)
    try { expect(fetchMock).toHaveBeenCalledTimes(2) }
    finally {
      await manager.stop()
      release(new Response(JSON.stringify({ epoch: 1, cursor: 0, notes: [], labels: [], nextPage: null })))
      await starting
    }
    expect(transaction).not.toHaveBeenCalled()
  })
  it('preserves media, drawing, audio, and note state in a conflict copy', () => {
    const local: Note = {
      id: crypto.randomUUID(), title: 'Recovered', type: 'text', document: emptyDocument(), checklist: null,
      plainText: '', color: 'mint', background: 'dots', revision: 2, pinned: true, archived: false, trashed: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), labelIds: ['label-1'],
      rank: 10, attachmentIds: ['image-1', 'preview-1'], extractedText: 'Synthetic OCR', audioAttachmentId: 'audio-1',
      drawing: {
        version: 1, width: 640, height: 480, backgroundAttachmentId: 'image-1',
        strokes: [{ id: 'stroke-1', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 1, y: 2 }] }]
      }
    }
    expect(conflictCopyInput(local)).toMatchObject({
      title: 'Recovered (conflict copy)', color: 'mint', background: 'dots', pinned: true,
      labelIds: ['label-1'], attachmentIds: ['image-1', 'preview-1'], audioAttachmentId: 'audio-1',
      drawing: local.drawing
    })
    local.title = '📌'.repeat(980)
    expect(conflictCopyInput(local).title).toBe(local.title + ' (conflict copy)')
    local.title = 'x'.repeat(1000)
    local.attachmentIds = ['preview-1']
    expect(conflictCopyInput(local).title).toBe(local.title)
    expect(conflictCopyInput(local).attachmentIds).toContain('image-1')
  })

  it('does not offer file omission when a HEAD request reports an account mismatch', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 409 })))
    const update = vi.fn()
    const database = { accountId: 'original-account', conflicts: {
      get: vi.fn(async () => ({ noteId: 'source', local: { attachmentIds: ['image-1'] } })), update
    } } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    await expect(manager.keepAsCopy('source')).rejects.toMatchObject({ status: 409 })
    expect(update).not.toHaveBeenCalled()
  })

  it('does not start another overlapping flush after the manager stops', async () => {
    let releaseFlush!: () => void
    const flushWithLock = vi.fn(() => new Promise<void>((resolve) => { releaseFlush = resolve }))
    const database = {
      accountId: 'old-account',
      meta: { get: vi.fn(async () => undefined) },
      outbox: { count: vi.fn(async () => 1) }
    } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    Object.assign(manager, { flushWithLock })
    const first = manager.flush()
    const overlapping = manager.flush()
    const stopping = manager.stop()
    releaseFlush()
    await Promise.all([first, overlapping, stopping])
    expect(flushWithLock).toHaveBeenCalledTimes(1)
  })

  it('does not write a delayed label response after the manager stops', async () => {
    let resolveLabel!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveLabel = resolve })))
    const put = vi.fn()
    const database = { accountId: 'old-account', labels: { put } } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    const creating = manager.createLabel('Delayed label', 1)
    const rejection = expect(creating).rejects.toThrow('account changed')
    await manager.stop()
    resolveLabel(new Response(JSON.stringify({ id: 'label-1', name: 'Delayed label', revision: 1, createdAt: new Date().toISOString() }), {
      status: 201, headers: { 'content-type': 'application/json' }
    }))
    await rejection
    expect(put).not.toHaveBeenCalled()
  })

  it.each(['deleted', 'renamed', 'restored'] as const)('keeps the %s state when a label creation receipt arrives late', async state => {
    const label = { id: 'label-1', name: 'Original', revision: 1, createdAt: new Date().toISOString(), epoch: 1, cursor: 4 }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(label), { status: 201, headers: { 'content-type': 'application/json' } })))
    const put = vi.fn()
    const current = state === 'renamed' ? { ...label, name: 'Renamed elsewhere', revision: 2 } : undefined
    const database = { accountId: 'test-account', labels: { get: async () => current, put }, meta: { get: async () => ({ epoch: state === 'restored' ? 2 : 1, cursor: 5 }) },
      transaction: async (_mode: unknown, _tables: unknown, work: () => Promise<unknown>) => work()
    } as unknown as AccountDatabase
    const pending = new SyncManager(database).createLabel('Original', 1)
    if (state === 'renamed') await expect(pending).resolves.toEqual(current)
    else await expect(pending).rejects.toThrow(state === 'restored' ? 'server was restored' : 'label was deleted')
    expect(put).not.toHaveBeenCalled()
  })

  it.each(['rename', 'delete'] as const)('discards a delayed %s receipt after restore', async action => {
    const label = { id: 'label-1', name: 'Old', revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
    let epoch = 1
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      expect(new Headers(init.headers).get('sync-epoch')).toBe('1')
      epoch = 2
      return new Response(JSON.stringify({ ...label, epoch: 1, cursor: 9, deleted: action === 'delete' }))
    }))
    const put = vi.fn(), remove = vi.fn()
    const database = { accountId: 'test-account', labels: { put, delete: remove }, meta: { get: async () => ({ epoch, cursor: 0 }) },
      transaction: async (_mode: unknown, _tables: unknown, work: () => Promise<unknown>) => work()
    } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    await expect(action === 'rename' ? manager.renameLabel(label, 'New') : manager.deleteLabel(label)).rejects.toThrow('server was restored')
    expect(put).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('does not restart bootstrap, events, or polling after the manager stops', async () => {
    vi.useFakeTimers()
    let resolveBootstrap!: (response: Response) => void
    const bootstrapResponse = new Promise<Response>((resolve) => { resolveBootstrap = resolve })
    const fetchMock = vi.fn(() => bootstrapResponse)
    vi.stubGlobal('fetch', fetchMock)
    const transaction = vi.fn()
    const database = {
      accountId: 'old-account',
      meta: { get: vi.fn(async () => undefined) },
      outbox: { count: vi.fn(async () => 0) },
      transaction
    } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    const starting = manager.start()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await manager.stop()
    resolveBootstrap(new Response(JSON.stringify({ epoch: 1, cursor: 0, notes: [], labels: [] }), {
      status: 200, headers: { 'content-type': 'application/json' }
    }))
    await starting

    expect(transaction).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('attaches recoveryOperation and recoveryReason to stale-base preserved drafts', async () => {
    const draftsPut = vi.fn(async () => {})
    const baseNote = {
      id: 'note-1', type: 'text' as const, title: 'Original', plainText: 'Base',
      document: { version: 1 as const, document: { type: 'doc' as const, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Base' }] }] } },
      checklist: null, color: 'neutral', background: null, labelIds: [], attachmentIds: [],
      drawing: null, audioAttachmentId: null, extractedText: '', revision: 1, rank: 1000,
      pinned: false, archived: false, trashed: false, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
      localEpoch: 1, localWriteId: 'op-base'
    }
    const newerNote = { ...baseNote, title: 'Updated in another tab', localWriteId: 'op-other' }
    const existingTail = {
      accountId: 'test-account', epoch: 1, operationId: 'op-other', noteId: 'note-1', kind: 'update',
      payload: { title: 'Updated in another tab' }, baseRevision: 1, queuedAt: '2026-11-01T00:00:01.000Z',
      queueOrder: 1, status: 'pending', dispatched: false
    }
    const database = {
      accountId: 'test-account',
      notes: { get: async () => newerNote },
      summaries: {},
      remoteNotes: { get: async () => baseNote },
      drafts: { get: async () => undefined, put: draftsPut },
      meta: { get: async () => ({ epoch: 1, cursor: 1 }) },
      outbox: { where: () => ({ equals: () => ({ sortBy: async () => [existingTail] }) }) },
      transaction: async (_mode: unknown, _tables: unknown, work: () => Promise<unknown>) => work()
    } as unknown as AccountDatabase
    const manager = new SyncManager(database)
    await expect(manager.save(baseNote, { title: 'Conflicting local edit' }, 'op-conflict')).rejects.toThrow('preserved')
    expect(draftsPut).toHaveBeenCalledTimes(1)
    const savedDraft = (draftsPut.mock.calls[0] as unknown as [Record<string, unknown>])[0]
    expect(savedDraft.recoveryOperation).toMatchObject({ operationId: 'op-conflict', noteId: 'note-1', baseRevision: 1 })
    expect(typeof savedDraft.recoveryReason).toBe('string')
    expect(savedDraft.automatic).toBeUndefined()
  })
})
