export const cachedUserKey = 'openkeep-current-user'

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
