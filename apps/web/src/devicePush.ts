import type { PushSubscription as AccountSubscription } from '@openkeep/contracts'
import { api, getCapabilities } from './api'

const storageKey = 'openkeep-device-push'

async function endpointHash(endpoint: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function rememberDevicePush(accountId: string, id: string, endpoint: string) {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ accountId, id, hash: await endpointHash(endpoint) }))
  } catch { /* Push delivery still works when local storage is unavailable. */ }
}

export async function hasDevicePush(accountId: string, registration: ServiceWorkerRegistration | undefined) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    if (saved?.accountId !== accountId || !registration?.pushManager) return false
    const subscription = await registration.pushManager.getSubscription()
    if (!subscription || await endpointHash(subscription.endpoint) !== saved.hash) return false
    const [capabilities, result] = await Promise.all([
      getCapabilities(), api<{ subscriptions: AccountSubscription[] }>('/api/v1/push/subscriptions')
    ])
    return capabilities.push.enabled && result.subscriptions.some(item => item.id === saved.id)
  } catch { return false }
}
