import { useState } from 'react'
import { listNoteHistoryRequest, restoreNoteHistoryRequest, type NoteHistoryEntry } from './api'

export function HistoryControls({ noteId, currentRevision, disabled, beforeRestore, onRestoring, onRestored }: { noteId: string; currentRevision: number; disabled: boolean; beforeRestore?: (() => Promise<number>) | undefined; onRestoring?: ((value: boolean) => void) | undefined; onRestored: () => void }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [history, setHistory] = useState<NoteHistoryEntry[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function load() {
    if (open) { setOpen(false); return }
    setOpen(true)
    setLoading(true)
    setError('')
    try { setHistory((await listNoteHistoryRequest(noteId)).revisions) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'History could not be loaded.') }
    finally { setLoading(false) }
  }

  async function restore(revision: number) {
    setBusy(true)
    onRestoring?.(true)
    setError('')
    try {
      const baseRevision = beforeRestore ? await beforeRestore() : currentRevision
      await restoreNoteHistoryRequest(noteId, revision, baseRevision)
      onRestored()
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The revision could not be restored.') }
    finally { setBusy(false); onRestoring?.(false) }
  }

  return <div className="history-controls">
    <button type="button" aria-expanded={open} disabled={disabled || loading || busy} onClick={() => void load()}>History</button>
    {open && loading && <p role="status">Loading history...</p>}
    {open && !loading && (history.length ? <ol role="list">{history.map((entry) => <li key={entry.revision}>
      <span title={entry.title || 'Untitled'}>{entry.title || 'Untitled'}</span>
      <time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
      <button type="button" disabled={busy || disabled} onClick={() => void restore(entry.revision)}>Restore revision {entry.revision}</button>
    </li>)}</ol> : !error && <p>No earlier revisions are retained.</p>)}
    {error && <p className="error" role="alert">{error}</p>}
  </div>
}
