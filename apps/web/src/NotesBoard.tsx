import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { liveQuery } from 'dexie'
import { IconDeviceDesktop, IconLayoutGrid, IconLayoutList, IconList, IconMoon, IconSun, IconX, IconAdjustmentsHorizontal, IconSettings, IconBulb, IconBell, IconArchive, IconTrash, IconTag, IconPencil } from './icons'
import { NotePopover } from './NotePopover'
import { LabelPicker } from './LabelPicker'
import { colorById } from './appearance'
import { IconPin, IconPinFilled, IconPalette, IconCheck } from './icons'
import { BoardShell } from './BoardShell'
import { changeChecklistItem } from './checklist'
import { NoteCards } from './NoteCards'
import type { ChecklistItem } from '@openkeep/content'
import { getCapabilities, logout } from './api'
import { cachedUser, clearCachedUser } from './identity'
import { noteColors } from './appearance'
import type { Label, Note, User } from '@openkeep/contracts'
import { clearAccountAfterLogout, exportAccountDatabase, openAccountDatabase, pendingWorkBeforeLogout, type AccountDatabase, type Conflict, type LocalDraft, type LocalNote } from './local'
import { resumeAutomaticEdits, type AutomaticPersistence } from './automaticSave'
import { NoteEditor } from './NoteEditor'
import { QuickCapture } from './QuickCapture'
import { SyncManager, type SyncState } from './sync'
import { usePreferences } from './usePreferences'
import { ChecklistSettings } from './ChecklistSettings'
import { useModalFocus } from './useModalFocus'
import { useReminderInbox } from './useReminderInbox'
import { querySummaries, type LocalSummary } from './summaries'
import { registerUpdateGuard } from './updateSafety'

const RemindersPanel = lazy(() => import('./RemindersPanel').then((module) => ({ default: module.RemindersPanel })))
const SettingsPanel = lazy(() => import('./SettingsPanel').then((module) => ({ default: module.SettingsPanel })))

type BoardView = 'notes' | 'reminders' | 'archive' | 'trash' | 'settings'

function parseBoardLocation(pathname: string): { view: BoardView; label: string } {
  if (pathname === '/reminders') return { view: 'reminders', label: '' }
  if (pathname === '/settings') return { view: 'settings', label: '' }
  if (pathname === '/archive') return { view: 'archive', label: '' }
  if (pathname === '/trash') return { view: 'trash', label: '' }
  if (pathname.startsWith('/label/')) {
    try { return { view: 'notes', label: decodeURIComponent(pathname.slice('/label/'.length)) } }
    catch { return { view: 'notes', label: '' } }
  }
  return { view: 'notes', label: '' }
}

function boardLocationPath(view: BoardView, label = '') {
  if (view === 'reminders') return '/reminders'
  if (view === 'settings') return '/settings'
  if (view === 'archive') return '/archive'
  if (view === 'trash') return '/trash'
  return label ? `/label/${encodeURIComponent(label)}` : '/'
}

type Layout = 'masonry' | 'grid' | 'list'
type Density = 'comfortable' | 'compact'

function devicePreferences(): { layout: Layout; density: Density } {
  try {
    const saved = JSON.parse(localStorage.getItem('openkeep-device-preferences') ?? '{}')
    return {
      layout: saved?.layout === 'grid' || saved?.layout === 'list' ? saved.layout : 'masonry',
      density: saved?.density === 'compact' ? 'compact' : 'comfortable'
    }
  } catch {
    return { layout: 'masonry', density: 'comfortable' }
  }
}

function PreservedEdits({ db, onReview }: { db: AccountDatabase; onReview: (noteId: string, key: string) => void }) {
  const [edits, setEdits] = useState<LocalDraft[]>([])
  useEffect(() => {
    // Saving a draft should only update this list, even on a board with hundreds of cards.
    const subscription = liveQuery(() => db.drafts.toArray()).subscribe(rows => {
      setEdits(rows.filter(draft => draft.baseNote && (!draft.automatic || draft.automatic.error)))
    })
    return () => subscription.unsubscribe()
  }, [db])
  if (!edits.length) return null
  return <div className="preserved-edits" role="group" aria-label="Edits needing attention">
    {edits.map(draft => <button key={draft.key} type="button" onClick={() => onReview(draft.noteId, draft.key)}>Review preserved edit: {String(draft.values.title || 'Untitled')}</button>)}
  </div>
}

