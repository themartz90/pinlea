type Guard = { flush?: () => Promise<unknown>; blocked: () => boolean | Promise<boolean> }
const guards = new Set<Guard>()
let ready = false
let mutations = 0
let lock: { id: string; wasInert: boolean; approved: boolean; timer: ReturnType<typeof setTimeout> } | null = null

export function registerUpdateGuard(guard: Guard) { guards.add(guard); return () => { guards.delete(guard) } }
export function setUpdateClientReady(value: boolean) { ready = value }
export function beginUpdateMutation() {
  mutations++
  let finished = false
  return () => { if (!finished) { mutations--; finished = true } }
}
export function releaseUpdate(id?: string) {
  if (!lock || (id && lock.id !== id)) return
  clearTimeout(lock.timer)
  document.body.inert = lock.wasInert
  lock = null
}
async function safe() {
  if (!ready) return false
  await Promise.all([...guards].map((guard) => guard.flush?.()))
  const blocked = await Promise.all([...guards].map((guard) => guard.blocked()))
  return ready && mutations === 0 && !blocked.some(Boolean)
}
export async function prepareUpdate(id: string) {
  if (lock && lock.id !== id) return false
  if (!lock) {
    lock = { id, wasInert: document.body.inert, approved: false, timer: setTimeout(() => releaseUpdate(id), 25000) }
    document.body.inert = true
  }
  try {
    const allowed = await safe()
    if (!lock || lock.id !== id) return false
    lock.approved = allowed
    if (!allowed) releaseUpdate(id)
    return allowed
  } catch { releaseUpdate(id); return false }
}
export async function confirmUpdate(id: string) { return lock?.id === id && await prepareUpdate(id) }
export function hasPreparedUpdate() { return lock?.approved === true }
