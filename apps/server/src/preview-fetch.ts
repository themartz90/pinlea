import { Resolver } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import ipaddr from 'ipaddr.js'
import { parse } from 'node-html-parser'
import sharp from 'sharp'
import { validSignature } from './media-signature'

export function publicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address)
    if (parsed.range() !== 'unicast') return false
    // Mapped IPv4 uses the IPv4 policy; native IPv6 is limited to 2000::/3.
    return parsed.kind() === 'ipv4' || (parsed.toByteArray()[0]! & 0xe0) === 0x20
  } catch { return false }
}
export function previewDestination(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || value.length > 2048) throw new Error('Unsupported destination')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(host) && !publicAddress(host)) throw new Error('Private destination')
  url.hash = ''
  return url
}
export async function resolvePreviewHost(host: string, signal: AbortSignal): Promise<string[]> {
  host = host.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(host)) return [host]
  const resolver = new Resolver({ timeout: 1500, tries: 1 })
  const cancel = () => resolver.cancel()
  signal.throwIfAborted(); signal.addEventListener('abort', cancel, { once: true })
  try {
    const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)])
    signal.throwIfAborted()
    return results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
  } finally { signal.removeEventListener('abort', cancel) }
}
export type PreviewResponse = { status: number; location?: string; type: string; body: Buffer }
export function requestPreview(url: URL, address: string, limit: number, signal: AbortSignal): Promise<PreviewResponse> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET', agent: false, family: ipaddr.parse(address).kind() === 'ipv6' ? 6 : 4, signal,
      headers: { 'user-agent': 'Pinlea-LinkPreview/1.0', accept: 'text/html,image/png,image/jpeg,image/webp', 'accept-encoding': 'identity' },
      lookup: (_host, _options, callback) => callback(null, address, ipaddr.parse(address).kind() === 'ipv6' ? 6 : 4),
      maxHeaderSize: 16384
    }, response => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if ([301, 302, 303, 307, 308].includes(status) && location) { response.destroy(); resolve({ status, location, type: '', body: Buffer.alloc(0) }); return }
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') { response.destroy(); reject(new Error('Unsupported encoding')); return }
      if (Number(response.headers['content-length']) > limit) { response.destroy(); reject(new Error('Response too large')); return }
      const chunks: Buffer[] = []; let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limit) { response.destroy(); reject(new Error('Response too large')); return }
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolve({ status, type: String(response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase(), body: Buffer.concat(chunks) }))
    })
    request.on('error', reject); request.end()
  })
}
export async function fetchPreviewResource(value: string, limit: number, signal: AbortSignal, dependencies = { resolve: resolvePreviewHost, request: requestPreview }): Promise<PreviewResponse & { url: URL }> {
  let url = previewDestination(value)
  for (let redirect = 0; redirect <= 3; redirect++) {
    signal.throwIfAborted()
    const addresses = await dependencies.resolve(url.hostname, signal)
    signal.throwIfAborted()
    if (!addresses.length || addresses.some(address => !publicAddress(address))) throw new Error('Private destination')
    const response = await dependencies.request(url, addresses[0]!, limit, signal)
    if (response.location) { url = previewDestination(new URL(response.location, url).href); continue }
    if (response.status < 200 || response.status >= 300) throw new Error('Preview unavailable')
    return { ...response, url }
  }
  throw new Error('Too many redirects')
}
export function parsePreview(html: string, url: URL) {
  const document = parse(html, { blockTextElements: { script: true, style: true, pre: true } })
  const meta = (key: string) => document.querySelectorAll('meta').find(node => (node.getAttribute('property') ?? node.getAttribute('name') ?? '').toLowerCase() === key)?.getAttribute('content')
  // eslint-disable-next-line no-control-regex -- Strip control characters from untrusted page metadata.
  const clean = (value: string | undefined, length: number) => (value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, length)
  const title = clean(meta('og:title') || meta('twitter:title') || document.querySelector('title')?.text, 240)
  const description = clean(meta('og:description') || meta('description'), 500)
  const image = meta('og:image') || meta('twitter:image')
  let imageUrl: string | null = null
  try { imageUrl = image ? new URL(image, url).href : null } catch { /* Keep usable text metadata. */ }
  return { title, description, image: imageUrl }
}
export type FetchedPreview = { title: string; description: string; image: Buffer | null; status: 'ready' | 'unavailable' }
export async function fetchLinkPreview(url: string, resource = fetchPreviewResource): Promise<FetchedPreview> {
  const controller = new AbortController()
  const deadline = Date.now() + 8000
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const page = await resource(url, 524288, controller.signal)
    if (page.type !== 'text/html' && page.type !== 'application/xhtml+xml') throw new Error('Unsupported page')
    const metadata = parsePreview(page.body.toString('utf8'), page.url)
    controller.signal.throwIfAborted()
    let image: Buffer | null = null
    if (metadata.image) try {
      const result = await resource(metadata.image, 2097152, controller.signal)
      if (['image/png', 'image/jpeg', 'image/webp'].includes(result.type) && validSignature('image', result.type, result.body)) {
        controller.signal.throwIfAborted()
        if (Date.now() >= deadline) throw new Error('Preview timed out')
        const source = sharp(result.body, { limitInputPixels: 16_000_000, pages: 1, failOn: 'error' }).timeout({ seconds: Math.max(1, Math.ceil((deadline - Date.now()) / 1000)) })
        const info = await source.metadata()
        if (['png', 'jpeg', 'webp'].includes(info.format ?? '')) {
          const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
          controller.signal.throwIfAborted()
          const bytes = await source.resize(320, 200, { fit: 'cover', withoutEnlargement: true }).jpeg({ quality: 75 }).timeout({ seconds }).toBuffer()
          if (bytes.length <= 102400) image = bytes
        }
      }
    } catch { /* A missing thumbnail does not discard the page title. */ }
    return { title: metadata.title || new URL(url).hostname, description: metadata.description, image, status: 'ready' }
  } catch { return { title: new URL(url).hostname, description: '', image: null, status: 'unavailable' } }
  finally { clearTimeout(timer) }
}
