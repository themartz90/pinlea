import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { fetchLinkPreview, fetchPreviewResource, parsePreview, previewDestination, publicAddress, requestPreview } from '../src/preview-fetch'
import { singlePreviewUrl } from '@openkeep/contracts'

describe('preview destination boundary', () => {
  it.each(['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2002:7f00:1::', '64:ff9b::7f00:1', '4000::1', '100::1', '1::1'])('rejects nonpublic address %s', address => expect(publicAddress(address)).toBe(false))
  it.each(['https://127.1/', 'http://0x7f000001/', 'http://2130706433/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd', 'https://user:pass@example.com/', 'https://example.com:8443/'])('rejects unsafe URL %s', url => expect(() => previewDestination(url)).toThrow())
  it('extracts the first safe written web URL and removes fragments', () => {
    expect(singlePreviewUrl(' https://example.com/a#private ')).toBe('https://example.com/a')
    expect(singlePreviewUrl('See https://example.com.')).toBe('https://example.com/')
    expect(singlePreviewUrl('https://example.com/a https://example.com/b')).toBe('https://example.com/a')
    expect(singlePreviewUrl('https://user:pass@example.com')).toBeNull()
    expect(singlePreviewUrl('https://example.com:8443/private')).toBeNull()
  })
  it('pins a validated address and revalidates each redirect without making a private request', async () => {
    const request = vi.fn().mockResolvedValueOnce({ status: 302, location: 'http://internal.example/', type: '', body: Buffer.alloc(0) })
    const resolve = vi.fn().mockResolvedValueOnce(['93.184.215.14']).mockResolvedValueOnce(['10.0.0.1'])
    await expect(fetchPreviewResource('https://example.com', 1024, new AbortController().signal, { resolve, request })).rejects.toThrow('Private destination')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0]![1]).toBe('93.184.215.14')
  })
  it('rejects mixed public/private DNS results before contacting either address', async () => {
    const request = vi.fn()
    await expect(fetchPreviewResource('https://example.com', 1024, new AbortController().signal, { resolve: async () => ['93.184.215.14', '::1'], request })).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('bounds redirects and refuses aborted requests', async () => {
    const request = vi.fn().mockResolvedValue({ status: 302, location: '/again', type: '', body: Buffer.alloc(0) })
    await expect(fetchPreviewResource('https://example.com', 10, new AbortController().signal, { resolve: async () => ['93.184.215.14'], request })).rejects.toThrow('Too many redirects')
    expect(request).toHaveBeenCalledTimes(4)
    const controller = new AbortController(); controller.abort()
    await expect(fetchPreviewResource('https://example.com', 10, controller.signal, { resolve: vi.fn(), request })).rejects.toThrow()
  })
  it('parses inert metadata, relative images and fallback titles', () => {
    expect(parsePreview('<title>Fallback &amp; title</title><meta property="og:title" content="A &amp; B"><meta property="og:image" content="/photo.png"><script>throw new Error()</script>', new URL('https://example.com/a'))).toEqual({ title: 'A & B', description: '', image: 'https://example.com/photo.png' })
    expect(parsePreview('<title>Fallback</title><meta property="og:image" content="http://[broken">', new URL('https://example.com'))).toEqual({ title: 'Fallback', description: '', image: null })
  })
})

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))) })
async function localServer(mode: 'large' | 'slow' | 'normal') {
  const server = createServer((request, response) => {
    if (mode === 'slow') return
    response.setHeader('content-type', 'text/html')
    response.end(mode === 'large' ? 'x'.repeat(2048) : JSON.stringify({ host: request.headers.host, cookie: request.headers.cookie, auth: request.headers.authorization }))
  }); servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return new URL(`http://preview.invalid:${(server.address() as { port: number }).port}/`)
}
it('transport pins DNS, sends no credentials and caps response size', async () => {
  const url = await localServer('normal')
  const result = await requestPreview(url, '127.0.0.1', 1024, new AbortController().signal)
  expect(JSON.parse(result.body.toString())).toEqual({ host: url.host })
  await expect(requestPreview(await localServer('large'), '127.0.0.1', 1024, new AbortController().signal)).rejects.toThrow('Response too large')
})
it('transport aborts a stalled response', async () => {
  await expect(requestPreview(await localServer('slow'), '127.0.0.1', 1024, AbortSignal.timeout(50))).rejects.toThrow()
})

it('stores only a bounded reencoded raster thumbnail and keeps text when an image fails', async () => {
  const buffer = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#abcd12' } }).png().toBuffer()
  const resource = vi.fn().mockResolvedValueOnce({ type: 'text/html', body: Buffer.from('<title>Useful title</title><meta property="og:image" content="/img">'), url: new URL('https://example.com/') }).mockResolvedValueOnce({ type: 'image/png', body: buffer, url: new URL('https://example.com/img') })
  const preview = await fetchLinkPreview('https://example.com/', resource)
  expect(preview.status).toBe('ready'); expect(preview.image!.length).toBeLessThanOrEqual(102400)
  expect(await sharp(preview.image!).metadata()).toMatchObject({ format: 'jpeg', width: 320, height: 200 })
  resource.mockReset().mockResolvedValueOnce({ type: 'text/html', body: Buffer.from('<title>Useful title</title><meta property="og:image" content="/img">'), url: new URL('https://example.com/') }).mockRejectedValueOnce(new Error('Blocked destination'))
  expect(await fetchLinkPreview('https://example.com/', resource)).toMatchObject({ title: 'Useful title', image: null, status: 'ready' })
})
it.each(['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp'])('does not decode SVG mislabeled as %s', async type => {
  const resource = vi.fn().mockResolvedValueOnce({ type: 'text/html', body: Buffer.from('<title>Title</title><meta property="og:image" content="/img">'), url: new URL('https://example.com/') }).mockResolvedValueOnce({ type, body: Buffer.from('<svg/>'), url: new URL('https://example.com/img') })
  expect(await fetchLinkPreview('https://example.com/', resource)).toMatchObject({ title: 'Title', image: null })
})
