import type { User } from '@openkeep/contracts'

export const cachedUserKey = 'openkeep-current-user'

export function cachedUser(): User | null {
  try {
    const user = JSON.parse(localStorage.getItem(cachedUserKey) ?? 'null') as User | null
    return user && typeof user.id === 'string' && user.id && typeof user.displayName === 'string'
      && typeof user.username === 'string' && user.preferences && typeof user.preferences === 'object'
      && Number.isInteger(user.preferencesRevision) ? user : null
  } catch { return null }
}

export function clearCachedUser() {
  try { localStorage.removeItem(cachedUserKey) } catch { /* Storage can be disabled. */ }
}

export function cacheUser(user: User) {
  try {
    localStorage.setItem(cachedUserKey, JSON.stringify(user))
    return true
  } catch {
    // A failed cache write must never change which account was authenticated.
    // Keep an existing offline copy only when it belongs to that same account.
    if (cachedUser()?.id !== user.id) clearCachedUser()
    return false
  }
}

export type AccountBinding = { accountId: string; active: boolean }
let current: AccountBinding | null = null

export function bindAccount(binding: AccountBinding) { current = binding }
export function unbindAccount(binding: AccountBinding) { if (current === binding) current = null }
export function currentAccountBinding() { return current }

export function accountResourceUrl(path: string, fallbackAccountId?: string) {
  return `${path}${path.includes('?') ? '&' : '?'}accountId=${encodeURIComponent(current?.accountId ?? fallbackAccountId ?? 'unbound')}`
}

export function accountChangedError() {
  return new Error('The account changed. Pending work remains in its original account. Log in to that account to sync.')
}

export function assertAccountBinding(binding: AccountBinding | null) {
  if (binding && (!binding.active || current !== binding)) throw accountChangedError()
}
