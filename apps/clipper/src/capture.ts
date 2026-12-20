import { clipStore, type ClipStore } from './pending'

export type ClipInput = { title: string; text: string; pageUrl: string; imageUrls?: string[] }
type Context = { accountId: string; epoch: string | number; lineageStartedAt: string; serverTime: string }
type PreparedImage = { bytes: ArrayBuffer; filename: string; mediaType: string; uploadId?: string; uploaded?: boolean; complete?: boolean }
export type PendingClip = { key: string; server: string; credential: string; input: ClipInput; context?: Context; images: PreparedImage[]; payload?: string }

export function clipServer(value: string) {
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP(S) server address without embedded credentials.')
  return url.origin
}
function sanitizeFilename(rawName: string) {
  let decoded: string
  try { decoded = decodeURIComponent(rawName) } catch { decoded = rawName }
  const cleaned = decoded
    .replaceAll('\\', '/')
    .split('/')
    .pop()!
    .replace(/\p{Cc}|[<>:"/\\|?*]/gu, '_')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'clipped-image'
  if (cleaned.length <= 255) return cleaned
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0 && dot < cleaned.length - 1) {
    const ext = cleaned.slice(dot)
    if (ext.length < 255) return `${cleaned.slice(0, 255 - ext.length)}${ext}`
  }
  return cleaned.slice(0, 255)
}
async function credential(token: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
async function clipRequest<T>(pending: PendingClip, token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  if (pending.context) {
    headers.set('openkeep-account-id', pending.context.accountId)
    headers.set('sync-epoch', String(pending.context.epoch))
    headers.set('operation-origin-epoch', String(pending.context.epoch))
    headers.set('operation-queued-at', pending.context.serverTime)
  }
  const response = await fetch(`${pending.server}${path}`, { ...init, credentials: 'omit', headers })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.message ?? `Pinlea returned ${response.status}.`)
  return body as T
}
async function downloadImage(url: string) {
  const source = new URL(url)
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) throw new Error('Images must use HTTP(S) addresses without embedded credentials.')
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' })
  if (!response.ok) throw new Error('An image could not be downloaded.')
  const mediaType = (response.headers.get('content-type')?.split(';')[0] ?? '').trim().toLowerCase()
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mediaType)) throw new Error('Only PNG, JPEG, and WebP images can be clipped.')
  const limit = 10 * 1024 * 1024
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > limit) throw new Error('An image exceeds the 10 MiB limit.')
  const chunks: Uint8Array[] = []
  let total = 0
  if (response.body) {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > limit) {
        await reader.cancel()
        throw new Error('An image exceeds the 10 MiB limit.')
      }
      chunks.push(value)
    }
  } else {
    const content = new Uint8Array(await response.arrayBuffer())
    if (content.length > limit) throw new Error('An image exceeds the 10 MiB limit.')
    chunks.push(content)
  }
  const bytes = await new Blob(chunks.map((chunk) => Uint8Array.from(chunk))).arrayBuffer()
  if (bytes.byteLength === 0) throw new Error('An image was empty and could not be clipped.')
  return { bytes, mediaType, filename: sanitizeFilename(new URL(url).pathname.split('/').pop() ?? '') }
}

async function resume(pending: PendingClip, server: string, token: string, store: ClipStore) {
  if (clipServer(server) !== pending.server) throw new Error('Retry this clip on its original server or explicitly discard it first.')
  if (!pending.context && await credential(token) !== pending.credential) throw new Error('Use the original token to bind this pending clip, or explicitly discard it first.')
  const current = await clipRequest<Context>(pending, token, '/api/v1/sync/context')
  if (pending.context && (current.accountId !== pending.context.accountId || String(current.epoch) !== String(pending.context.epoch))) throw new Error('The account or restored server differs from this pending clip. It has not been redirected.')
  if (!pending.context) { pending.context = current; await store.save(pending) }
  if (!pending.payload) {
    for (const [index, source] of (pending.input.imageUrls ?? []).entries()) {
      if (!pending.images[index]) { pending.images[index] = await downloadImage(source); await store.save(pending) }
    }
    for (const [index, image] of pending.images.entries()) {
      if (!image.uploadId) {
        const staged = await clipRequest<{ uploadId: string }>(pending, token, '/api/v1/uploads', {
          method: 'POST', headers: { 'idempotency-key': `${pending.key}-stage-${index}`, 'content-type': 'application/json' },
          body: JSON.stringify({ filename: image.filename, mediaType: image.mediaType, kind: 'image', size: image.bytes.byteLength })
        })
        image.uploadId = staged.uploadId; await store.save(pending)
      }
      if (!image.uploaded) {
        await clipRequest(pending, token, `/api/v1/uploads/${image.uploadId}/content`, { method: 'PUT', headers: { 'content-type': image.mediaType }, body: image.bytes })
        image.uploaded = true; await store.save(pending)
      }
      if (!image.complete) {
        await clipRequest(pending, token, `/api/v1/uploads/${image.uploadId}/complete`, { method: 'POST', headers: { 'idempotency-key': `${pending.key}-complete-${index}` } })
        image.complete = true; await store.save(pending)
      }
    }
    const lines = [pending.input.text, pending.input.pageUrl].filter(Boolean).join('\n\n').split(/\r\n|\r|\n/)
    const paragraphs = lines.map((text, index) => {
      if (!text) return { type: 'paragraph' }
      const sourceLink = index === lines.length - 1 && text === pending.input.pageUrl && /^https?:\/\//i.test(text)
      const marks = sourceLink ? [{ type: 'link', attrs: { href: text } }] : undefined
      return { type: 'paragraph', content: [{ type: 'text', text, marks }] }
    })
    pending.payload = JSON.stringify({ id: pending.key, type: 'text', title: pending.input.title,
      content: { format: 'json', value: { version: 1, document: { type: 'doc', content: paragraphs } } },
      attachmentIds: pending.images.map((image) => image.uploadId) })
    await store.save(pending)
  }
  const saved = await clipRequest<{ id: string }>(pending, token, '/api/v1/notes', { method: 'POST', headers: { 'idempotency-key': pending.key, 'content-type': 'application/json' }, body: pending.payload })
  if (saved.id !== pending.key) throw new Error('The server did not confirm this pending clip. It remains saved for retry.')
  await store.clear(pending.key)
  return saved
}
export async function createClip(server: string, token: string, input: ClipInput, operationId: string = crypto.randomUUID(), store: ClipStore = clipStore) {
  const trimmedServer = server.trim()
  const trimmedToken = token.trim()
  if (!trimmedToken) throw new Error('Enter a personal access token before clipping.')
  return store.exclusive(async () => {
    if (await store.load()) throw new Error('A pending clip is already saved. Retry or discard it before starting another.')
    if ((input.imageUrls?.length ?? 0) > 10) throw new Error('A clip can include at most ten images.')
    const pending: PendingClip = { key: operationId, server: clipServer(trimmedServer), credential: await credential(trimmedToken), input: structuredClone(input), images: [] }
    await store.save(pending)
    return resume(pending, trimmedServer, trimmedToken, store)
  })
}
export async function retryClip(server: string, token: string, key: string, store: ClipStore = clipStore) {
  const trimmedServer = server.trim()
  const trimmedToken = token.trim()
  if (!trimmedToken) throw new Error('Enter a personal access token before clipping.')
  return store.exclusive(async () => {
    const pending = await store.load()
    if (!pending || pending.key !== key) throw new Error('This clip was completed or discarded in another window. Reopen the popup to refresh it.')
    return resume(pending, trimmedServer, trimmedToken, store)
  })
}
