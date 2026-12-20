import { readFile } from 'node:fs/promises'
import { createHash, webcrypto } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { resolve } from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import { expect, it, vi } from 'vitest'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
async function fixture(missing: boolean, clientOverrides: Record<string, unknown> = {}) {
  const oldHtml = '<html>Old complete shell</html>'
  const html = '<script src="/assets/app.js"></script><link href="/assets/required.css">'
  const resources = new Map([['/', html], ['/assets/app.js', 'app'], ['/assets/required.css', 'css']])
  const shell = { id: 'new-build', files: [...resources].map(([url, content]) => ({ url, sha256: hash(content) })) }
  const stores = new Map<string, Map<string, Response>>([['openkeep-shell-v2', new Map([['/', new Response(oldHtml)]])]])
  let offline = false
  let authenticated = true
  const path = (value: string | { url: string }) => new URL(typeof value === 'string' ? value : value.url, 'https://notes.test').pathname
  const fetch = async (value: string | { url: string }) => {
    if (offline) throw new TypeError('Synthetic offline')
    const key = path(value)
    if (key === '/api/v1/me') return new Response(null, { status: authenticated ? 200 : 401 })
    return new Response(resources.get(key), { status: missing && key === '/assets/required.css' ? 404 : 200 })
  }
  const caches = {
    has: async (key: string) => stores.has(key),
    keys: async () => [...stores.keys()], delete: async (key: string) => stores.delete(key),
    match: async (key: string | { url: string }, options?: { cacheName?: string }) => {
      const candidates = options?.cacheName ? [stores.get(options.cacheName)] : [...stores.values()]
      for (const store of candidates) if (store?.has(path(key))) return store.get(path(key))!.clone()
      return undefined
    },
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map())
      const store = stores.get(name)!
      return { match: async (key: string | { url: string }) => store.get(path(key))?.clone(), put: async (key: string | { url: string }, value: Response) => { store.set(path(key), value.clone()) },
        addAll: async (keys: string[]) => { for (const key of keys) { const response = await fetch(key); if (!response.ok) throw new Error('Missing asset'); store.set(path(key), response) } } }
    }
  }
  const handlers: Record<string, (event: Record<string, unknown>) => void> = {}
  let activated = false
  const source = (await readFile(resolve('public/sw.js'), 'utf8')).replace('__OPENKEEP_SHELL__', JSON.stringify(shell))
  runInNewContext(source, { self: { location: { origin: 'https://notes.test' }, clients: { matchAll: async () => [], get: async () => undefined, ...clientOverrides }, skipWaiting: async () => { activated = true }, addEventListener: (type: string, handler: typeof handlers[string]) => { handlers[type] = handler } }, caches, fetch, URL, Response, crypto: webcrypto, setTimeout, clearTimeout, MessageChannel, performance })
  let installing!: Promise<void>
  handlers.install!({ waitUntil: (promise: Promise<void>) => { installing = promise } })
  return { stores, handlers, installing, resources, oldHtml, html, activated: () => activated, goOffline: () => { offline = true }, signOut: () => { authenticated = false } }
}

it('discards a failed replacement without mutating the prior complete shell', async () => {
  const test = await fixture(true)
  await expect(test.installing).rejects.toThrow()
  expect(await test.stores.get('openkeep-shell-v2')!.get('/')!.text()).toBe(test.oldHtml)
  expect([...test.stores.keys()]).toEqual(['openkeep-shell-v2'])
})

it('commits the entire shell and keeps navigation immutable when the server changes', async () => {
  const test = await fixture(false)
  await test.installing
  const cache = test.stores.get('openkeep-shell-new-build')!
  expect([...cache.keys()].sort()).toEqual(['/', '/__openkeep-shell-complete__', '/assets/app.js', '/assets/required.css'].sort())
  test.resources.set('/', '<html>Another server build</html>')
  let navigation!: Promise<Response>
  test.handlers.fetch!({ request: { method: 'GET', mode: 'navigate', url: 'https://notes.test/' }, respondWith: (response: Promise<Response>) => { navigation = response }, waitUntil: () => {} })
  expect(await (await navigation).text()).toBe(test.html)
  expect(await cache.get('/')!.clone().text()).toBe(test.html)
})

