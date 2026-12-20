const shell = __OPENKEEP_SHELL__
const shellCache = `openkeep-shell-${shell.id}`
const completeKey = '/__openkeep-shell-complete__'
let staging
const clientShells = new Map()

async function completeCache(name) {
  if (name && await caches.match(completeKey, { cacheName: name })) {
    return { match: (request) => caches.match(request, { cacheName: name }) }
  }
}

async function stageShell() {
  const cache = await caches.open(shellCache)
  if (await cache.match(completeKey)) return
  try {
    for (const file of shell.files) {
      const response = await fetch(file.url, { cache: 'no-store' })
      if (!response.ok) throw new Error('A required shell file is unavailable.')
      const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())
      const actual = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
      if (actual !== file.sha256) throw new Error('A required shell file belongs to another build.')
      await cache.put(file.url, response)
    }
    await cache.put(completeKey, new Response(shell.id))
  } catch (cause) { await caches.delete(shellCache); throw cause }
}
function ensureShell() { return staging ??= stageShell().finally(() => { staging = undefined }) }
async function recoverShell() {
  if (staging) await staging
  if (await completeCache(shellCache)) return true
  const authenticated = await fetch('/api/v1/me', { cache: 'no-store', credentials: 'same-origin' }).then((response) => response.status === 200).catch(() => false)
  if (!authenticated) return false
  await ensureShell()
  return Boolean(await completeCache(shellCache))
}
self.addEventListener('install', (event) => { event.waitUntil(ensureShell()) })

function askClient(client, type, requestId) {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    const timer = setTimeout(async () => {
      channel.port1.close()
      resolve(!(await self.clients.get(client.id)))
    }, 3000)
    channel.port1.onmessage = (event) => {
      clearTimeout(timer); channel.port1.close(); resolve(event.data?.ready === true)
    }
    client.postMessage({ type, requestId }, [channel.port2])
  })
}
async function appClients() {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return clients.filter((client) => {
    const url = new URL(client.url)
    return url.origin === self.location.origin && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/test/')
  })
}
let activating = false
async function activateUpdate(port) {
  if (activating) { port?.postMessage({ ready: false }); return }
  activating = true
  const requestId = crypto.randomUUID()
  const deadline = performance.now() + 15000
  const prepared = new Map()
  let accepted = false
  try {
    if (!(await recoverShell())) return
    for (let pass = 0; pass < 3; pass++) {
      const clients = await appClients()
      const fresh = clients.filter((client) => !prepared.has(client.id))
      for (const client of fresh) prepared.set(client.id, client)
      if (!(await Promise.all(fresh.map((client) => askClient(client, 'prepare-openkeep-update', requestId)))).every(Boolean)) return
      const latest = await appClients()
      if (latest.some((client) => !prepared.has(client.id))) continue
      if (!(await Promise.all(latest.map((client) => askClient(client, 'confirm-openkeep-update', requestId)))).every(Boolean)) return
      if ((await appClients()).some((client) => !prepared.has(client.id))) continue
      if (performance.now() > deadline) return
      await self.skipWaiting()
      accepted = true
      return
    }
  } finally {
    if (!accepted) for (const client of prepared.values()) client.postMessage({ type: 'release-openkeep-update', requestId })
    port?.postMessage({ ready: accepted })
    activating = false
  }
}
self.addEventListener('message', (event) => {
  if (event.data?.type === 'activate-openkeep-update') event.waitUntil(activateUpdate(event.ports[0]))
  if (event.data?.type === 'warm-openkeep-shell') event.waitUntil(ensureShell().catch(() => {}))
})
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await recoverShell()
    const keys = (await caches.keys()).filter((key) => key.startsWith('openkeep-shell-') && key !== shellCache)
    const previousBuilds = []
    for (const key of keys) if (await (await caches.open(key)).match(completeKey)) previousBuilds.push(key)
    const previous = previousBuilds.at(-1)
    await Promise.all(keys.filter((key) => key !== previous).map((key) => caches.delete(key)))
    await self.clients.claim()
  })())
})
self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return
  event.respondWith((async () => {
    const clientId = event.resultingClientId || event.clientId
    const candidates = [...new Set([clientShells.get(clientId), shellCache, ...(await caches.keys()).filter((key) => key.startsWith('openkeep-shell-')).reverse()])]
    for (const name of candidates) {
      const cache = await completeCache(name)
      if (!cache) continue
      const cached = await cache.match(request.mode === 'navigate' ? '/' : request, request.mode === 'navigate' ? undefined : { ignoreSearch: true })
      if (cached) {
        if (request.mode === 'navigate' && clientId) {
          const live = new Set((await appClients()).map((client) => client.id))
          for (const id of clientShells.keys()) if (!live.has(id)) clientShells.delete(id)
          clientShells.set(clientId, name)
        }
        return cached
      }
      if (request.mode !== 'navigate' && !url.pathname.startsWith('/assets/')) break
    }
    return fetch(request)
  })())
})

self.addEventListener('push', (event) => {
  let data
  try { data = event.data ? event.data.json() : {} } catch { data = {} }
  event.waitUntil(self.registration.showNotification('Pinlea reminder', {
    body: 'You have a reminder in Pinlea.',
    data: { url: typeof data.url === 'string' && data.url === '/reminders' ? data.url : '/reminders' },
    tag: typeof data.reminderId === 'string' ? `openkeep-${data.reminderId}-${data.occurrenceAt ?? ''}` : undefined
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  // Opening the reminder must leave any editor and pending uploads in the current tab intact.
  event.waitUntil(self.clients.openWindow('/reminders'))
})
