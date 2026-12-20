import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, clearSyncOptionsProvider, setSyncOptionsProvider } from './api'
import { bindAccount, unbindAccount } from './identity'

afterEach(() => vi.unstubAllGlobals())

describe('API client', () => {
  it('binds reads and writes to the local account and rejects late responses after a switch', async () => {
    const binding = { accountId: 'account-a', active: true }
    bindAccount(binding)
    let respond!: (response: Response) => void
    const fetchMock = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(() => new Promise<Response>((resolve) => { respond = resolve }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const pending = api('/api/v1/sync/bootstrap')
      const rejected = expect(pending).rejects.toThrow('account changed')
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>)['openkeep-account-id']).toBe('account-a')
      binding.active = false
      respond(new Response('{}', { headers: { 'openkeep-account-id': 'account-a' } }))
      await rejected
      await expect(api('/api/v1/notes', { method: 'POST', body: '{}' })).rejects.toThrow('account changed')
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally { unbindAccount(binding) }
  })

  it('rejects a response for a different authenticated account', async () => {
    const binding = { accountId: 'account-a', active: true }
    bindAccount(binding)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'openkeep-account-id': 'account-b' } })))
    try { await expect(api('/api/v1/sync/bootstrap')).rejects.toThrow('account changed') }
    finally { unbindAccount(binding) }
  })
  it('adds the active account epoch to mutations but not reads', async () => {
    const provider = vi.fn(async () => ({ epoch: 1 }))
    setSyncOptionsProvider(provider)
    const fetchMock = vi.fn().mockImplementation(() => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await api('/api/v1/labels', { method: 'POST', body: '{}' })
      await api('/api/v1/labels')
      const mutationHeaders = fetchMock.mock.calls[0]![1].headers as Record<string, string>
      const readHeaders = fetchMock.mock.calls[1]![1].headers as Record<string, string>
      expect(mutationHeaders['sync-epoch']).toBe('1')
      expect(readHeaders['sync-epoch']).toBeUndefined()
    } finally {
      clearSyncOptionsProvider(provider)
    }
  })

  it('returns the documented problem instead of a generic failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: 'INVALID_CREDENTIALS', message: 'The username or password is incorrect.'
    }), { status: 401, headers: { 'content-type': 'application/json' } })))
    await expect(api('/api/v1/auth/login', { method: 'POST' })).rejects.toMatchObject({
      status: 401, code: 'INVALID_CREDENTIALS'
    })
    expect(new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid')).toBeInstanceOf(Error)
  })
})
