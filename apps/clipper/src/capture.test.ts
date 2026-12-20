import { afterEach, describe, expect, it, vi } from 'vitest'
import { clipServer, createClip, retryClip, type PendingClip } from './capture'
import type { ClipStore } from './pending'

function memory(): ClipStore {
  let pending: PendingClip | null = null
  return { load: async () => structuredClone(pending), save: async (value) => { pending = structuredClone(value) },
    clear: async (key) => { if (pending?.key === key) pending = null }, exclusive: (work) => work() }
}
const context = { accountId: 'account-1', epoch: 1, lineageStartedAt: '1970-01-01T00:00:00.000Z', serverTime: '2026-11-16T12:00:00.000Z' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
afterEach(() => { vi.unstubAllGlobals() })

describe('clipper API', () => {
  it('captures text and selected images through the public API without exposing the token', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input); calls.push({ url, init })
      if (url === 'https://example.com/image.png') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } })
      if (url.endsWith('/sync/context')) return json(context)
      return json(url.endsWith('/uploads') ? { uploadId: 'media-1' } : { id: url.endsWith('/notes') ? JSON.parse(String(init.body)).id : 'media-1' })
    }))
    const store = memory()
    await createClip('https://notes.example.com', 'synthetic-scoped-token', { title: 'Clipped page', text: '<section>\r\n# literal heading', pageUrl: 'https://example.com/article', imageUrls: ['https://example.com/image.png'] }, 'capture-1', store)
    const note = calls.find((call) => call.url.endsWith('/notes'))!
    expect(JSON.parse(String(note.init.body))).toMatchObject({ id: 'capture-1', title: 'Clipped page', attachmentIds: ['media-1'] })
    expect(JSON.parse(String(note.init.body)).content.value.document.content).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: '<section>' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '# literal heading' }] },
      { type: 'paragraph' },
      { type: 'paragraph', content: [{ type: 'text', text: 'https://example.com/article', marks: [{ type: 'link', attrs: { href: 'https://example.com/article' } }] }] }
    ])
    expect(calls.some((call) => call.url.includes('synthetic-scoped-token'))).toBe(false)
    expect(String(note.init.body)).not.toContain('synthetic-scoped-token')
    for (const call of calls.filter((item) => item.url.startsWith('https://notes.example.com'))) expect(new Headers(call.init.headers).get('authorization')).toBe('Bearer synthetic-scoped-token')
    expect(new Headers(note.init.headers).get('openkeep-account-id')).toBe('account-1')
    expect(new Headers(note.init.headers).get('operation-origin-epoch')).toBe('1')
    expect(await store.load()).toBeNull()
  })
  it('rejects credential-bearing and non-HTTP server addresses', () => {
    expect(() => clipServer('https://user:pass@example.com')).toThrow('without embedded credentials')
    expect(() => clipServer('file:///tmp/notes')).toThrow()
  })
  it('sends no network request when the initial local capture cannot be persisted', async () => {
    const store = memory(); store.save = async () => { throw new Error('Synthetic storage full') }
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    await expect(createClip('https://notes.example.com', 'token', { title: 'Local first', text: 'Keep', pageUrl: '' }, 'local-first', store)).rejects.toThrow('storage full')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('retries the frozen note and image after a lost acknowledgement without refetching mutable media', async () => {
    const store = memory(); const notes: Array<{ body: string; headers: Headers }> = []
    let downloads = 0; let stages = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('/sync/context')) return json(context)
      if (url.startsWith('https://example.com')) { downloads++; return new Response(new Uint8Array([downloads]), { headers: { 'content-type': 'image/png' } }) }
      if (url.endsWith('/uploads')) { stages++; return json({ uploadId: 'one-image' }) }
      if (url.endsWith('/notes')) {
        notes.push({ body: String(init.body), headers: new Headers(init.headers) })
        if (notes.length === 1) return json({ message: 'Synthetic lost acknowledgement' }, 500)
        return json({ id: 'frozen-clip' })
      }
      return json({ id: 'one-image' })
    }))
    await expect(createClip('https://notes.example.com', 'token', { title: 'Frozen', text: 'Exact', pageUrl: '', imageUrls: ['https://example.com/mutable.png'] }, 'frozen-clip', store)).rejects.toThrow('lost acknowledgement')
    const saved = await store.load()
    expect(saved?.payload).toBe(notes[0]!.body)
    expect(JSON.stringify(saved)).not.toContain('"token"')
    expect(saved?.images[0]?.bytes.byteLength).toBe(1)
    await retryClip('https://notes.example.com', 'token', 'frozen-clip', store)
    expect(notes[1]!.body).toBe(notes[0]!.body)
    expect(notes[1]!.headers.get('idempotency-key')).toBe(notes[0]!.headers.get('idempotency-key'))
    expect(downloads).toBe(1); expect(stages).toBe(1)
    expect(await store.load()).toBeNull()
  })
  it('keeps uncertain clips bound to their original server, account and restore lineage', async () => {
    const store = memory(); let current = context; let writes = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/sync/context')) return json(current)
      writes++; return json({ message: 'Lost acknowledgement' }, 500)
    }))
    await expect(createClip('https://notes.example.com', 'first-token', { title: 'Bound', text: 'Private', pageUrl: '' }, 'bound-clip', store)).rejects.toThrow('Lost acknowledgement')
    await expect(retryClip('https://elsewhere.example', 'first-token', 'bound-clip', store)).rejects.toThrow('original server')
    current = { ...context, accountId: 'other-account' }
    await expect(retryClip('https://notes.example.com', 'other-token', 'bound-clip', store)).rejects.toThrow('account or restored server')
    current = { ...context, epoch: 2 }
    await expect(retryClip('https://notes.example.com', 'first-token', 'bound-clip', store)).rejects.toThrow('account or restored server')
    expect(writes).toBe(1); expect(await store.load()).not.toBeNull()
  })
  it.each([true, false])('caps image bytes before sending mutations (declared size: %s)', async (declared) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/sync/context')) return json(context)
      return declared ? new Response(null, { headers: { 'content-type': 'image/png', 'content-length': String(11 * 1024 * 1024) } })
        : new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(11 * 1024 * 1024)); controller.close() } }), { headers: { 'content-type': 'image/png' } })
    }))
    await expect(createClip('https://notes.example.com', 'token', { title: 'Large', text: '', pageUrl: '', imageUrls: ['https://example.com/large.png'] }, 'large-clip', memory())).rejects.toThrow('10 MiB')
  })
  it('normalizes uppercase and spaced Content-Type headers when downloading images', async () => {
    const uploads: Array<{ filename: string; mediaType: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (url === 'https://cdn.example.com/photo.webp') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': ' IMAGE/WEBP ; charset=utf-8 ' } })
      if (url.endsWith('/sync/context')) return json(context)
      if (url.endsWith('/uploads')) {
        const body = JSON.parse(String(init.body))
        uploads.push({ filename: body.filename, mediaType: body.mediaType })
        return json({ uploadId: 'media-webp' })
      }
      return json({ id: url.endsWith('/notes') ? JSON.parse(String(init.body)).id : 'media-webp' })
    }))
    await createClip('https://notes.example.com', 'token', { title: 'WebP', text: '', pageUrl: '', imageUrls: ['https://cdn.example.com/photo.webp'] }, 'webp-clip', memory())
    expect(uploads).toEqual([{ filename: 'photo.webp', mediaType: 'image/webp' }])
  })
  it('rejects 0-byte image responses before staging an upload', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url)
      if (url.endsWith('/sync/context')) return json(context)
      return new Response(new Uint8Array(), { headers: { 'content-type': 'image/png' } })
    }))
    await expect(createClip('https://notes.example.com', 'token', { title: 'Empty', text: '', pageUrl: '', imageUrls: ['https://example.com/empty.png'] }, 'empty-clip', memory())).rejects.toThrow('empty and could not be clipped')
    expect(calls.some((url) => url.endsWith('/uploads'))).toBe(false)
  })
  it('sanitizes and truncates long image filenames to at most 255 characters while preserving extension', async () => {
    const uploadedFilenames: string[] = []
    const longBase = 'a'.repeat(300)
    const longUrl = `https://cdn.example.com/${longBase}.jpeg`
    const trailingSlashUrl = 'https://cdn.example.com/images/'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (url === longUrl || url === trailingSlashUrl) return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/jpeg' } })
      if (url.endsWith('/sync/context')) return json(context)
      if (url.endsWith('/uploads')) {
        uploadedFilenames.push(JSON.parse(String(init.body)).filename)
        return json({ uploadId: `media-${uploadedFilenames.length}` })
      }
      return json({ id: url.endsWith('/notes') ? JSON.parse(String(init.body)).id : 'media-1' })
    }))
    await createClip('https://notes.example.com', 'token', { title: 'Names', text: '', pageUrl: '', imageUrls: [longUrl, trailingSlashUrl] }, 'filename-clip', memory())
    expect(uploadedFilenames).toHaveLength(2)
    expect(uploadedFilenames[0]!.length).toBe(255)
    expect(uploadedFilenames[0]!.endsWith('.jpeg')).toBe(true)
    expect(uploadedFilenames[1]).toBe('clipped-image')
  })
  it('trims server and token inputs and rejects whitespace-only tokens', async () => {
    const store = memory()
    const authHeaders: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('/sync/context')) {
        authHeaders.push(new Headers(init.headers).get('authorization') ?? '')
        return json(context)
      }
      return json({ message: 'Lost ack' }, 500)
    }))
    await expect(createClip('https://notes.example.com', '   ', { title: 'Blank', text: '', pageUrl: '' }, 'blank-token', store)).rejects.toThrow('personal access token')
    await expect(createClip('  https://notes.example.com  ', '  trimmed-token  ', { title: 'Trimmed', text: 'Body', pageUrl: '' }, 'trim-clip', store)).rejects.toThrow('Lost ack')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input)
      if (url.endsWith('/sync/context')) {
        authHeaders.push(new Headers(init.headers).get('authorization') ?? '')
        return json(context)
      }
      return json({ id: 'trim-clip' })
    }))
    await retryClip('  https://notes.example.com  ', 'trimmed-token', 'trim-clip', store)
    expect(authHeaders).toEqual(['Bearer trimmed-token', 'Bearer trimmed-token'])
    expect(await store.load()).toBeNull()
  })
})
