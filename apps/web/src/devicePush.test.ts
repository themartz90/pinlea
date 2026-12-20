import { afterEach, expect, it, vi } from 'vitest'
import { hasDevicePush, rememberDevicePush } from './devicePush'

afterEach(() => vi.unstubAllGlobals())

it('uses background push only for the matching active browser and account subscription', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  })
  let enabled = true
  let ids = ['sub-a']
  vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path.endsWith('/capabilities')
    ? { push: { enabled } } : { subscriptions: ids.map(id => ({ id })) })))
  const endpoint = 'https://push.example.test/device'
  const getSubscription = vi.fn<() => Promise<{ endpoint: string } | null>>().mockResolvedValue({ endpoint })
  const registration = { pushManager: { getSubscription } } as unknown as ServiceWorkerRegistration
  await rememberDevicePush('account-a', 'sub-a', endpoint)
  expect([...values.values()].join('')).not.toContain(endpoint)
  expect(await hasDevicePush('account-a', registration)).toBe(true)
  expect(await hasDevicePush('account-b', registration)).toBe(false)
  enabled = false
  expect(await hasDevicePush('account-a', registration)).toBe(false)
  enabled = true
  ids = []
  expect(await hasDevicePush('account-a', registration)).toBe(false)
  ids = ['sub-a']
  getSubscription.mockResolvedValue({ endpoint: endpoint + '-replaced' })
  expect(await hasDevicePush('account-a', registration)).toBe(false)
  getSubscription.mockResolvedValue(null)
  expect(await hasDevicePush('account-a', registration)).toBe(false)
})
