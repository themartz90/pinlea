import { useEffect, useRef, useState } from 'react'
import type { Note } from '@openkeep/contracts'
import { consumeDraft, type AccountDatabase, type DraftReceipt, type LocalDraft } from './local'
import { registerUpdateGuard } from './updateSafety'

export function useDraft(db: AccountDatabase, key: string, noteId: string, baseNote: Note | null, values: Record<string, unknown>, dirty: boolean, recovered?: LocalDraft | null, timestamp = () => new Date().toISOString(), baseEpoch?: number | string, paused = false) {
  const draftKey = useRef(recovered?.key ?? key)
  const expectedToken = useRef(recovered?.token)
  const origin = useRef<{ epoch?: number | string | undefined; queuedAt: string } | null>(recovered ? { epoch: recovered.epoch, queuedAt: recovered.queuedAt ?? recovered.updatedAt } : baseNote ? { epoch: baseEpoch, queuedAt: timestamp() } : null)
  const current = useRef({ values, dirty, paused })
  current.current = { values, dirty, paused }
  const previous = useRef<{ json: string; receipt: DraftReceipt } | null>(recovered ? { json: JSON.stringify(recovered.values), receipt: recovered } : null)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')

  function discard() {
    const cleared = previous.current
    queue.current = queue.current.catch(() => {}).then(async () => {
      await db.transaction('rw', db.drafts, () => consumeDraft(db, { key: draftKey.current, token: expectedToken.current ?? '' }))
      if (previous.current === cleared) previous.current = null
      expectedToken.current = undefined
      if (!baseNote) origin.current = null
      setStatus('')
    })
    return queue.current
  }

  function persist(snapshot?: Record<string, unknown>): Promise<DraftReceipt | undefined> {
    if (!current.current.dirty) return Promise.resolve(undefined)
    const json = JSON.stringify(snapshot ?? current.current.values)
    if (previous.current?.json === json) {
      const receipt = previous.current.receipt
      return queue.current.then(() => receipt)
    }
    const receipt: DraftReceipt = { key: draftKey.current, token: crypto.randomUUID(), ...(recovered?.replacesOperationId ? { replacesOperationId: recovered.replacesOperationId } : {}) }
    previous.current = { json, receipt }
    setStatus('Saving draft on this device…')
    setError('')
    queue.current = queue.current.catch(() => {}).then(async () => {
      await db.transaction('rw', [db.drafts, db.meta], async () => {
        if (!origin.current) origin.current = { epoch: (await db.meta.get('sync'))?.epoch, queuedAt: timestamp() }
        Object.assign(receipt, origin.current)
        const existing = await db.drafts.get(draftKey.current)
        if (existing && existing.token !== expectedToken.current) draftKey.current = `${key}:${crypto.randomUUID()}`
        receipt.key = draftKey.current
        const draft: LocalDraft = { ...receipt, accountId: db.accountId, noteId, baseNote, values: JSON.parse(json), updatedAt: new Date().toISOString(),
          ...(recovered?.recoveryOperation ? { recoveryOperation: recovered.recoveryOperation, recoveryReason: recovered.recoveryReason } : {}) }
        await db.drafts.put(draft)
        expectedToken.current = receipt.token
      })
      if (previous.current?.receipt.token === receipt.token) setStatus('Draft saved on this device.')
    }).catch((cause) => {
      if (previous.current?.receipt.token === receipt.token) previous.current = null
      setStatus('')
      setError('The draft could not be saved on this device. Keep this window open or copy the text before closing it.')
      throw cause
    })
    return queue.current.then(() => receipt)
  }
  const persistRef = useRef(persist)
  persistRef.current = persist
  useEffect(() => registerUpdateGuard({ flush: () => persistRef.current(), blocked: () => current.current.dirty || current.current.paused }), [])
  const serialized = JSON.stringify(values)
  useEffect(() => {
    if (paused) return
    if (dirty) void persistRef.current().catch(() => {})
    else if (!baseNote) void discard().catch(() => setError('The empty capture could not be cleared on this device. Try again before closing it.'))
  }, [serialized, dirty, paused])
  return { persist, discard, status, error }
}