it('refuses activation if a cleared waiting cache can no longer be completely staged', async () => {
  const test = await fixture(false); await test.installing
  test.stores.delete('openkeep-shell-new-build'); test.resources.delete('/assets/required.css')
  let activating!: Promise<void>; let ready: boolean | undefined
  test.handlers.message!({ data: { type: 'activate-openkeep-update' }, ports: [{ postMessage: (result: { ready: boolean }) => { ready = result.ready } }], waitUntil: (promise: Promise<void>) => { activating = promise } })
  await activating.catch(() => {})
  expect(ready).toBe(false); expect(test.activated()).toBe(false)
})

it('loads another complete shell and pins its unversioned assets to the navigating client', async () => {
  const test = await fixture(false); await test.installing
  test.stores.delete('openkeep-shell-new-build')
  test.stores.set('openkeep-shell-b', new Map([['/__openkeep-shell-complete__', new Response('b')], ['/', new Response('B root')], ['/site.webmanifest', new Response('B manifest')]]))
  test.stores.set('openkeep-shell-partial', new Map([['/', new Response('Incomplete root')]]))
  test.goOffline()
  let response!: Promise<Response>
  test.handlers.fetch!({ request: { method: 'GET', mode: 'navigate', url: 'https://notes.test/' }, resultingClientId: 'tab-b', respondWith: (value: Promise<Response>) => { response = value } })
  expect(await (await response).text()).toBe('B root')
  test.stores.set('openkeep-shell-new-build', new Map([['/__openkeep-shell-complete__', new Response('a')], ['/', new Response('A root')], ['/site.webmanifest', new Response('A manifest')]]))
  test.handlers.fetch!({ request: { method: 'GET', mode: 'cors', url: 'https://notes.test/site.webmanifest' }, clientId: 'tab-b', respondWith: (value: Promise<Response>) => { response = value } })
  expect(await (await response).text()).toBe('B manifest')
})

it('never uses an incomplete cache for an offline navigation', async () => {
  const test = await fixture(false); await test.installing
  test.stores.delete('openkeep-shell-new-build')
  test.stores.set('openkeep-shell-partial', new Map([['/', new Response('Incomplete root')]]))
  test.goOffline()
  let response!: Promise<Response>
  test.handlers.fetch!({ request: { method: 'GET', mode: 'navigate', url: 'https://notes.test/' }, resultingClientId: 'tab-b', respondWith: (value: Promise<Response>) => { response = value } })
  await expect(response).rejects.toThrow('Synthetic offline')
})

it('does not recreate cleared caches for an unauthenticated activation request', async () => {
  const test = await fixture(false); await test.installing
  test.stores.clear(); test.signOut()
  let activating!: Promise<void>; let ready: boolean | undefined
  test.handlers.message!({ data: { type: 'activate-openkeep-update' }, ports: [{ postMessage: (result: { ready: boolean }) => { ready = result.ready } }], waitUntil: (promise: Promise<void>) => { activating = promise } })
  await activating
  expect(ready).toBe(false); expect(test.activated()).toBe(false); expect(test.stores.size).toBe(0)
})

it('opens a reminder without navigating an existing editor away from its pending work', async () => {
  const navigate = vi.fn(), focus = vi.fn(), openWindow = vi.fn(async () => null)
  const test = await fixture(false, { matchAll: async () => [{ url: 'https://notes.test/', navigate, focus }], openWindow })
  await test.installing
  let opened!: Promise<unknown>
  test.handlers.notificationclick!({ notification: { close: vi.fn() }, waitUntil: (promise: Promise<unknown>) => { opened = promise } })
  await opened
  expect(openWindow).toHaveBeenCalledWith('/reminders')
  expect(navigate).not.toHaveBeenCalled()
})