export function NotesBoard({ user, cached, onLogout }: { user: User; cached: boolean; onLogout: (notice?: string) => void }) {
  const manager = useMemo(() => new SyncManager(openAccountDatabase(user.id)), [user.id])
  const automaticPersistence = useMemo<AutomaticPersistence>(() => ({
    ownBase: (note) => manager.ownEditingBase(note),
    synchronize: () => manager.flush(),
    create: (input, key, receipt) => manager.capture(input, key, undefined, receipt, false, true),
    save: (note, input, key, receipt) => manager.save(note, input, key, receipt, true)
  }), [manager])
  const [mobileOpen, setMobileOpen] = useState(false)
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [labelError, setLabelError] = useState('')
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const drawer = useModalFocus<HTMLElement>(mobileOpen, () => setMobileOpen(false))
  const labelDialog = useModalFocus<HTMLElement>(labelsOpen, () => setLabelsOpen(false))
  const shortcutsDialog = useModalFocus<HTMLElement>(shortcutsOpen, () => setShortcutsOpen(false))
  const [checklists, setChecklists] = useState<Record<string, ChecklistItem[]>>({})
  const [activeCard, setActiveCard] = useState<string | null>(null)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const changingIds = useRef(new Set<string>())
  const [notes, setNotes] = useState<LocalSummary[]>([])
  const visibleIds = useRef(new Set<string>())
  visibleIds.current = new Set(notes.map(note => note.id))
  const [boardLimit, setBoardLimit] = useState(100)
  const [hasMore, setHasMore] = useState(false)
  const [labels, setLabels] = useState<Label[]>([])
  const [query, setQuery] = useState('')
  const initialLocation = useMemo(() => parseBoardLocation(window.location.pathname), [])
  const [selectedLabel, setSelectedLabel] = useState(initialLocation.label)
  const [colorFilter, setColorFilter] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [mediaFilter, setMediaFilter] = useState('')
  const [urlFilter, setUrlFilter] = useState('')
  const [reminderFilter, setReminderFilter] = useState('')
  const [trashView, setTrashView] = useState(initialLocation.view === 'trash')
  const [remindersView, setRemindersView] = useState(initialLocation.view === 'reminders')
  const [settingsView, setSettingsView] = useState(initialLocation.view === 'settings')
  const [renamingLabelId, setRenamingLabelId] = useState<string | null>(null)
  const [renamingLabelName, setRenamingLabelName] = useState('')
  const bulkRunning = useRef(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [retentionDays, setRetentionDays] = useState(7)
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  const [archived, setArchived] = useState(initialLocation.view === 'archive')
  const [initialImage, setInitialImage] = useState<File | undefined>()
  const [selected, setSelected] = useState<Note | null>(null)
  const [appliedQuery, setAppliedQuery] = useState('')
  const [appliedState, setAppliedState] = useState('active')
  const [selectedEpoch, setSelectedEpoch] = useState<number | string>()
  const [selectedDraft, setSelectedDraft] = useState<LocalDraft | null>(null)
  const [conflictOpen, setConflictOpen] = useState(false)
  const conflictDialog = useModalFocus<HTMLElement>(conflictOpen && conflicts.length > 0, () => setConflictOpen(false))
  useEffect(() => { if (!conflicts.length) setConflictOpen(false) }, [conflicts.length])

  useEffect(() => {
    const dialog = conflictDialog.current
    if (conflictOpen && conflicts.length && dialog && !dialog.contains(document.activeElement)) dialog.focus()
  }, [conflictOpen, conflicts, conflictDialog])
  const [error, setError] = useState('')
  const [sync, setSync] = useState<SyncState>({ kind: 'saved', pending: 0 })
  const preferences = usePreferences(user, cached)
  const { account, values, pending, errors, change } = preferences
  const [device] = useState(devicePreferences)
  const [layout, setLayout] = useState<Layout>(device.layout)
  const [density, setDensity] = useState<Density>(device.density)
  const [deviceError, setDeviceError] = useState(false)
  const theme = values.theme
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => setSystemDark(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  useEffect(() => registerUpdateGuard({ blocked: async () => bulkRunning.current || changingIds.current.size > 0 || await manager.db.outbox.count() > 0 }), [manager])
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (bulkRunning.current || changingIds.current.size > 0) event.preventDefault() }
    window.addEventListener('beforeunload', guard); return () => window.removeEventListener('beforeunload', guard)
  }, [])

  useEffect(() => {
    getCapabilities().then((result) => setRetentionDays(result.trashRetentionDays)).catch(() => {})
  }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme
  }, [theme, systemDark])

  useEffect(() => {
    try {
      localStorage.setItem('openkeep-device-preferences', JSON.stringify({ layout, density }))
      setDeviceError(false)
    } catch { setDeviceError(true) }
  }, [layout, density])

  useEffect(() => {
    const subscription = liveQuery(() => querySummaries(manager.db, {
      q: query, labelId: selectedLabel, color: colorFilter, type: typeFilter as 'text' | 'checklist' | undefined,
      media: (mediaFilter || undefined) as 'any' | 'image' | 'audio' | 'drawing' | undefined,
      url: urlFilter ? urlFilter === 'yes' : undefined, reminder: reminderFilter ? reminderFilter === 'yes' : undefined,
      state: trashView ? 'trashed' : archived ? 'archived' : 'active', sort: account.preferences.sort ?? 'manual'
    }, boardLimit)).subscribe({
        next: (result) => { setNotes(result.notes); setHasMore(result.hasMore); setAppliedQuery(query); setAppliedState(trashView ? 'trashed' : archived ? 'archived' : 'active') },
        error: (cause) => setError(cause instanceof Error ? cause.message : 'Local notes could not be read.')
      })
    return () => subscription.unsubscribe()
  }, [archived, trashView, manager, query, selectedLabel, colorFilter, typeFilter, mediaFilter, urlFilter, reminderFilter, account.preferences.sort, boardLimit])

  useEffect(() => { setBoardLimit(100) }, [archived, trashView, query, selectedLabel, colorFilter, typeFilter, mediaFilter, urlFilter, reminderFilter, account.preferences.sort])

  useEffect(() => {
    const subscription = liveQuery(() => manager.db.conflicts.toArray()).subscribe(setConflicts)
    return () => subscription.unsubscribe()
  }, [manager])

  useEffect(() => {
    const subscription = liveQuery(() => manager.db.labels.orderBy('name').toArray()).subscribe(setLabels)
    return () => subscription.unsubscribe()
  }, [manager])

  useEffect(() => {
    manager.onStatus = next => setSync(current =>
      current.kind === next.kind && current.pending === next.pending && current.message === next.message ? current : next)
    manager.start().catch((cause) => {
      setSync({ kind: navigator.onLine ? 'error' : 'offline', pending: 0, message: 'Working from this device. Sync will retry.' })
      if (!(cause instanceof TypeError)) setError(cause instanceof Error ? cause.message : 'Sync could not start.')
    })
    return () => {
      // A failed in-flight write stays queued after the board is gone.
      void manager.stop().catch(() => {})
    }
  }, [manager])
  const reminderInbox = useReminderInbox(user.id, remindersView)

  useEffect(() => {
    const resume = () => { void resumeAutomaticEdits(manager.db, automaticPersistence, () => manager.intentTimestamp()).catch(() => setError('Automatic saving could not resume. Your local changes are still preserved. Reload to try again.')) }
    resume()
    const timer = setTimeout(resume, 2500)
    return () => clearTimeout(timer)
  }, [manager, automaticPersistence])

  useEffect(() => { setSelectedIds(current => { const next = new Set([...current].filter(id => notes.some(note => note.id === id))); return next.size === current.size ? current : next }) }, [notes])
  useEffect(() => { setSelectedIds(new Set()); setSelectionMode(false) }, [query, selectedLabel, colorFilter, typeFilter, mediaFilter, urlFilter, reminderFilter, archived, trashView, settingsView, remindersView])
  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if (document.querySelector('.app-shell[inert]')) return
      if (event.key === 'Escape' && !event.defaultPrevented && !bulkRunning.current && !(event.target as HTMLElement).closest('details[open], [role="dialog"]')) {
        setSelectedIds(new Set()); setSelectionMode(false)
        return
      }
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.matches('input, textarea, select') || target.isContentEditable || target.closest('[role="dialog"], .capture-editor'))) return
      if (event.key === '/') {
        event.preventDefault()
        document.querySelector<HTMLInputElement>('.search-field input')?.focus()
      } else if (event.key === '?') {
        event.preventDefault()
        setShortcutsOpen(true)
      } else if (event.key === 'c' && !archived && !trashView && !remindersView && !settingsView) {
        event.preventDefault()
        document.querySelector<HTMLButtonElement>('.capture-prompt')?.click()
      } else if (event.key === 'l' && !archived && !trashView && !remindersView && !settingsView) {
        event.preventDefault()
        document.querySelector<HTMLButtonElement>('button[aria-label="New checklist"]')?.click()
      }
    }
    window.addEventListener('keydown', handleKeys); return () => window.removeEventListener('keydown', handleKeys)
  }, [archived, trashView, remindersView, settingsView])
  function selectNote(id: string, checked: boolean) {
    if (bulkRunning.current) return
    setSelectedIds((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function reportSyncFailure(cause: unknown) {
    setError(cause instanceof Error ? cause.message : 'Sync could not restart.')
  }

  async function openNote(id: string, draftKey?: string, image?: File) {
    setError('')
    try {
      const base = await manager.db.transaction('r', [manager.db.drafts, manager.db.notes, manager.db.meta], async () => {
        const draft = draftKey ? await manager.db.drafts.get(draftKey) : (await manager.db.drafts.where('noteId').equals(id).sortBy('updatedAt')).at(-1)
        return { draft, note: await manager.db.notes.get(id) ?? draft?.baseNote, epoch: (await manager.db.meta.get('sync'))?.epoch }
      })
      if (base.note) { setInitialImage(image); setSelectedDraft(base.draft ?? null); setSelectedEpoch(base.epoch); setSelected(base.note) }
    } catch { setError('The note draft could not be read. Reload before editing it.') }
  }

  async function bulk(action: 'archive' | 'unarchive' | 'trash' | 'restore' | 'purge' | 'pin' | 'unpin' | 'color' | 'label' | 'create-label', value?: string, checked = true) {
    if (bulkRunning.current) return false
    const targets = notes.filter(note => selectedIds.has(note.id))
    if (!targets.length) return false
    bulkRunning.current = true; setBulkBusy(true)
    const failed: string[] = []
    try {
      const intentEpoch = (await manager.db.meta.get('sync'))?.epoch
      if (intentEpoch === undefined) throw new Error('Wait for account synchronization before changing selected notes.')
      if (targets.some(note => note.localEpoch !== undefined && String(note.localEpoch) !== String(intentEpoch))) throw new Error('The selected notes belong to an earlier server state. Review them before trying again.')
      if (action === 'purge' && !window.confirm('Permanently purge the selected notes? This cannot be undone.')) return false
      if (action === 'create-label') { value = (await manager.createLabel(value!, intentEpoch)).id; action = 'label' }
      for (const target of targets) {
        const success = await boardAction(target, async note => {
          const key = crypto.randomUUID()
          if (action === 'archive' || action === 'unarchive') await manager.save(note, { archived: action === 'archive' }, key)
          else if (action === 'pin' || action === 'unpin') await manager.save(note, { pinned: action === 'pin' }, key)
          else if (action === 'color') await manager.save(note, { color: value }, key)
          else if (action === 'label' && value) await manager.save(note, { labelIds: checked ? [...new Set([...note.labelIds, value])] : note.labelIds.filter(id => id !== value) }, key)
          else if (action === 'trash') await manager.trash(note, key)
          else if (action === 'restore') await manager.restore(note, key)
          else if (action === 'purge') await manager.purge(note, key)
        }, intentEpoch)
        if (!success) failed.push(target.id)
      }
      if (failed.length) { setSelectedIds(new Set(failed.filter(id => visibleIds.current.has(id)))); setError(`${failed.length} selected note(s) could not be changed. Open them to review any preserved edits or conflicts, then try again.`) }
      else if (['archive', 'unarchive', 'trash', 'restore', 'purge'].includes(action)) { setSelectedIds(new Set()); setSelectionMode(false) }
      return failed.length === 0
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The selected notes could not be changed.'); return false } finally { bulkRunning.current = false; setBulkBusy(false) }
  }

  async function addLabel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const input = event.currentTarget.elements.namedItem('labelName')
    try {
      await manager.createLabel(String(form.get('labelName')))
      if (input instanceof HTMLInputElement) input.value = ''
      setLabelError('')
    } catch (cause) {
      setLabelError(cause instanceof Error ? cause.message : 'The label could not be created.')
    }
  }

  useEffect(() => {
    const syncFromHistory = () => {
      const next = parseBoardLocation(window.location.pathname)
      setArchived(next.view === 'archive')
      setTrashView(next.view === 'trash')
      setRemindersView(next.view === 'reminders')
      setSettingsView(next.view === 'settings')
      setSelectedLabel(next.label)
      setMobileOpen(false)
    }
    window.addEventListener('popstate', syncFromHistory)
    return () => window.removeEventListener('popstate', syncFromHistory)
  }, [])

  function startEditLabel(label: Label) {
    setRenamingLabelId(label.id)
    setRenamingLabelName(label.name)
  }

  async function saveEditLabel(event: FormEvent<HTMLFormElement>, label: Label) {
    event.preventDefault()
    const nextName = renamingLabelName.trim()
    if (!nextName || nextName === label.name) {
      setRenamingLabelId(null)
      return
    }
    try {
      await manager.renameLabel(label, nextName)
      setRenamingLabelId(null)
      setLabelError('')
    } catch (cause) {
      setLabelError(cause instanceof Error ? cause.message : 'The label could not be renamed.')
    }
  }

  async function removeLabel(label: Label) {
    if (!window.confirm(`Delete ${label.name} and remove it from notes?`)) return
    try {
      await manager.deleteLabel(label)
      setLabelError('')
      if (selectedLabel === label.id) navigate('notes')
    } catch (cause) {
      setLabelError(cause instanceof Error ? cause.message : 'The label could not be deleted.')
    }
  }

  async function signOut() {
    if (bulkRunning.current || changingIds.current.size > 0) throw new Error('Wait for the current note changes to finish before signing out.')
    const confirmed = await pendingWorkBeforeLogout(manager.db)
    if (confirmed.size > 0) {
      if (window.confirm('You have unsynced work. Download a local JSON backup before logging out?')) {
        const content = await exportAccountDatabase(manager.db)
        const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
        const link = document.createElement('a')
        link.href = url
        link.download = 'openkeep-local-backup.json'
        link.click()
        URL.revokeObjectURL(url)
      }
      if (!window.confirm('Clear this account’s local data and log out? Pending server changes have not been confirmed.')) return
    }
    await logout()
    // Drop this identity before cleanup. Another tab may sign in while we wait.
    if (cachedUser()?.id === user.id) clearCachedUser()
    let notice = ''
    try {
      await manager.stop()
      if (!await clearAccountAfterLogout(manager.db, confirmed)) {
        notice = 'New changes were saved on this device during logout. Sign back in to the same account to sync them.'
      }
    } catch {
      notice = 'You’re logged out, but Pinlea couldn’t clear all local data. Sign back in to review any pending changes.'
    }
    try {
      if ('caches' in window) {
        const keys = await caches.keys()
        await Promise.all(keys.filter((key) => key.startsWith('openkeep-shell-')).map((key) => caches.delete(key)))
      }
    } catch { notice ||= 'You’re logged out, but Pinlea couldn’t clear the offline app cache.' }
    onLogout(notice)
    manager.db.close()
  }

  const checklistIds = notes.filter((note) => note.type === 'checklist').map((note) => note.id).join(',')
  useEffect(() => {
    const ids = checklistIds.split(',').filter(Boolean)
    const subscription = liveQuery(() => manager.db.notes.bulkGet(ids)).subscribe({
      next: (values) => setChecklists(Object.fromEntries(values.filter((value) => value != null).map((note) => [note.id, note.checklist ?? []]))),
      error: () => setError('The checklists could not be read on this device. Reload before changing them.')
    })
    return () => subscription.unsubscribe()
  }, [manager, checklistIds])

  async function readBoardBase(summary: LocalSummary, expectedEpoch = summary.localEpoch) {
    const base = await manager.db.transaction('r', [manager.db.notes, manager.db.drafts, manager.db.conflicts, manager.db.meta], async () => ({
      epoch: (await manager.db.meta.get('sync'))?.epoch,
      note: await manager.db.notes.get(summary.id), draft: await manager.db.drafts.where('noteId').equals(summary.id).count(), conflict: await manager.db.conflicts.get(summary.id)
    }))
    if (expectedEpoch !== undefined && String(base.epoch) !== String(expectedEpoch)) throw new Error('The server was restored while these changes were pending. Review the current notes before trying again.')
    if (base.draft || base.conflict) throw new Error('This note has a saved draft or conflict. Open it to review before changing it on the board.')
    const ownAcknowledgement = summary.localWriteId && summary.localWriteId === base.note?.localWriteId && String(summary.localEpoch) === String(base.note?.localEpoch)
    if (!base.note || (!ownAcknowledgement && (base.note.revision !== summary.revision || base.note.updatedAt !== summary.updatedAt)) || base.note.pinned !== summary.pinned || base.note.archived !== summary.archived || base.note.trashed !== summary.trashed) throw new Error('The note changed. Try again with its current version.')
    return { ...base.note, localEpoch: expectedEpoch ?? base.epoch } as LocalNote
  }
  async function boardAction(summary: LocalSummary, action: (note: Note) => Promise<unknown>, expectedEpoch?: string | number) {
    if (changingIds.current.has(summary.id)) return false
    changingIds.current.add(summary.id); setBusyIds(new Set(changingIds.current))
    try {
      await action(await readBoardBase(summary, expectedEpoch))
      setError('')
      return true
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The note could not be changed on this device.'); return false }
    finally { changingIds.current.delete(summary.id); setBusyIds(new Set(changingIds.current)) }
  }
  function createCardLabel(summary: LocalSummary, name: string) {
    return boardAction(summary, async note => {
      const epoch = (note as LocalNote).localEpoch
      const label = await manager.createLabel(name, epoch)
      const current = await readBoardBase(summary, epoch)
      await manager.save(current, { labelIds: [...new Set([...current.labelIds, label.id])] }, crypto.randomUUID())
    })
  }

  function checkItem(summary: LocalSummary, item: ChecklistItem) {
    if (changingIds.current.has(summary.id)) return
    setChecklists((current) => ({ ...current, [summary.id]: changeChecklistItem(current[summary.id] ?? [], item.id, { checked: !item.checked }, values.checklistMoveChecked ?? true) }))
    void boardAction(summary, async (note) => {
      const checklist = note.checklist && changeChecklistItem(note.checklist, item.id, { checked: !item.checked }, values.checklistMoveChecked ?? true)
      if (checklist) await manager.save(note, { checklist }, crypto.randomUUID())
    }).then(async (saved) => {
      if (!saved) {
        const note = await manager.db.notes.get(summary.id)
        setChecklists((current) => ({ ...current, [summary.id]: note?.checklist ?? [] }))
      }
    }).catch(() => setError('The checklist could not be read. Reload before changing it.'))
  }

  function moveCard(note: LocalSummary, target: LocalSummary, direction: 'before' | 'after') {
    if (!manualContext) return false
    return boardAction(note, (base) => manager.reorder(base, target, direction, crypto.randomUUID()))
  }

  const selectedNotes = notes.filter(note => selectedIds.has(note.id))
  const commonLabels = labels.filter(label => selectedNotes.length > 0 && selectedNotes.every(note => note.labelIds.includes(label.id))).map(label => label.id)
  const mixedLabels = labels.filter(label => !commonLabels.includes(label.id) && selectedNotes.some(note => note.labelIds.includes(label.id))).map(label => label.id)
  const allPinned = selectedNotes.length > 0 && selectedNotes.every(note => note.pinned)
  const pinned = useMemo(() => notes.filter(note => note.pinned), [notes])
  const others = useMemo(() => notes.filter(note => !note.pinned), [notes])
  const labelHeading = !query && selectedLabel ? labels.find(label => label.id === selectedLabel)?.name : undefined
  const filtered = Boolean(selectedLabel || colorFilter || typeFilter || mediaFilter || urlFilter || reminderFilter)
  const searching = Boolean(query.trim() || filtered)
  const manualContext = (account.preferences.sort ?? 'manual') === 'manual' && !searching && !trashView
  const conflict = conflicts[0]
  const resolvedTheme = theme === 'system' ? (systemDark ? 'dark' : 'light') : theme
  const shareData = (() => {
    const element = document.getElementById('openkeep-share-data')
    if (!element) return null
    try { return JSON.parse(element.textContent ?? '{}') as { title?: string; text?: string; url?: string } }
    catch { return null }
  })()

  const navigate = (view: BoardView, label = '') => {
    if (bulkRunning.current) return
    setArchived(view === 'archive'); setTrashView(view === 'trash'); setRemindersView(view === 'reminders'); setSettingsView(view === 'settings'); setSelectedLabel(label); setMobileOpen(false)
    const nextPath = boardLocationPath(view, label)
    if (window.location.pathname !== nextPath) {
      window.history.pushState(null, '', nextPath)
      window.scrollTo(0, 0)
    }
  }
  const navigation = <>
    <button disabled={bulkBusy} title="Notes" className={!archived && !trashView && !remindersView && !settingsView && !selectedLabel ? 'active' : ''} onClick={() => navigate('notes')}><IconBulb aria-hidden="true" /><span>Notes</span></button>
    <button disabled={bulkBusy} title="Reminders" className={remindersView ? 'active' : ''} onClick={() => navigate('reminders')}><IconBell aria-hidden="true" /><span>Reminders</span></button>
    {labels.length > 0 && <div className="sidebar-labels">{labels.map((label) => <button key={label.id} disabled={bulkBusy}
      title={`${label.name} (label)`} aria-label={`${label.name} (label)`} data-label-id={label.id}
      className={selectedLabel === label.id ? 'active label-name' : 'label-name'} aria-pressed={selectedLabel === label.id}
      onClick={() => navigate('notes', label.id)}><IconTag aria-hidden="true" /><span>{label.name}</span></button>)}</div>}
    <button title="Edit labels" onClick={() => { setMobileOpen(false); setLabelError(''); setRenamingLabelId(null); setLabelsOpen(true) }}><IconPencil aria-hidden="true" /><span>Edit labels</span></button>
    <div className="nav-divider" />
    <button disabled={bulkBusy} title="Archive" className={archived ? 'active' : ''} onClick={() => navigate('archive')}><IconArchive aria-hidden="true" /><span>Archive</span></button>
    <button disabled={bulkBusy} title="Trash" className={trashView ? 'active' : ''} onClick={() => navigate('trash')}><IconTrash aria-hidden="true" /><span>Trash</span></button>
    <button disabled={bulkBusy} title="Settings" className={settingsView ? 'active' : ''} onClick={() => navigate('settings')}><IconSettings aria-hidden="true" /><span>Settings</span></button>
  </>
  const viewOptions = <>
    <div className="icon-group" role="group" aria-label="Board layout">
      <button type="button" aria-label="Masonry view" aria-pressed={layout === 'masonry'} onClick={() => setLayout('masonry')}><IconLayoutList aria-hidden="true" />Masonry</button>
      <button type="button" aria-label="Aligned grid view" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><IconLayoutGrid aria-hidden="true" />Grid</button>
      <button type="button" aria-label="List view" aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><IconList aria-hidden="true" />List</button>
    </div>
    <div className="icon-group" role="group" aria-label="Card density">
      <button type="button" aria-pressed={density === 'comfortable'} onClick={() => setDensity('comfortable')}>Comfortable</button>
      <button type="button" aria-pressed={density === 'compact'} onClick={() => setDensity('compact')}>Compact</button>
    </div>
    {deviceError && <p className="error" role="alert">Your browser couldn’t save the layout and density. They’ll only apply in this tab.</p>}
    <div className="icon-group" role="group" aria-label="Theme">
      <button type="button" aria-label="System theme" aria-pressed={theme === 'system'} disabled={!!pending.theme} onClick={() => change('theme', 'system')}><IconDeviceDesktop aria-hidden="true" />System</button>
      <button type="button" aria-label="Light theme" aria-pressed={theme === 'light'} disabled={!!pending.theme} onClick={() => change('theme', 'light')}><IconSun aria-hidden="true" />Light</button>
      <button type="button" aria-label="Dark theme" aria-pressed={theme === 'dark'} disabled={!!pending.theme} onClick={() => change('theme', 'dark')}><IconMoon aria-hidden="true" />Dark</button>
    </div>
    {errors.theme && <p className="error" role="alert">{errors.theme}</p>}
    <section aria-labelledby="quick-checklists">
      <h2 id="quick-checklists">Checklist settings</h2>
      <ChecklistSettings controls={preferences} />
    </section>
  </>
  const syncStatus = <span className={`sync-status ${sync.kind}`} role="status">{sync.kind === 'syncing' ? 'Syncing' : sync.kind === 'synced' ? (sync.pending > 0 ? 'Waiting to sync' : 'Synced') : sync.kind === 'saved' ? 'Saved on this device' : sync.kind === 'auth-required' ? 'Login required' : sync.kind === 'offline' ? 'Offline' : 'Sync needs attention'}{sync.pending > 0 ? ` · ${sync.pending} pending` : ''}</span>
  return <>
    <BoardShell displayName={account.displayName} query={query} onSearch={(next) => { if (bulkRunning.current) return; if (settingsView || remindersView) navigate('notes'); setQuery(next) }}
      onSync={() => manager.retry()} onSettings={() => navigate('settings')} onShortcuts={() => setShortcutsOpen(true)} onLogout={signOut}
      navigation={navigation} viewOptions={viewOptions} syncStatus={<>
        {syncStatus}
        {!preferences.cached && <p className="error" role="alert">Your browser couldn’t save the latest account details. You may need to go online to reopen Pinlea.</p>}
      </>} mobileOpen={mobileOpen} onMobileOpen={setMobileOpen} drawerRef={drawer}>
        <main className="board" data-search-query={appliedQuery} data-search-state={appliedState}>
          {settingsView ? <Suspense fallback={<div className="settings-page workspace-page"><h1>Settings</h1><p role="status">Loading settings…</p></div>}><SettingsPanel preferences={preferences} /></Suspense> : remindersView ? <Suspense fallback={<div className="reminders-page workspace-page"><h1>Reminders</h1><p role="status">Loading reminders…</p></div>}><RemindersPanel accountId={user.id} {...reminderInbox} /></Suspense> : <>
          <div className="board-context">
            {labelHeading
              ? <h1 className="label-heading" aria-label={`${labelHeading} (label)`}><IconTag aria-hidden="true" /><span>{labelHeading}</span></h1>
              : <h1>{query ? 'Search' : selectedLabel ? 'Label' : trashView ? 'Trash' : archived ? 'Archive' : 'Notes'}</h1>}
            <div className="board-tools"><button type="button" className="selection-entry" disabled={bulkBusy} aria-pressed={selectionMode || selectedIds.size > 0} onClick={() => { setSelectionMode(!(selectionMode || selectedIds.size > 0)); setSelectedIds(new Set()) }}>Select</button>
              <label className="sort-field"><span className="sr-only">Sort</span><select aria-label="Sort notes" value={values.sort ?? 'manual'} disabled={!!pending.sort} onChange={(event) => change('sort', event.target.value as 'manual' | 'created' | 'modified')}><option value="manual">Manual order</option><option value="modified">Last modified</option><option value="created">Date created</option></select></label>
              <details className="popover filter-popover"><summary className="icon-button" aria-label="Filter notes" title="Filter notes"><IconAdjustmentsHorizontal aria-hidden="true" /></summary><div className="popover-panel filter-controls"><h2>Filter notes</h2>
            <select aria-label="Color filter" value={colorFilter} onChange={(event) => setColorFilter(event.target.value)}>
              <option value="">All colors</option>
              {noteColors.map((color) => <option key={color.id} value={color.id}>{color.name}</option>)}
            </select>
            <select aria-label="Note type filter" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
              <option value="">All types</option><option value="text">Text</option><option value="checklist">Checklist</option>
            </select>
            <select aria-label="Media filter" value={mediaFilter} onChange={(event) => setMediaFilter(event.target.value)}>
              <option value="">Any content</option><option value="any">With media</option><option value="image">Images</option><option value="audio">Audio</option><option value="drawing">Drawings</option>
            </select>
            <select aria-label="URL filter" value={urlFilter} onChange={(event) => setUrlFilter(event.target.value)}>
              <option value="">Any links</option><option value="yes">With a URL</option><option value="no">Without URLs</option>
            </select>
            <select aria-label="Reminder filter" value={reminderFilter} onChange={(event) => setReminderFilter(event.target.value)}>
              <option value="">Any reminders</option><option value="yes">With a reminder</option><option value="no">Without reminders</option>
            </select>
              </div></details>
            </div>
          </div>
          {filtered && <button className="filter-reset" type="button" onClick={() => {
            if (selectedLabel) navigate('notes')
            setColorFilter(''); setTypeFilter(''); setMediaFilter(''); setUrlFilter(''); setReminderFilter('')
          }}>Clear filters</button>}
          <p id="reorder-help" className="sr-only">In manual order, drag the note body. On touch screens, hold the body first. Focus the note body and use Alt plus Up or Down to reorder by keyboard. Notes stay in their pinned or unpinned section.</p>
          {errors.sort && <p role="alert" className="error">{errors.sort}</p>}
          {!manualContext && !trashView && notes.length > 1 && <p className="order-hint">{(account.preferences.sort ?? 'manual') !== 'manual' ? 'Choose Manual order to rearrange notes.' : 'Clear search and filters to rearrange notes.'}</p>}
          {query && sync.kind === 'offline' && <p className="sync-message">Searching this device’s downloaded notes.</p>}
          {sync.message && <p className={`sync-message ${sync.kind}`} role="status">{sync.message} {sync.kind !== 'auth-required' && <button type="button" onClick={() => manager.retry()}>Retry sync</button>}</p>}
          {conflict && <section className="conflict-banner" role="alert">
            <strong>A note needs your decision</strong>
            <p>Both the device draft and server version are preserved.</p>
            <button type="button" onClick={() => setConflictOpen(true)}>Compare conflict</button>
          </section>}
          {trashView && <p className="sync-message">Deleted notes are permanently removed after {retentionDays} days.</p>}
          {(selectionMode || selectedIds.size > 0) && <div className="bulk-actions" role="toolbar" aria-label="Selected notes" aria-busy={bulkBusy}>
            <button className="icon-button" type="button" aria-label="Clear selection" title="Clear selection" disabled={bulkBusy} onClick={() => { setSelectedIds(new Set()); setSelectionMode(false) }}><IconX aria-hidden="true" /></button>
            <strong role="status">{selectedIds.size} selected</strong>
            <button type="button" disabled={bulkBusy} onClick={() => setSelectedIds(new Set(notes.map(note => note.id)))}>Select all shown</button>
            {!trashView && <>
              <button type="button" className="icon-button" aria-label={allPinned ? 'Unpin selected notes' : 'Pin selected notes'} title={allPinned ? 'Unpin' : 'Pin'} disabled={bulkBusy || selectedIds.size === 0} onClick={() => void bulk(allPinned ? 'unpin' : 'pin')}>{allPinned ? <IconPinFilled aria-hidden="true" /> : <IconPin aria-hidden="true" />}</button>
              <NotePopover label="Color selected notes" icon={<IconPalette aria-hidden="true" />} disabled={bulkBusy || selectedIds.size === 0}><div className="color-swatches" role="group" aria-label="Selected notes color">{noteColors.map(color => <button type="button" className="color-swatch" key={color.id} aria-label={`Color ${color.name}`} disabled={bulkBusy || selectedIds.size === 0} style={{ backgroundColor: colorById(color.id)[resolvedTheme] }} onClick={() => void bulk('color', color.id)}>{selectedNotes.length > 0 && selectedNotes.every(note => note.color === color.id) && <IconCheck aria-hidden="true" />}</button>)}</div></NotePopover>
              <NotePopover label="Labels for selected notes" icon={<IconTag aria-hidden="true" />} disabled={bulkBusy || selectedIds.size === 0}><LabelPicker labels={labels} selectedIds={commonLabels} mixedIds={mixedLabels} disabled={bulkBusy || selectedIds.size === 0} onCreateAndApply={async name => { if (!await bulk('create-label', name)) throw new Error('The label could not be applied to every selected note. Review the board message before retrying.') }} onCreate={name => manager.createLabel(name)} onToggle={async (id, checked) => { if (!await bulk('label', id, checked)) throw new Error('Some labels could not be applied. The affected notes remain selected.') }} /></NotePopover>
              <button className="icon-button" type="button" aria-label={archived ? 'Unarchive selected notes' : 'Archive selected notes'} title={archived ? 'Unarchive' : 'Archive'} disabled={bulkBusy || selectedIds.size === 0} onClick={() => void bulk(archived ? 'unarchive' : 'archive')}><IconArchive aria-hidden="true" /></button>
              <button className="icon-button" type="button" aria-label="Trash selected notes" title="Move to trash" disabled={bulkBusy || selectedIds.size === 0} onClick={() => void bulk('trash')}><IconTrash aria-hidden="true" /></button>
            </>}
            {trashView && <button type="button" disabled={bulkBusy || selectedIds.size === 0} onClick={() => void bulk('restore')}>Restore</button>}
            {trashView && <button type="button" disabled={bulkBusy || selectedIds.size === 0} onClick={() => void bulk('purge')}>Purge</button>}
          </div>}
          {!archived && !trashView && <QuickCapture
            editorProps={{ theme: resolvedTheme, labels, onCreateLabel: name => manager.createLabel(name), checklistSettings: preferences,
              onSave: async (note, input, key, draft) => { await manager.save(note, input, key, draft) },
              onSaveCopy: (note, input, key, draft, intent) => manager.saveRecoveryCopy(note, input, key, draft, intent),
              onConvert: (note, source, key, draft, metadata) => manager.convert(note, source, key, draft, metadata),
              onConvertToText: (note, key, draft, metadata) => manager.convertToText(note, key, draft, metadata),
              onTrash: (note, key) => manager.trash(note, key), onRestore: (note, key) => manager.restore(note, key), onPurge: (note, key) => manager.purge(note, key) }}
            db={manager.db}
            persistence={automaticPersistence}
            timestamp={() => manager.intentTimestamp()}
            initialTitle={shareData?.title ?? ''}
            defaultLabelId={selectedLabel}
            onInitialConsumed={() => {
              document.getElementById('openkeep-share-data')?.remove()
              if (window.location.pathname === '/share') window.history.replaceState(null, '', '/')
            }}
            initialText={[shareData?.text, shareData?.url].filter(Boolean).join('\n')}
            onOpen={(id) => void openNote(id)}
            onImage={async (file, key) => {
              const note = await manager.capture({ id: key, type: 'text', title: '', labelIds: selectedLabel ? [selectedLabel] : [], content: { format: 'markdown', value: '' } }, key)
              const epoch = (await manager.db.meta.get('sync'))?.epoch
              setInitialImage(file); setSelectedDraft(null); setSelectedEpoch(epoch); setSelected(note)
            }}
            onCreated={note => manager.captureClosed(note)} />}
          <PreservedEdits db={manager.db} onReview={openNote} />
          {error && <p className="error" role="alert">{error} <span className="board-error-actions"><button type="button" onClick={() => setError('')}>Dismiss</button></span></p>}
          {notes.length === 0 ? (
            <section className="empty-state">
              <h2>{searching ? 'No matching notes' : trashView ? 'Trash is empty' : archived ? 'No archived notes' : 'No notes yet'}</h2>
              <p>{searching ? 'Try another search or clear the filters.' : trashView ? 'Deleted notes can be restored until the retention window expires.' : archived ? 'Archived notes will appear here.' : 'Capture a thought above. It is saved on this device immediately, then synced.'}</p>
            </section>
          ) : (
            <div className="notes-groups">
              {pinned.length > 0 && <section><h2 className="section-label">Pinned</h2><NoteCards selectionMode={selectionMode || selectedIds.size > 0} onCreateAndApplyLabel={createCardLabel} onCreateLabel={name => manager.createLabel(name)} onLabel={(summary, id, checked) => boardAction(summary, note => manager.save(note, { labelIds: checked ? [...new Set([...note.labelIds, id])] : note.labelIds.filter(value => value !== id) }, crypto.randomUUID()))} activeCard={activeCard} onActivate={setActiveCard} linkPreviews={account.preferences.linkPreviews === true} notes={pinned} layout={layout} density={density} theme={resolvedTheme} selectedIds={selectedIds} checklists={checklists} labels={labels} manual={manualContext} moveChecked={values.checklistMoveChecked ?? true} busyIds={busyIds}
                onOpen={(id) => void openNote(id)} onImage={(id, image) => void openNote(id, undefined, image)} onSelect={selectNote}
                onCheck={checkItem}
                onChange={(summary, changes) => void boardAction(summary, (note) => manager.save(note, changes, crypto.randomUUID()))}
                onTrash={(summary) => void boardAction(summary, (note) => manager.trash(note, crypto.randomUUID()))} onMove={moveCard} /></section>}
              {others.length > 0 && <section>{pinned.length > 0 && <h2 className="section-label">Others</h2>}<NoteCards selectionMode={selectionMode || selectedIds.size > 0} onCreateAndApplyLabel={createCardLabel} onCreateLabel={name => manager.createLabel(name)} onLabel={(summary, id, checked) => boardAction(summary, note => manager.save(note, { labelIds: checked ? [...new Set([...note.labelIds, id])] : note.labelIds.filter(value => value !== id) }, crypto.randomUUID()))} activeCard={activeCard} onActivate={setActiveCard} linkPreviews={account.preferences.linkPreviews === true} notes={others} layout={layout} density={density} theme={resolvedTheme} selectedIds={selectedIds} checklists={checklists} labels={labels} manual={manualContext} moveChecked={values.checklistMoveChecked ?? true} busyIds={busyIds}
                onOpen={(id) => void openNote(id)} onImage={(id, image) => void openNote(id, undefined, image)} onSelect={selectNote}
                onCheck={checkItem}
                onChange={(summary, changes) => void boardAction(summary, (note) => manager.save(note, changes, crypto.randomUUID()))}
                onTrash={(summary) => void boardAction(summary, (note) => manager.trash(note, crypto.randomUUID()))} onMove={moveCard} /></section>}
            </div>
          )}
          {hasMore && <button type="button" onClick={() => setBoardLimit((limit) => limit + 100)}>Load more notes</button>}
          </>}
        </main>
    </BoardShell>
      {labelsOpen && <div className="modal-backdrop" onClick={(event) => { if (event.currentTarget === event.target) setLabelsOpen(false) }}><section ref={labelDialog} className="labels-dialog" role="dialog" aria-modal="true" aria-labelledby="labels-title"><div className="editor-header"><h2 id="labels-title">Edit labels</h2><button type="button" className="icon-button" aria-label="Close labels" onClick={() => setLabelsOpen(false)}><IconX aria-hidden="true" /></button></div>
          <div className="label-nav">
            <div className="label-heading"><span>Labels</span><button type="button" onClick={() => { navigate('notes'); setLabelsOpen(false) }} aria-pressed={!selectedLabel}>All</button></div>
            {labels.map((label) => <div className="label-row" key={label.id}>
              {renamingLabelId === label.id ? (
                <form className="label-rename-form" onSubmit={(event) => void saveEditLabel(event, label)}>
                  <input aria-label={`New name for ${label.name}`} value={renamingLabelName} onChange={(event) => setRenamingLabelName(event.target.value)} required maxLength={80} autoFocus />
                  <button type="submit">Save</button>
                  <button type="button" onClick={() => setRenamingLabelId(null)}>Cancel</button>
                </form>
              ) : <>
                <button type="button" className="label-name" data-label-id={label.id} onClick={() => { navigate('notes', label.id); setLabelsOpen(false) }} aria-pressed={selectedLabel === label.id}>{label.name}</button>
                <button type="button" aria-label={`Rename ${label.name}`} onClick={() => startEditLabel(label)}>Rename</button>
                <button type="button" aria-label={`Delete ${label.name}`} onClick={() => void removeLabel(label)}>Delete</button>
              </>}
            </div>)}
            <form className="label-create" onSubmit={addLabel}>
              <label htmlFor="label-name">New label</label>
              <input id="label-name" name="labelName" required maxLength={80} />
              <button type="submit">Add label</button>
            </form>
            {labelError && <p className="error" role="alert">{labelError}</p>}
          </div>

      </section></div>}
      {selected && !conflictOpen && <NoteEditor
        key={selected.id}
        note={selected}
        theme={resolvedTheme}
        linkPreviews={account.preferences.linkPreviews === true}
        persistence={automaticPersistence}
        initialImage={initialImage}
        baseEpoch={selectedEpoch}
        db={manager.db}
        timestamp={() => manager.intentTimestamp()}
        recovered={selectedDraft}
        labels={labels}
        onCreateLabel={name => manager.createLabel(name)}
        checklistSettings={preferences}
        onClose={() => { setSelected(null); setInitialImage(undefined) }}
        onSave={async (note, input, key, draft) => { await manager.save(note, input, key, draft) }}
        onSaveCopy={(note, input, key, draft, intent) => manager.saveRecoveryCopy(note, input, key, draft, intent)}
        onConvert={(note, source, key, draft, metadata) => manager.convert(note, source, key, draft, metadata)}
        onConvertToText={(note, key, draft, metadata) => manager.convertToText(note, key, draft, metadata)}
        onTrash={(note, key) => manager.trash(note, key)}
        onRestore={(note, key) => manager.restore(note, key)}
        onPurge={(note, key) => manager.purge(note, key)}
      />}
      {shortcutsOpen && <div className="modal-backdrop" onClick={(event) => { if (event.currentTarget === event.target) setShortcutsOpen(false) }}><section ref={shortcutsDialog} className="labels-dialog shortcuts-dialog" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title"><div className="editor-header"><h2 id="shortcuts-title">Keyboard shortcuts</h2><button type="button" className="icon-button" aria-label="Close shortcuts" onClick={() => setShortcutsOpen(false)}><IconX aria-hidden="true" /></button></div>
        <dl className="shortcuts-list">
          <div><dt><kbd>/</kbd></dt><dd>Focus search</dd></div>
          <div><dt><kbd>c</kbd></dt><dd>New note</dd></div>
          <div><dt><kbd>l</kbd></dt><dd>New checklist</dd></div>
          <div><dt><kbd>Alt</kbd> + <kbd>↑</kbd> / <kbd>↓</kbd></dt><dd>Reorder focused note</dd></div>
          <div><dt><kbd>Tab</kbd> / <kbd>Shift</kbd>+<kbd>Tab</kbd></dt><dd>Indent or outdent checklist item</dd></div>
          <div><dt><kbd>Backspace</kbd></dt><dd>Remove empty checklist item</dd></div>
          <div><dt><kbd>Ctrl</kbd> + Click</dt><dd>Open link inside note editor</dd></div>
          <div><dt><kbd>Esc</kbd></dt><dd>Close editor, menu, or clear selection</dd></div>
          <div><dt><kbd>?</kbd></dt><dd>Show this help</dd></div>
        </dl>
      </section></div>}
      {conflict && conflictOpen && <section ref={conflictDialog} tabIndex={-1} className="conflict-view" role="dialog" aria-modal="true" aria-labelledby="conflict-title">
        <h2 id="conflict-title">Sync conflict</h2>
        <button type="button" onClick={() => setConflictOpen(false)}>Close conflict</button>
        {error && <p className="error" role="alert">{error}</p>}
        {conflict.copyError && <p role="alert">{conflict.copyError}</p>}
        {conflict.copyNoteId && <p role="status">The copy is saved on this device and waiting for server confirmation. The original draft stays here until it finishes.</p>}
        {!!conflict.unavailableAttachmentIds?.length && <p role="status">Some files are no longer available: {conflict.unavailableAttachmentIds.join(', ')}. The copy can keep its text, drawing strokes and available files.</p>}
        <div className="conflict-columns">
          <div><h3>This device</h3><p>{conflict.local.title}</p><pre>{conflict.local.plainText}</pre></div>
          <div><h3>Server</h3><p>{conflict.remote?.title ?? 'Deleted on the server'}</p><pre>{conflict.remote?.plainText ?? 'The server version is deleted.'}</pre></div>
        </div>
        <div className="editor-actions">
          <button type="button" disabled={!!conflict.copyNoteId} onClick={() => void manager.keepServer(conflict.noteId).then(() => setConflictOpen(false)).catch(reportSyncFailure)}>Keep server</button>
          <button className="primary" type="button" disabled={!!conflict.copyNoteId} onClick={() => void manager.keepAsCopy(conflict.noteId, !!conflict.unavailableAttachmentIds?.length).catch(reportSyncFailure)}>{conflict.unavailableAttachmentIds?.length ? 'Save copy without unavailable files' : 'Keep local as a copy'}</button>
        </div>
      </section>}
    </>
}
