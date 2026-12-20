import './popup.css'
import { clipServer, createClip, retryClip, type ClipInput, type PendingClip } from './capture'
import { clipStore } from './pending'

function field<T extends HTMLElement>(id: string) { return document.getElementById(id) as T }
const server = field<HTMLInputElement>('server')
const token = field<HTMLInputElement>('token')
const title = field<HTMLInputElement>('title')
const text = field<HTMLTextAreaElement>('text')
const url = field<HTMLInputElement>('url')
const images = field<HTMLFieldSetElement>('images')
const status = field<HTMLParagraphElement>('status')
const button = field<HTMLButtonElement>('capture')
const discard = field<HTMLButtonElement>('discard')
let pending: PendingClip | null = null
let loading = true; let busy = false; let settingsEdited = false; let captureEdited = false
let savedPayload: string | null = null

function input(): ClipInput {
  return { title: title.value, text: text.value, pageUrl: url.value,
    imageUrls: [...images.querySelectorAll('input:checked')].map((value) => (value as HTMLInputElement).value) }
}
function showImages(sources: string[], selected: boolean) {
  images.querySelectorAll('label').forEach((label) => label.remove())
  for (const source of sources) {
    let name: string
    try { name = new URL(source).pathname.split('/').pop() || 'Image' } catch { continue }
    const label = document.createElement('label'); const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'; checkbox.value = source; checkbox.checked = selected
    label.append(checkbox, ` ${name}`); images.append(label)
  }
}
function render() {
  title.readOnly = text.readOnly = url.readOnly = Boolean(pending) || busy
  images.disabled = Boolean(pending) || busy
  discard.hidden = !pending; discard.disabled = busy || loading
  button.textContent = pending ? 'Retry pending clip' : 'Save to Pinlea'
  button.disabled = loading || busy || (!pending && savedPayload === JSON.stringify(input()))
  field('pending-status').textContent = pending ? `Pending clip for ${pending.server}. Retry it before starting another.` : ''
}
function showPending() {
  if (!pending) return
  title.value = pending.input.title; text.value = pending.input.text; url.value = pending.input.pageUrl
  showImages(pending.input.imageUrls ?? [], true)
}
for (const element of [server, token]) element.addEventListener('input', () => { settingsEdited = true; savedPayload = null; render() })
for (const element of [title, text, url, images]) element.addEventListener('input', () => { captureEdited = true; render() })

function originOf(value: string) {
  try {
    const parsed = new URL(value)
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : null
  } catch {
    return null
  }
}
async function ensureOriginPermissions(origins: string[], deniedMessage = 'Site access was not granted.') {
  const patterns = [...new Set(origins.filter(Boolean).map((origin) => `${origin}/*`))]
  if (!patterns.length || typeof chrome === 'undefined' || !chrome.permissions?.contains || !chrome.permissions?.request) return
  const checks = await Promise.all(patterns.map(async (pattern) => ({
    pattern,
    granted: await chrome.permissions.contains({ origins: [pattern] })
  })))
  const missing = checks.filter((entry) => !entry.granted).map((entry) => entry.pattern)
  if (!missing.length) return
  const granted = await chrome.permissions.request({ origins: missing })
  if (!granted) throw new Error(deniedMessage)
}
field('save-settings').addEventListener('click', async () => {
  try {
    const trimmedServer = server.value.trim()
    const trimmedToken = token.value.trim()
    if (!trimmedServer) throw new Error('Enter a server address before saving settings.')
    if (!trimmedToken) throw new Error('Enter a personal access token before saving settings.')
    const origin = clipServer(trimmedServer)
    await ensureOriginPermissions([origin], 'Server access was not granted. Settings were not saved.')
    server.value = origin
    token.value = trimmedToken
    await chrome.storage.local.set({ server: origin, token: trimmedToken })
    status.textContent = 'Settings saved in this extension.'
  } catch (cause) { status.textContent = cause instanceof Error ? cause.message : 'Settings could not be saved.' }
})
button.addEventListener('click', async () => {
  const trimmedServer = server.value.trim()
  const trimmedToken = token.value.trim()
  if (!trimmedServer) { status.textContent = 'Enter a server address in Server and token first.'; return }
  if (!trimmedToken) { status.textContent = 'Enter a personal access token in Server and token first.'; return }
  busy = true; render(); status.textContent = 'Saving to Pinlea…'
  const captured = pending?.input ?? input()
  try {
    const serverOrigin = clipServer(trimmedServer)
    const imageOrigins = (captured.imageUrls ?? []).map(originOf).filter((value): value is string => value !== null)
    await ensureOriginPermissions([serverOrigin, ...imageOrigins], 'Access to the server or selected image hosts was not granted.')
    if (pending) await retryClip(trimmedServer, trimmedToken, pending.key)
    else await createClip(trimmedServer, trimmedToken, captured)
    pending = null; savedPayload = JSON.stringify(captured)
    status.textContent = 'Saved to Pinlea.'
  } catch (cause) {
    pending = await clipStore.load().catch(() => pending)
    showPending()
    status.textContent = cause instanceof Error ? cause.message : 'The page could not be clipped.'
  } finally { busy = false; render() }
})
discard.addEventListener('click', async () => {
  if (!pending || !window.confirm('This clip may already be saved. Discarding its retry can create a duplicate if you save it again. Discard the pending retry?')) return
  const key = pending.key
  try {
    await clipStore.exclusive(() => clipStore.clear(key)); pending = null; savedPayload = null
    status.textContent = 'The pending retry was discarded.'; render()
  } catch { status.textContent = 'The pending clip could not be discarded. Try again.' }
})

async function initialise() {
  try {
    const stored = await chrome.storage.local.get(['server', 'token'])
    if (!settingsEdited) {
      server.value = typeof stored.server === 'string' ? stored.server : ''
      token.value = typeof stored.token === 'string' ? stored.token : ''
    }
    pending = await clipStore.load()
    if (pending) { showPending(); return }
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab?.id) throw new Error('No page')
      const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({
        title: document.title, text: window.getSelection()?.toString() ?? '', url: location.href,
        images: [...new Set([...document.images].map((image) => image.currentSrc || image.src).filter(Boolean))].slice(0, 10)
      }) })
      const page = result[0]?.result
      if (page && !captureEdited) { title.value = page.title; text.value = page.text; url.value = page.url; showImages(page.images, false) }
    } catch { status.textContent = 'This browser page cannot be clipped automatically. Enter text manually or open another page. Server settings are still available.' }
  } catch { status.textContent = 'Local clip storage could not be opened. Server settings are still available.' }
  finally { loading = false; render() }
}
render(); void initialise()
