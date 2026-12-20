import type { PendingClip } from './capture'

export interface ClipStore {
  load(): Promise<PendingClip | null>
  save(value: PendingClip): Promise<void>
  clear(key: string): Promise<void>
  exclusive<T>(work: () => Promise<T>): Promise<T>
}

let opening: Promise<IDBDatabase> | undefined
function open() {
  return opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('openkeep-clipper', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('pending')
    request.onerror = () => { opening = undefined; reject(request.error) }
    request.onsuccess = () => resolve(request.result)
  })
}
async function transaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore, result: (value: T) => void) => void) {
  const db = await open()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('pending', mode, mode === 'readwrite' ? { durability: 'strict' } : {})
    let value: T
    tx.oncomplete = () => resolve(value)
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('The pending clip could not be saved on this device.'))
    work(tx.objectStore('pending'), (result) => { value = result })
  })
}
export const clipStore: ClipStore = {
  load: () => transaction<PendingClip | null>('readonly', (store, result) => { const request = store.get('capture'); request.onsuccess = () => result(request.result ?? null) }),
  save: (value) => transaction<void>('readwrite', (store) => { store.put(value, 'capture') }),
  clear: (key) => transaction<void>('readwrite', (store) => { const request = store.get('capture'); request.onsuccess = () => { if (request.result?.key === key) store.delete('capture') } }),
  exclusive: async (work) => {
    if (!navigator.locks) throw new Error('This browser cannot safely coordinate pending clips. Use a current Chromium browser.')
    return navigator.locks.request('openkeep-clipper-capture', work)
  }
}
