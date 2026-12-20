import { useEffect, useRef, useState } from 'react'
import type { Label } from '@openkeep/contracts'

export function LabelPicker({ labels, selectedIds, mixedIds = [], disabled = false, onToggle, onCreate, onCreateAndApply, onBusyChange }: {
  labels: Pick<Label, 'id' | 'name'>[]; selectedIds: string[]; mixedIds?: string[]; disabled?: boolean
  onToggle: (id: string, checked: boolean) => void | Promise<void>
  onCreate: (name: string) => Promise<Label>; onCreateAndApply?: (name: string) => Promise<void>; onBusyChange?: (busy: boolean) => void
}) {
  const running = useRef(false)
  const search = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [optimistic, setOptimistic] = useState<Record<string, boolean>>({})
  useEffect(() => { if (!busy && restoreFocus.current) { restoreFocus.current = false; search.current?.focus() } }, [busy])
  useEffect(() => { setOptimistic(current => { const next = { ...current }; let changed = false; for (const id of Object.keys(next)) if (next[id] === selectedIds.includes(id) && !mixedIds.includes(id)) { delete next[id]; changed = true } return changed ? next : current }) }, [selectedIds, mixedIds])
  const name = query.trim()
  const matches = labels.filter(label => label.name.toLocaleLowerCase().includes(name.toLocaleLowerCase()))
  async function run(work: () => void | Promise<void>) {
    if (running.current || disabled) return
    running.current = true
    setBusy(true); onBusyChange?.(true); setError('')
    try { await work() }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'The label could not be saved.') }
    finally { running.current = false; setBusy(false); onBusyChange?.(false) }
  }
  const canCreate = name && !labels.some(label => label.name.toLocaleLowerCase() === name.toLocaleLowerCase())
  const create = () => { restoreFocus.current = true; return run(async () => { if (onCreateAndApply) await onCreateAndApply(name); else { const label = await onCreate(name); await onToggle(label.id, true) } setQuery('') }) }
  return <div className="label-picker">
    <strong>Labels</strong>
    <input ref={search} aria-label="Find or create a label" placeholder="Find or create a label" maxLength={80} value={query} disabled={busy || disabled} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (canCreate) void create() } }} />
    <div className="label-picker-list">{matches.map(label => <label key={label.id}>
      <input type="checkbox" checked={optimistic[label.id] ?? selectedIds.includes(label.id)} ref={element => { if (element) element.indeterminate = optimistic[label.id] === undefined && mixedIds.includes(label.id) }} disabled={busy || disabled} onChange={event => { const checked = event.target.checked; setOptimistic(current => ({ ...current, [label.id]: checked })); void run(async () => { try { await onToggle(label.id, checked) } catch (cause) { setOptimistic(current => { const next = { ...current }; delete next[label.id]; return next }); throw cause } }) }} />
      <span>{label.name}</span>
    </label>)}</div>
    {!matches.length && !name && <p>No labels yet. Type a name to create one.</p>}
    {canCreate && <button type="button" disabled={busy || disabled} onClick={() => void create()}>Create “{name}”</button>}
    {error && <p role="alert">{error}</p>}
  </div>
}
