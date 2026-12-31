import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { liveQuery } from 'dexie'
import { EditorContent, useEditor } from '@tiptap/react'
import { IconCheck, IconX, IconBold, IconItalic, IconUnderline, IconStrikethrough, IconList, IconListNumbers, IconBlockquote, IconCodeDots, IconArrowBackUp, IconArrowForwardUp, IconCode, IconPalette, IconPhoto, IconBell, IconDots, IconPin, IconPinFilled, IconTag, IconExternalLink } from './icons'
import { LabelPicker } from './LabelPicker'
import { LinkPreviewCard } from './LinkPreviewCard'
import { ChecklistEditor } from './ChecklistEditor'
import { ChecklistSettings } from './ChecklistSettings'
import { exceedsTitleLimit, titleHint } from './noteLimits'
import type { PreferenceControls } from './usePreferences'
import { IconSettings, IconChevronDown } from './icons'
import { backgrounds, noteColors, noteStyle, type ThemeName } from './appearance'
import { useModalFocus } from './useModalFocus'
import { attachmentMetadataRequest, completeUploadRequest, createUploadRequest, uploadContentRequest } from './api'
import { ProcessingControls } from './ProcessingControls'
import { ReminderControls } from './ReminderControls'
import { HistoryControls } from './HistoryControls'

const DrawingCanvas = lazy(() => import('./DrawingCanvas').then((module) => ({ default: module.DrawingCanvas })))
const AudioRecorder = lazy(() => import('./AudioRecorder').then((module) => ({ default: module.AudioRecorder })))
import { accountResourceUrl } from './identity'
import type { AccountDatabase, DraftReceipt, LocalDraft } from './local'
import { changeChecklistItem, removeChecklistItem, subtreeEnd } from './checklist'
import { AutomaticSave, type AutomaticPersistence, type AutomaticValues } from './automaticSave'
import { useAutomaticSave } from './useAutomaticSave'
import { useDraft } from './useDraft'
import type { RecoveryCopyIntent } from './queueRecovery'
import { registerUpdateGuard } from './updateSafety'
import { emptyDrawing, type DrawingDocument } from '@openkeep/content'
import { singlePreviewUrl, type Attachment, type Label, type Note } from '@openkeep/contracts'
import {
  editorExtensions,
  contentToMarkdown,
  contentToPlainText,
  emptyDocument,
  markdownToContent,
  markdownToChecklist,
  type ChecklistItem,
  type ContentDocument
} from '@openkeep/content'

type EditorDraftValues = {
  pinned?: boolean; archived?: boolean
  title: string; items: ChecklistItem[]; color: string; background: string | null; labelIds: string[]; attachmentIds: string[]
  drawing: DrawingDocument | null; drawingPreviewSource: string; audioAttachmentId: string | null; sourceMode: boolean; sourceDraft: string; richDocument: ContentDocument
}

function drawingSource(drawing: DrawingDocument | null) {
  return drawing ? JSON.stringify({ version: drawing.version, width: drawing.width, height: drawing.height, backgroundAttachmentId: drawing.backgroundAttachmentId, strokes: drawing.strokes }) : ''
}

function safeLinkHref(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  return lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:') ? trimmed : null
}

type ActiveLinkState = { href: string; top: number; left: number; source: 'selection' | 'hover' }

export type NoteEditorProps = {
  note: Note
  theme?: ThemeName
  initialImage?: File | undefined
  baseEpoch: number | string | undefined
  db: AccountDatabase
  persistence: AutomaticPersistence
  timestamp: () => string
  recovered: LocalDraft | null
  labels: Label[]
  onCreateLabel: (name: string) => Promise<Label>
  checklistSettings: PreferenceControls
  onClose: () => void
  onSave: (note: Note, input: Record<string, unknown>, operationId: string, draft?: DraftReceipt) => Promise<void>
  onSaveCopy: (note: Note, input: Record<string, unknown>, operationId: string, draft: DraftReceipt, intent: RecoveryCopyIntent) => Promise<void>
  onConvert: (note: Note, source: string, operationId: string, draft?: DraftReceipt, metadata?: Record<string, unknown>) => Promise<void>
  onConvertToText?: (note: Note, operationId: string, draft?: DraftReceipt, metadata?: Record<string, unknown>) => Promise<void>
  onTrash: (note: Note, operationId: string) => Promise<void>
  onRestore: (note: Note, operationId: string) => Promise<void>
  onPurge: (note: Note, operationId: string) => Promise<void>
  onDirtyChange?: (dirty: boolean) => void
  linkPreviews?: boolean
  capture?: { onCreated: (note: Note) => void }
}

export function NoteEditor({ note: currentNote, theme: themeProp, initialImage, baseEpoch, db, persistence, timestamp, recovered, labels, onCreateLabel, checklistSettings, onClose, onSave, onSaveCopy, onConvert, onConvertToText, onTrash, onRestore, onPurge, onDirtyChange, linkPreviews, capture }: NoteEditorProps) {
  const activeTheme: ThemeName = themeProp ?? (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const note = recovered?.baseNote ?? currentNote
  const canSetChecklist = note.type === 'checklist' && !note.trashed
  const { checklistMoveChecked = true, checklistNewItem = 'bottom' } = checklistSettings.values
  const exceptionalRecovery = Boolean(recovered && (recovered.recoveryOperation || recovered.replacesOperationId || (!recovered.automatic && recovered.baseNote)))
  const [remoteNote, setRemoteNote] = useState<{ revision: number; plainText: string } | null>(() => note.revision > 0 ? { revision: note.revision, plainText: note.plainText } : null)
  const serverReady = Boolean(remoteNote && remoteNote.revision > 0)
  const initial = recovered?.values as Partial<EditorDraftValues> | undefined
  const [title, setTitle] = useState(initial?.title ?? note.title)
  const titleHintId = useId()
  const titleTooLong = exceedsTitleLimit(title)
  const [items, setItems] = useState<ChecklistItem[]>(initial?.items ?? note.checklist ?? [])
  const [color, setColor] = useState(initial?.color ?? note.color)
  const [background, setBackground] = useState<string | null>(initial ? initial.background ?? null : note.background)
  const [pinned, setPinned] = useState(initial?.pinned ?? note.pinned)
  const [archived, setArchived] = useState(initial?.archived ?? note.archived)
  const [labelIds, setLabelIds] = useState(initial?.labelIds ?? note.labelIds)
  const [attachmentIds, setAttachmentIds] = useState(initial?.attachmentIds ?? note.attachmentIds)
  const [uploadFile, setUploadFile] = useState<File | null>(initialImage ?? null)
  const [uploadId, setUploadId] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState(0)
  const uploadCompletionId = useRef<string | null>(null)
  const [drawing, setDrawing] = useState<DrawingDocument | null>(initial ? initial.drawing ?? null : note.drawing)
  const [drawingOpen, setDrawingOpen] = useState(false)
  const [drawingUploadFailed, setDrawingUploadFailed] = useState(false)
  const [drawingPreviewSource, setDrawingPreviewSource] = useState(initial?.drawingPreviewSource ?? drawingSource(note.drawing))
  const drawingDirty = Boolean(drawing && (drawingSource(drawing) !== drawingPreviewSource || (drawing.previewAttachmentId && !attachmentIds.includes(drawing.previewAttachmentId))))
  const [attachmentKinds, setAttachmentKinds] = useState<Record<string, Attachment['kind']>>({})
  const [attachmentNames, setAttachmentNames] = useState<Record<string, string>>({})
  const [mediaPopoverOpen, setMediaPopoverOpen] = useState(false)
  const [historyPopoverOpen, setHistoryPopoverOpen] = useState(false)
  const previewFile = useRef<{ source: string; file: File } | null>(null)
  const pendingSelection = Boolean(uploadFile && uploadFile !== previewFile.current?.file)
  const drawingCanvas = useRef<HTMLCanvasElement | null>(null)
  const [audioAttachmentId, setAudioAttachmentId] = useState<string | null>(initial ? initial.audioAttachmentId ?? null : note.audioAttachmentId)
  const audioAttachmentIdRef = useRef(audioAttachmentId); audioAttachmentIdRef.current = audioAttachmentId
  const [audioOpen, setAudioOpen] = useState(false)
  const [audioActive, setAudioActive] = useState(false)
  const [activeItem, setActiveItem] = useState<string | null>(null)
  const [sourceMode, setSourceMode] = useState(initial?.sourceMode ?? false)
  const [sourceDraft, setSourceDraft] = useState(initial?.sourceDraft ?? '')
  const rawConversionSource = sourceMode && recovered?.recoveryOperation?.kind === 'convert'
  const [richDocument, setRichDocument] = useState(initial?.richDocument ?? note.document ?? emptyDocument())
  const [dirty, setDirty] = useState(Boolean(recovered || (capture && (note.title || note.plainText))))
  const [busy, setBusy] = useState(false)
  const [uploadBusy, setUploadBusy] = useState(false)
  const currentActivity = useRef({ busy, pendingSelection, uploadFile, audioActive })
  currentActivity.current = { busy, pendingSelection, uploadFile, audioActive }
  const updateActivity = useRef(false)
  updateActivity.current = busy || audioActive || drawingDirty || Boolean(uploadFile)
  useEffect(() => registerUpdateGuard({ blocked: () => updateActivity.current }), [])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [dropActive, setDropActive] = useState(false)
  const operation = useRef<{ key: string; payload: string } | null>(null)
  const draftValues = { title, items, color, background, labelIds, attachmentIds, drawing, drawingPreviewSource, audioAttachmentId, sourceMode, sourceDraft, richDocument,
    pinned, archived }
  const draft = useDraft(db, `note:${note.id}`, note.id, note, draftValues, dirty && exceptionalRecovery, recovered, timestamp, baseEpoch, busy)
  const automaticValues: AutomaticValues = { ...draftValues, type: note.type }
  const automatic = useAutomaticSave(() => new AutomaticSave({ db, persistence, noteId: note.id,
    base: capture && !recovered?.baseNote ? null : { ...note, localEpoch: recovered ? recovered.epoch : baseEpoch }, epoch: recovered ? recovered.epoch : baseEpoch,
    recovered, kind: capture ? 'capture' : 'editor', timestamp }), automaticValues, dirty && !exceptionalRecovery && !note.trashed)
  const resourceId = automatic.base?.id ?? note.id
  useEffect(() => {
    setRemoteNote(null)
    if (capture && !automatic.base) return
    const subscription = liveQuery(() => db.remoteNotes.get(resourceId)).subscribe({
      next: (remote) => setRemoteNote(remote && remote.revision > 0 ? { revision: remote.revision, plainText: remote.plainText } : null),
      error: () => setRemoteNote(null)
    })
    return () => subscription.unsubscribe()
  }, [db, resourceId, Boolean(capture && !automatic.base)])
  const latestValues = useRef(automaticValues); latestValues.current = automaticValues
  const latestEditorDoc = useRef<ContentDocument | null>(null)
  const dialog = useModalFocus<HTMLElement>(!capture, () => { void requestClose() })
  const editorWrapRef = useRef<HTMLDivElement | null>(null)
  const [activeLink, setActiveLink] = useState<ActiveLinkState | null>(null)
  const linkHideTimer = useRef<number | null>(null)
  const hoveringLink = useRef(false)
  const editor = useEditor({
    extensions: editorExtensions,
    shouldRerenderOnTransaction: true,
    editable: !note.trashed,
    content: richDocument.document,
    editorProps: { attributes: { 'aria-label': capture ? 'New note text' : 'Rich text editor', 'data-placeholder': 'Take a note…' } },
    onUpdate: ({ editor }) => {
      const nextDoc: ContentDocument = { version: 1, document: editor.getJSON() as ContentDocument['document'] }
      latestEditorDoc.current = nextDoc
      setRichDocument(nextDoc)
      setDirty(true)
    }
  })
  const clearLinkHideTimer = () => {
    if (linkHideTimer.current !== null) {
      window.clearTimeout(linkHideTimer.current)
      linkHideTimer.current = null
    }
  }
  const measureLink = (anchor: HTMLAnchorElement, source: 'selection' | 'hover'): ActiveLinkState | null => {
    const wrap = editorWrapRef.current
    const href = safeLinkHref(anchor.getAttribute('href'))
    if (!wrap || !href) return null
    const wrapRect = wrap.getBoundingClientRect()
    const rect = anchor.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return null
    const top = rect.bottom - wrapRect.top + 4
    const left = Math.max(0, Math.min(rect.left - wrapRect.left, Math.max(0, wrapRect.width - 136)))
    return { href, top, left, source }
  }
  const syncSelectedLinkRef = useRef<() => void>(() => {})
  syncSelectedLinkRef.current = () => {
    if (!editor || sourceMode || !editor.isActive('link')) {
      setActiveLink((current) => current?.source === 'selection' ? null : current)
      return
    }
    try {
      const domPos = editor.view.domAtPos(editor.state.selection.from)
      const element = domPos.node instanceof Element ? domPos.node : domPos.node.parentElement
      const anchor = element?.closest('a[href]') as HTMLAnchorElement | null
      if (anchor) {
        const measured = measureLink(anchor, 'selection')
        if (measured) { setActiveLink(measured); return }
      }
    } catch { /* ignore transient editor DOM positions */ }
    setActiveLink((current) => current?.source === 'selection' ? null : current)
  }
  const scheduleHideHoverLink = () => {
    clearLinkHideTimer()
    linkHideTimer.current = window.setTimeout(() => {
      linkHideTimer.current = null
      if (hoveringLink.current) return
      setActiveLink((current) => current?.source === 'hover' ? null : current)
      syncSelectedLinkRef.current()
    }, 220)
  }
  useEffect(() => {
    if (!editor || sourceMode) {
      clearLinkHideTimer()
      setActiveLink(null)
      return
    }
    const handleSelection = () => syncSelectedLinkRef.current()
    const handleBlur = () => {
      clearLinkHideTimer()
      linkHideTimer.current = window.setTimeout(() => {
        linkHideTimer.current = null
        if (!hoveringLink.current) setActiveLink(null)
      }, 150)
    }
    editor.on('selectionUpdate', handleSelection)
    editor.on('update', handleSelection)
    editor.on('focus', handleSelection)
    editor.on('blur', handleBlur)
    return () => {
      clearLinkHideTimer()
      editor.off('selectionUpdate', handleSelection)
      editor.off('update', handleSelection)
      editor.off('focus', handleSelection)
      editor.off('blur', handleBlur)
    }
  }, [editor, sourceMode])
  const editorPlainText = note.type === 'text' ? (sourceMode ? sourceDraft : contentToPlainText(richDocument)) : ''
  const editorPreviewUrl = singlePreviewUrl(editorPlainText, true)
  const syncedPreviewUrl = note.type === 'text' && !note.trashed && remoteNote && remoteNote.revision > 0 ? singlePreviewUrl(remoteNote.plainText, true) : null
  const showEditorLinkPreview = Boolean(linkPreviews && !capture && syncedPreviewUrl && editorPreviewUrl && singlePreviewUrl(syncedPreviewUrl) === singlePreviewUrl(editorPreviewUrl))
  const textStyle = (() => {
    if (!editor) return null
    const { doc, selection } = editor.state
    if (selection.empty) return editor.isActive('heading') ? Number(editor.getAttributes('heading').level) : editor.isActive('paragraph') ? 0 : null
    const styles = new Set<number>()
    for (const { $from, $to } of selection.ranges) doc.nodesBetween($from.pos, $to.pos, (node, position) => {
      if (!node.isTextblock) return
      // Tiptap appends an empty paragraph after headings. It is not a second text style.
      if (node.type.name === 'paragraph' && !node.content.size && position + node.nodeSize === doc.content.size) return
      if (position + 1 >= $to.pos || position + node.nodeSize - 1 <= $from.pos) return
      styles.add(node.type.name === 'heading' ? Number(node.attrs.level) : node.type.name === 'paragraph' ? 0 : -1)
    })
    return styles.size === 1 ? [...styles][0] : null
  })()
  const headingBlocked = (() => {
    if (!editor) return false
    let inTable = editor.isActive('table')
    for (const { $from, $to } of editor.state.selection.ranges) editor.state.doc.nodesBetween($from.pos, $to.pos, node => {
      if (node.type.name === 'table') inTable = true
    })
    return inTable
  })()
  function setTextStyle(level: 0 | 1 | 2 | 3) {
    if (!editor) return
    if (level && headingBlocked) return
    const { doc, selection } = editor.state
    const last = doc.lastChild
    let command = editor.chain().focus()
    if (!selection.empty && selection.ranges.length === 1 && doc.childCount > 1 && last?.type.name === 'paragraph' && !last.content.size) {
      const end = doc.content.size - last.nodeSize - 1
      // Keep repeated heading changes from converting the editor's empty tail into extra headings.
      if (selection.to > end && selection.from <= end) {
        let start: number | undefined
        let finish: number | undefined
        doc.nodesBetween(selection.from, end, (node, position) => {
          if (!node.isTextblock) return
          const from = Math.max(selection.from, position + 1)
          const to = Math.min(end, position + node.nodeSize - 1)
          if (from > to) return
          start ??= from
          finish = to
        })
        if (start !== undefined && finish !== undefined) command = command.setTextSelection(selection.anchor > selection.head ? { from: finish, to: start } : { from: start, to: finish })
      }
    }
    if (level === 0) command.setParagraph().run()
    else command.setHeading({ level }).run()
  }

  const closeRef = useRef(requestClose); closeRef.current = requestClose
  const keepOpen = useRef(false); keepOpen.current = audioActive || pendingSelection || busy || !automatic.durable
  useEffect(() => {
    if (!capture) return
    const outside = (event: PointerEvent) => {
      if (dialog.current && !event.composedPath().includes(dialog.current)) void closeRef.current()
    }
    const guard = (event: Event) => {
      if (!keepOpen.current || !dialog.current || event.composedPath().includes(dialog.current)) return
      if (event instanceof KeyboardEvent && !['Enter', ' '].includes(event.key)) return
      event.preventDefault(); event.stopPropagation(); void closeRef.current()
    }
    document.addEventListener('pointerdown', guard, true)
    document.addEventListener('click', guard, true)
    document.addEventListener('keydown', guard, true)
    document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('pointerdown', guard, true); document.removeEventListener('click', guard, true); document.removeEventListener('keydown', guard, true) }
  }, [Boolean(capture)])
  useEffect(() => { if (capture && note.type === 'text') editor?.commands.focus('end') }, [editor])

  useEffect(() => { onDirtyChange?.(exceptionalRecovery ? dirty : automatic.working || !automatic.durable) }, [dirty, automatic.working, automatic.durable, recovered, onDirtyChange])
  useEffect(() => { editor?.setEditable(!note.trashed && !busy, false) }, [editor, note.trashed, busy])
  const attachmentKey = JSON.stringify(attachmentIds)
  useEffect(() => {
    if (!drawingOpen) return
    let active = true
    for (const id of attachmentIds) {
      if (attachmentKinds[id]) continue
      void attachmentMetadataRequest(id).then((media) => {
        if (active) {
          setAttachmentKinds((current) => ({ ...current, [id]: media.kind }))
          setAttachmentNames((current) => ({ ...current, [id]: media.filename }))
        }
      }).catch(() => {})
    }
    return () => { active = false }
  }, [drawingOpen, attachmentKey])

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (currentActivity.current.busy || (exceptionalRecovery && dirty) || automatic.working || !automatic.durable || uploadFile || audioActive) event.preventDefault()
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty, uploadFile, audioActive, recovered, automatic.working, automatic.durable])

  const knownLabelIds = useRef<Set<string>>(new Set(labels.map((label) => label.id)))
  useEffect(() => {
    const currentIds = new Set(labels.map((label) => label.id))
    const removed = [...knownLabelIds.current].filter((id) => !currentIds.has(id))
    if (removed.length > 0) {
      const removedSet = new Set(removed)
      setLabelIds((current) => current.some((id) => removedSet.has(id)) ? current.filter((id) => !removedSet.has(id)) : current)
    }
    knownLabelIds.current = currentIds
  }, [labels])
  useEffect(() => { if (!drawingDirty) setDrawingUploadFailed(false) }, [drawingDirty])

  function closeAfterIntent() {
    if (currentActivity.current.audioActive) { setError('Stop or cancel the recording before closing.'); return }
    if (currentActivity.current.pendingSelection) { setError('Retry or explicitly discard the selected file before closing.'); return }
    onClose()
  }

  function syncLiveEditorToAutomatic() {
    if (!editor || sourceMode || note.type !== 'text' || note.trashed || exceptionalRecovery) return
    const observer = (editor.view as unknown as { domObserver?: { forceFlush?: () => void; flush?: () => void } }).domObserver
    observer?.forceFlush?.()
    observer?.flush?.()
    if (latestEditorDoc.current) {
      const nextValues: AutomaticValues = { ...latestValues.current, richDocument: latestEditorDoc.current }
      latestValues.current = nextValues
      automatic.session.offer(nextValues)
    }
  }

  async function requestClose() {
    if (currentActivity.current.busy) return
    if (currentActivity.current.audioActive) { setError('Stop or cancel the recording before closing.'); return }
    if (currentActivity.current.pendingSelection) { setError('The selected file has not been added. Retry the upload or explicitly discard the selected file before closing.'); return }
    try {
      if (exceptionalRecovery) await draft.persist()
      else {
        syncLiveEditorToAutomatic()
        try {
          await flushDrawing()
        } catch (drawingError) {
          await automatic.flush().catch(() => {})
          setDrawingUploadFailed(true)
          throw drawingError
        }
        const result = await automatic.flush()
        if (!result.durable) throw new Error('These changes have not reached device storage.')
        if (capture && result.error) throw new Error(result.error)
        if (capture && result.base) capture.onCreated(result.base)
      }
      if (!currentActivity.current.busy) closeAfterIntent()
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'These changes could not be saved on this device. Copy them before closing or try again.') }
  }

  async function closeWithLocalDrawing() {
    if (currentActivity.current.busy) return
    if (currentActivity.current.audioActive) { setError('Stop or cancel the recording before closing.'); return }
    if (currentActivity.current.pendingSelection) { setError('The selected file has not been added. Retry the upload or explicitly discard the selected file before closing.'); return }
    setBusy(true)
    try {
      syncLiveEditorToAutomatic()
      const result = await automatic.flush()
      if (!result.durable) throw new Error('These changes have not reached device storage.')
      await automatic.session.markError('The drawing preview could not be uploaded yet. Open this note when online to finish uploading it.')
      if (capture && result.base) capture.onCreated(result.base)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'These changes could not be saved on this device. Copy them before closing or try again.')
    } finally {
      setBusy(false)
    }
  }

  async function runLifecycleAction(work: () => Promise<void>, fallback: string) {
    if (currentActivity.current.busy) return
    setBusy(true)
    setError('')
    try {
      await work()
      closeAfterIntent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback)
    } finally {
      setBusy(false)
    }
  }

  async function actionBase(synchronize = false): Promise<Note> {
    if (exceptionalRecovery) return note
    await flushDrawing()
    const result = await automatic.flush()
    if (!result.durable || result.error) throw new Error(result.error || 'These changes have not reached device storage.')
    if (synchronize) {
      await persistence.synchronize?.()
      if (await db.outbox.where('noteId').equals(automatic.session.base?.id ?? note.id).count() || await db.conflicts.get(automatic.session.base?.id ?? note.id)) throw new Error('These changes are still waiting to sync. Restore a revision after they have synced or resolve the conflict first.')
    }
    return await automatic.session.refreshBase() ?? note
  }

  function currentDocument(): ContentDocument | null {
    if (note.type !== 'text') return null
    if (sourceMode) return markdownToContent(sourceDraft)
    if (!editor) throw new Error('The editor is still loading.')
    return { version: 1, document: editor.getJSON() as ContentDocument['document'] }
  }

  async function save(overrides: Record<string, unknown> = {}, asCopy = false) {
    if (pendingSelection) { setError('Retry or discard the selected file before saving the note.'); return }
    setBusy(true)
    setError('')
    try {
      const literalCopy = asCopy && rawConversionSource
      const copyIntent: RecoveryCopyIntent = literalCopy ? { kind: 'literal-source', source: sourceDraft } : { kind: 'note' }
      const document = literalCopy ? null : currentDocument()
      let saveAttachmentIds = attachmentIds
      let saveDrawing = drawing
      let savePreviewSource = drawingPreviewSource
      if (drawing && drawingDirty) {
        const source = drawingSource(drawing)
        if (previewFile.current?.source !== source) {
          const { renderDrawingPreview } = await import('./DrawingCanvas')
          const canvas = await renderDrawingPreview(drawing)
          const encoded = canvas.toDataURL('image/png').split(',')[1]
          if (!encoded) throw new Error('The drawing preview could not be created.')
          const blob = new Blob([Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))], { type: 'image/png' })
          previewFile.current = { source, file: new File([blob], 'drawing.png', { type: 'image/png' }) }
        }
        const preview = await upload(previewFile.current.file, 'drawing', false)
        if (!preview) throw new Error('The drawing could not be saved.')
        saveAttachmentIds = [...saveAttachmentIds.filter((id) => id !== drawing.previewAttachmentId), preview]
        saveDrawing = { ...drawing, previewAttachmentId: preview }
        savePreviewSource = source
        setAttachmentIds(saveAttachmentIds)
        setDrawing(saveDrawing)
        setDrawingPreviewSource(source)
      }
      const input = {
        ...(exceptionalRecovery ? { pinned: initial?.pinned ?? note.pinned, archived: initial?.archived ?? note.archived } : {}),
        title,
        color,
        background,
        labelIds,
        attachmentIds: saveAttachmentIds,
        ...(saveDrawing ? { drawing: saveDrawing } : {}),
        audioAttachmentId,
        ...(document ? { content: { format: 'json', value: document } } : {}),
        ...(note.type === 'checklist' && !literalCopy ? { checklist: items } : {}),
        ...overrides
      }
      const payload = JSON.stringify(literalCopy ? { input, copyIntent } : input)
      if (!operation.current || operation.current.payload !== payload) {
        operation.current = { key: crypto.randomUUID(), payload }
      }
      const receipt = await draft.persist({ ...draftValues, attachmentIds: saveAttachmentIds, drawing: saveDrawing, drawingPreviewSource: savePreviewSource })
      if (asCopy && receipt) await onSaveCopy(note, input, operation.current.key, receipt, copyIntent)
      else await onSave(note, input, operation.current.key, receipt)
      operation.current = null
      setDirty(false)
      closeAfterIntent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The note could not be saved.')
    } finally {
      setBusy(false)
    }
  }

  async function convert() {
    if (pendingSelection) { setError('Retry or discard the selected file before converting the note.'); return }
    setBusy(true)
    setError('')
    try {
      if (drawingDirty) throw new Error('Save the drawing before converting this note. The full draft is preserved.')
      if (!exceptionalRecovery) {
        const result = await automatic.flush()
        if (!result.durable) throw new Error('These changes have not reached device storage.')
        if (await db.conflicts.get(automatic.session.base?.id ?? note.id)) throw new Error('Resolve the note conflict before converting this source. Your source is preserved.')
        await automatic.session.refreshBase()
      }
      const conversionSource = sourceMode
        ? sourceDraft
        : (() => {
            const plain = contentToPlainText(currentDocument() ?? emptyDocument())
            const lines = plain.split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean)
            if (!lines.length) throw new Error('Add at least one line of text before converting to a checklist.')
            return lines.map((line) => /^- \[[ xX]\] /.test(line) ? line : `- [ ] ${line.replace(/^[-*+]\s+/, '')}`).join('\n')
          })()
      const metadata = { title, color, background, labelIds, attachmentIds, ...(drawing ? { drawing } : {}), audioAttachmentId }
      const payload = JSON.stringify({ source: conversionSource, metadata })
      if (!operation.current || operation.current.payload !== payload) {
        operation.current = { key: crypto.randomUUID(), payload }
      }
      const preserved = exceptionalRecovery ? undefined : await automatic.session.preservedConversion()
      if (capture && !automatic.session.base) {
        if (!preserved) throw new Error('The source has not reached device storage. Try again.')
        const created = await persistence.create({ title, color, background, labelIds, attachmentIds,
          ...(drawing ? { drawing } : {}), ...(audioAttachmentId ? { audioAttachmentId } : {}),
          id: note.id, type: 'checklist', checklist: markdownToChecklist(conversionSource, note.id, 1), pinned, archived }, note.id, preserved.receipt)
        capture.onCreated(created)
        closeAfterIntent()
        return
      }
      await onConvert(preserved?.base ?? automatic.session.base ?? note, conversionSource, operation.current.key, exceptionalRecovery ? await draft.persist() : preserved?.receipt, metadata)
      operation.current = null
      closeAfterIntent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The source could not be converted.')
    } finally {
      setBusy(false)
    }
  }

  async function convertToText() {
    if (!onConvertToText) return
    if (pendingSelection) { setError('Retry or discard the selected file before converting the note.'); return }
    setBusy(true)
    setError('')
    try {
      if (drawingDirty) throw new Error('Save the drawing before converting this note. The full draft is preserved.')
      const base = await actionBase()
      const metadata = { title, color, background, labelIds, attachmentIds, ...(drawing ? { drawing } : {}), audioAttachmentId }
      await onConvertToText(base, crypto.randomUUID(), undefined, metadata)
      closeAfterIntent()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The checklist could not be converted to text.')
    } finally {
      setBusy(false)
    }
  }

  async function duplicateNote() {
    if (pendingSelection || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const id = crypto.randomUUID()
      const copyTitle = title.trim() ? `${title.trim()} (copy)` : 'Untitled (copy)'
      const baseInput = {
        id,
        title: copyTitle,
        color,
        background,
        labelIds,
        attachmentIds,
        ...(drawing ? { drawing } : {}),
        ...(audioAttachmentId ? { audioAttachmentId } : {}),
        pinned: false,
        archived: false
      }
      if (note.type === 'text') {
        const document = currentDocument() ?? emptyDocument()
        await persistence.create({ ...baseInput, type: 'text', content: { format: 'json', value: document } }, id, { key: `copy:${id}`, token: id, queuedAt: timestamp() })
      } else {
        const idMap = new Map<string, string>()
        for (const item of items) idMap.set(item.id, crypto.randomUUID())
        const copiedItems = items.map((item) => ({
          id: idMap.get(item.id)!,
          text: item.text,
          checked: item.checked,
          parentId: item.parentId ? (idMap.get(item.parentId) ?? null) : null
        }))
        await persistence.create({ ...baseInput, type: 'checklist', checklist: copiedItems }, id, { key: `copy:${id}`, token: id, queuedAt: timestamp() })
      }
      setNotice('Copied note to board.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The note could not be copied.')
    } finally {
      setBusy(false)
    }
  }

  async function copyContent(asMarkdown: boolean) {
    setError('')
    setNotice('')
    try {
      let text: string
      if (note.type === 'text') {
        if (asMarkdown) {
          text = sourceMode ? sourceDraft : contentToMarkdown(currentDocument() ?? emptyDocument())
        } else {
          text = contentToPlainText(currentDocument() ?? emptyDocument())
        }
      } else {
        const depths = new Map<string, number>()
        const lines = items.map((item) => {
          const depth = item.parentId ? (depths.get(item.parentId) ?? 0) + 1 : 0
          depths.set(item.id, depth)
          const indent = '  '.repeat(Math.min(depth, 5))
          return asMarkdown ? `${indent}- [${item.checked ? 'x' : ' '}] ${item.text}` : `${indent}${item.text}`
        })
        text = lines.join('\n')
      }
      const output = title.trim() ? `${asMarkdown ? `# ${title.trim()}\n\n` : `${title.trim()}\n\n`}${text}` : text
      await navigator.clipboard.writeText(output)
      setNotice(asMarkdown ? 'Copied as Markdown.' : 'Copied plain text.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not copy to clipboard.')
    }
  }

  function handleImageTransfer(files: FileList | File[]) {
    if (note.trashed || busy || uploadBusy || pendingSelection) return false
    const supported = ['image/png', 'image/jpeg', 'image/webp']
    const imageFile = Array.from(files).find((candidate) => supported.includes(candidate.type))
    if (!imageFile) return false
    void upload(imageFile)
    return true
  }

  async function upload(file: File, kind: 'image' | 'drawing' | 'audio' = 'image', manageBusy = true) {
    if (currentActivity.current.pendingSelection && currentActivity.current.uploadFile !== file) {
      setError('Retry or discard the selected file before choosing another file. The original file is still here.'); return
    }
    if (manageBusy) setUploadBusy(true)
    setError('')
    const retryId = uploadFile === file ? uploadId : null
    if (!retryId) uploadCompletionId.current = null
    setUploadFile(file)
    setUploadProgress(0)
    try {
      const stagedId = retryId ?? (await createUploadRequest(file, kind, crypto.randomUUID())).uploadId
      setUploadId(stagedId)
      await uploadContentRequest(stagedId, file, setUploadProgress)
      uploadCompletionId.current ??= crypto.randomUUID()
      await completeUploadRequest(stagedId, uploadCompletionId.current)

      if (kind === 'audio') {
        const previousAudioId = audioAttachmentIdRef.current
        setAttachmentIds((current) => [...current.filter((item) => item !== previousAudioId && item !== stagedId), stagedId])
      } else if (kind !== 'drawing') {
        setAttachmentIds((current) => [...current, stagedId])
      }
      setAttachmentKinds((current) => ({ ...current, [stagedId]: kind }))
      setUploadFile(null)
      setUploadId(null)
      uploadCompletionId.current = null
      setDirty(true)
      return stagedId
    } catch (cause) {
      setError(cause instanceof Error ? `${cause.message} The note text is unchanged.` : 'Upload failed. The note text is unchanged.')
    } finally {
      if (manageBusy) setUploadBusy(false)
    }
  }

  async function retrySelectedFile() {
    const file = currentActivity.current.uploadFile
    if (!file) return
    const kind = file.type.startsWith('audio/') ? 'audio' : 'image'
    const id = await upload(file, kind)
    if (id && kind === 'audio') setAudioAttachmentId(id)
  }

  async function discardSelectedImage() {
    const provisional = Boolean(initialImage && !dirty && !title && !note.title && !note.plainText && !attachmentIds.length)
    if (!window.confirm(provisional ? 'Discard the selected image and move this empty image note to trash?' : 'Discard the selected file? Your note text and saved draft will stay.')) return
    setBusy(true)
    try {
      if (provisional) await onTrash(note, crypto.randomUUID())
      setUploadFile(null); setUploadId(null); uploadCompletionId.current = null; setError('')
      if (provisional) onClose()
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The selected file could not be discarded. Try again. The file is still here.') }
    finally { setBusy(false) }
  }

  const drawingWork = useRef<Promise<void> | null>(null)
  const flushDrawingRef = useRef<() => Promise<void>>(async () => {})
  async function flushDrawing() { return flushDrawingRef.current() }
  flushDrawingRef.current = async () => {
    if (drawingWork.current) { await drawingWork.current; return flushDrawingRef.current() }
    const current = latestValues.current
    const source = drawingSource(current.drawing)
    if (!current.drawing || source === current.drawingPreviewSource) return
    drawingWork.current = (async () => {
      if (previewFile.current?.source !== source) {
        const { renderDrawingPreview } = await import('./DrawingCanvas')
        const canvas = await renderDrawingPreview(current.drawing!)
        const encoded = canvas.toDataURL('image/png').split(',')[1]!
        const file = new File([Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))], 'drawing.png', { type: 'image/png' })
        previewFile.current = { source, file }
      }
      const id = await upload(previewFile.current.file, 'drawing', false)
      if (!id) throw new Error('The drawing could not be uploaded. Its strokes are preserved on this device. Try again before closing.')
      if (drawingSource(latestValues.current.drawing) !== source) return
      setAttachmentIds((ids) => [...ids.filter((value) => value !== current.drawing?.previewAttachmentId), id])
      setDrawing((value) => value ? { ...value, previewAttachmentId: id } : value)
      setDrawingPreviewSource(source)
      setDrawingUploadFailed(false)
      setDirty(true)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })()
    try { await drawingWork.current } finally { drawingWork.current = null }
  }
  useEffect(() => {
    if (!drawingDirty || recovered?.recoveryOperation) return
    const timer = setTimeout(() => { void flushDrawing().catch((cause) => setError(cause instanceof Error ? cause.message : 'The drawing could not be uploaded.')) }, 600)
    return () => clearTimeout(timer)
  }, [drawingDirty, drawing, recovered])

  const imageStarted = useRef(false)
  useEffect(() => {
    if (!initialImage || imageStarted.current) return
    imageStarted.current = true
    void upload(initialImage)
  }, [initialImage])

  function toggleMode() {
    if (!editor) return
    setError('')
    if (!sourceMode) {
      try {
        setSourceDraft(contentToMarkdown({ version: 1, document: editor.getJSON() as ContentDocument['document'] }))
        setSourceMode(true)
        setDirty(true)
      } catch (cause) { setError(cause instanceof Error ? cause.message : 'This content cannot be represented in the supported Markdown subset. The rich draft is preserved.') }
      return
    }
    try {
      const document = markdownToContent(sourceDraft)
      editor.commands.setContent(document.document)
      setRichDocument(document)
      setDirty(true)
      setSourceMode(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The Markdown source is invalid.')
    }
  }

  function updateItem(id: string, changes: Partial<ChecklistItem>) {
    setItems((current) => changeChecklistItem(current, id, changes, checklistMoveChecked))
    setDirty(true)
  }

  function addItem() {
    const item: ChecklistItem = { id: crypto.randomUUID(), text: '', checked: false, parentId: null }
    setItems((current) => {
      if (checklistNewItem === 'top') return [item, ...current]
      if (checklistNewItem === 'after-current' && activeItem) {
        const index = current.findIndex((candidate) => candidate.id === activeItem)
        if (index >= 0) {
          item.parentId = current[index]!.parentId
          const end = subtreeEnd(current, index)
          return [...current.slice(0, end), item, ...current.slice(end)]
        }
      }
      return [...current, item]
    })
    setDirty(true)
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLTextAreaElement>(`[data-item-id="${CSS.escape(item.id)}"] textarea`)?.focus())
  }

  return (
    <div className={capture ? "capture-inline" : "modal-backdrop"} onMouseDown={(event) => {
      if (!capture && event.target === event.currentTarget) void requestClose()
    }}>
      <section ref={dialog} tabIndex={-1} className={`note-editor${capture ? ' capture-editor' : ''}${dropActive ? ' drop-active' : ''}`} role={capture ? "region" : "dialog"} aria-modal={capture ? undefined : true} aria-label={capture ? "New note" : undefined} aria-labelledby={capture ? undefined : "editor-title"}
        onKeyDown={(event) => { if (capture && event.key === 'Escape') { event.preventDefault(); void requestClose() } }}
        onPaste={(event) => {
          const files = event.clipboardData?.files
          if (files?.length && handleImageTransfer(files)) event.preventDefault()
        }}
        onDragOver={(event) => {
          if (!note.trashed && event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            setDropActive(true)
          }
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false)
        }}
        onDrop={(event) => {
          setDropActive(false)
          if (event.dataTransfer.files?.length && handleImageTransfer(event.dataTransfer.files)) event.preventDefault()
        }}
        style={noteStyle(color, background, activeTheme)}
        data-background={background ?? 'none'}>
        <div className="editor-header">
          <h2 id={capture ? undefined : "editor-title"} className={capture || canSetChecklist ? "sr-only" : undefined}>{note.trashed ? 'Trashed note' : note.type === 'text' ? 'Edit note' : 'Edit checklist'}</h2>
          {canSetChecklist && <details className="popover editor-section checklist-options">
            <summary aria-label="Checklist settings" title="Checklist settings">
              <IconSettings aria-hidden="true" /><span>Checklist settings</span><IconChevronDown aria-hidden="true" />
            </summary>
            <div className="popover-panel">
              <h3>Settings for all checklists</h3>
              <ChecklistSettings controls={checklistSettings} />
            </div>
          </details>}
          {!capture && !note.trashed && !exceptionalRecovery && dirty && <span className="editor-save-indicator" role="status">{automatic.working ? 'Saving…' : automatic.error ? 'Save issue' : automatic.durable ? 'Saved on device' : 'Unsaved'}</span>}
          <button type="button" onClick={() => void requestClose()} className="icon-button" aria-label={capture ? "Close capture" : "Close editor"} disabled={busy}><IconX aria-hidden="true" /></button>
        </div>
        <input className="note-title" aria-label={capture ? "New note title" : "Note title"} value={title} autoFocus readOnly={note.trashed || busy}
          aria-invalid={titleTooLong || undefined} aria-describedby={titleTooLong ? titleHintId : undefined}
          onChange={(event) => { setTitle(event.target.value); setDirty(true) }} placeholder="Title" />
        {titleTooLong && <p className="field-hint" role="status" id={titleHintId}>{titleHint}</p>}

        <fieldset className="editor-fields" disabled={note.trashed || busy}>
        {note.type === 'text' || rawConversionSource ? (
          <>
            {!rawConversionSource && <div className="toolbar" role="toolbar" aria-label="Formatting" onMouseDown={event => { if ((event.target as HTMLElement).closest('button')) event.preventDefault() }}>
              <div className="format-group" role="group" aria-label="Text style">
                {([1, 2, 3] as const).map(level => <button key={level} type="button" disabled={sourceMode || headingBlocked} aria-label={`H${level}, Heading ${level}`} title={headingBlocked ? 'Headings are not supported inside tables' : `Heading ${level}`} aria-pressed={textStyle === level} onClick={() => setTextStyle(level)}>H{level}</button>)}
                <button type="button" disabled={sourceMode} aria-label="Regular text" title="Use regular text" onClick={() => setTextStyle(0)}>Aa</button>
              </div>
              <div className="format-group" role="group" aria-label="Text formatting">
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleBold().run()} aria-label="Bold" aria-pressed={editor?.isActive('bold') ?? false} title="Bold"><IconBold aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleItalic().run()} aria-label="Italic" aria-pressed={editor?.isActive('italic') ?? false} title="Italic"><IconItalic aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleUnderline().run()} aria-label="Underline" aria-pressed={editor?.isActive('underline') ?? false} title="Underline"><IconUnderline aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleStrike().run()} aria-label="Strikethrough" aria-pressed={editor?.isActive('strike') ?? false} title="Strikethrough"><IconStrikethrough aria-hidden="true" /></button>
              </div>
              <div className="format-group" role="group" aria-label="Lists and blocks">
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleBulletList().run()} aria-label="Bullet list" aria-pressed={editor?.isActive('bulletList') ?? false} title="Bullet list"><IconList aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleOrderedList().run()} aria-label="Numbered list" aria-pressed={editor?.isActive('orderedList') ?? false} title="Numbered list"><IconListNumbers aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleBlockquote().run()} aria-label="Quote" aria-pressed={editor?.isActive('blockquote') ?? false} title="Quote"><IconBlockquote aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode} onClick={() => editor?.chain().focus().toggleCodeBlock().run()} aria-label="Code block" aria-pressed={editor?.isActive('codeBlock') ?? false} title="Code block"><IconCodeDots aria-hidden="true" /></button>
              </div>
              <div className="format-group" role="group" aria-label="Editor actions">
              <button type="button" disabled={sourceMode || !editor?.can().undo()} onClick={() => editor?.commands.undo()} aria-label="Undo" title="Undo"><IconArrowBackUp aria-hidden="true" /></button>
              <button type="button" disabled={sourceMode || !editor?.can().redo()} onClick={() => editor?.commands.redo()} aria-label="Redo" title="Redo"><IconArrowForwardUp aria-hidden="true" /></button>
              <button type="button" onClick={toggleMode} aria-label={sourceMode ? 'Rich text' : 'Markdown source'} title={sourceMode ? 'Rich text' : 'Markdown source'}><IconCode aria-hidden="true" /></button>
              </div>
            </div>}
            {sourceMode ? (
              <textarea className="source-editor" aria-label={capture ? "New note text" : "Markdown source editor"} value={sourceDraft}
                onChange={(event) => { setSourceDraft(event.target.value); setError(''); setDirty(true) }} spellCheck={false} readOnly={note.trashed} />
            ) : (
              <div
                ref={editorWrapRef}
                className="rich-editor-wrap"
                onClick={(event) => {
                  const anchor = (event.target as HTMLElement).closest('.ProseMirror a[href]') as HTMLAnchorElement | null
                  if (!anchor) return
                  if (event.ctrlKey || event.metaKey) {
                    const href = safeLinkHref(anchor.getAttribute('href'))
                    if (href) {
                      event.preventDefault()
                      event.stopPropagation()
                      window.open(href, '_blank', 'noopener,noreferrer')
                    }
                  }
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  const anchor = (event.target as HTMLElement).closest('.ProseMirror a[href]') as HTMLAnchorElement | null
                  const href = anchor ? safeLinkHref(anchor.getAttribute('href')) : null
                  if (href) {
                    event.preventDefault()
                    event.stopPropagation()
                    window.open(href, '_blank', 'noopener,noreferrer')
                  }
                }}
                onMouseOver={(event) => {
                  const target = event.target as HTMLElement
                  if (target.closest('.editor-link-pill')) {
                    clearLinkHideTimer()
                    hoveringLink.current = true
                    return
                  }
                  const anchor = target.closest('.ProseMirror a[href]') as HTMLAnchorElement | null
                  if (anchor) {
                    clearLinkHideTimer()
                    hoveringLink.current = true
                    const measured = measureLink(anchor, 'hover')
                    if (measured) setActiveLink(measured)
                  } else if (hoveringLink.current) {
                    hoveringLink.current = false
                    scheduleHideHoverLink()
                  }
                }}
                onMouseLeave={() => {
                  hoveringLink.current = false
                  scheduleHideHoverLink()
                }}
              >
                <EditorContent editor={editor} className="rich-editor" aria-label="Rich text editor" />
                {activeLink && (
                  <a
                    className="editor-link-pill"
                    href={activeLink.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ top: activeLink.top, left: activeLink.left }}
                    title={`Open ${activeLink.href} (or Ctrl+click)`}
                    onMouseDown={(event) => event.stopPropagation()}
                    onMouseEnter={() => { clearLinkHideTimer(); hoveringLink.current = true }}
                    onMouseLeave={() => { hoveringLink.current = false; scheduleHideHoverLink() }}
                  >
                    <IconExternalLink aria-hidden="true" />
                    <span>Open link</span>
                  </a>
                )}
              </div>
            )}
          </>
        ) : (
          <ChecklistEditor groupCompleted={checklistMoveChecked} items={items} disabled={note.trashed || busy} onChange={(next) => { setItems(next); setDirty(true) }}
            onCheck={updateItem} onActive={setActiveItem} onAdd={addItem} />
        )}


        <div className="editor-attachments">{attachmentIds.filter((id) => id !== audioAttachmentId).map((id) => <img key={id} src={accountResourceUrl(`/api/v1/attachments/${id}/thumbnail`)} alt="Note attachment" />)}</div>
        {pendingSelection && uploadFile && !uploadBusy && !busy && <div className="pending-image" role="status"><p>{uploadFile.type.startsWith('audio/') ? 'The recording is still waiting to be added. Keep this window open to retry. Reloading requires recording it again.' : 'The selected image is still waiting to be added. Keep this window open to retry. Reloading requires choosing the image again.'}</p><button type="button" onClick={() => void retrySelectedFile()}>{uploadFile.type.startsWith('audio/') ? 'Retry selected audio' : 'Retry selected image'}</button><button type="button" onClick={() => void discardSelectedImage()}>{uploadFile.type.startsWith('audio/') ? 'Discard selected audio' : 'Discard selected image'}</button></div>}
        {exceptionalRecovery && <p role="status">Preserved edit from revision {note.revision}.{currentNote.revision !== note.revision ? ' The server note has changed. Saving will check the original revision.' : ''}</p>}
        {recovered?.recoveryReason && <p role="status">{recovered.recoveryReason}</p>}
        {rawConversionSource && <p>The copy keeps the source exactly as text, without applying Markdown formatting.</p>}
        {exceptionalRecovery && (draft.error ? <p role="alert">{draft.error}</p> : draft.status && <p role="status">{draft.status}</p>)}
        {automatic.error && <p className="error" role="alert">{automatic.error} {automatic.durable ? 'Your source is preserved on this device.' : 'Keep this window open or copy your text. These changes have not reached device storage.'} <button type="button" onClick={automatic.retry}>Retry saving</button></p>}
        {notice && <p className="editor-notice" role="status">{notice}</p>}
        {error && error !== automatic.error && <p className="error" role="alert">{error}</p>}
        {drawingUploadFailed && drawingDirty && !exceptionalRecovery && (
          <button type="button" disabled={busy} onClick={() => void closeWithLocalDrawing()}>Close and keep drawing on this device</button>
        )}
        </fieldset>
        {labelIds.length > 0 && <div className="editor-labels" aria-label="Note labels">{labelIds.map(id => <span className="editor-label" key={id}><span>{labels.find(label => label.id === id)?.name ?? 'Label'}</span><button type="button" className="icon-button" aria-label={`Remove label ${labels.find(label => label.id === id)?.name ?? 'Label'}`} disabled={note.trashed || busy} onClick={() => { setLabelIds(current => current.filter(value => value !== id)); setDirty(true) }}><IconX aria-hidden="true" /></button></span>)}</div>}
        <div className="editor-actions">
        <fieldset className="editor-tools" disabled={note.trashed || busy}>
        <details className="editor-section popover"><summary className="icon-button" aria-label="Color and background" title="Color and background"><IconPalette aria-hidden="true" /></summary>
        <div className="appearance-controls popover-panel">
          <fieldset>
            <legend>Note color</legend>
            <div className="color-swatches">
              {noteColors.map((option) => (
                <button key={option.id} type="button" className="color-swatch" aria-label={`Color ${option.name}`}
                  aria-pressed={color === option.id} title={option.name}
                  style={{ background: option[activeTheme] }}
                  onClick={() => { setColor(option.id); setDirty(true) }}>
                  {color === option.id && <IconCheck aria-hidden="true" />}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Background</legend>
            <div className="background-options">
              {backgrounds.map((option) => (
                <button key={option.id ?? 'none'} type="button" className="background-swatch" data-background={option.id ?? 'none'}
                  aria-label={option.name} title={option.name} aria-pressed={background === option.id}
                  style={noteStyle(color, option.id, activeTheme)}
                  onClick={() => { setBackground(option.id); setDirty(true) }}>
                  {background === option.id ? <IconCheck aria-hidden="true" /> : option.id === null ? <IconX aria-hidden="true" className="background-none-icon" /> : null}
                </button>
              ))}
            </div>
          </fieldset>
        </div>

        </details>
        <details className="editor-section popover"><summary className="icon-button" aria-label="Edit note labels" title="Labels"><IconTag aria-hidden="true" /></summary><div className="popover-panel"><LabelPicker labels={labels} selectedIds={labelIds} disabled={note.trashed} onBusyChange={setBusy} onCreate={onCreateLabel} onToggle={(id, checked) => { setLabelIds(current => checked ? [...new Set([...current, id])] : current.filter(value => value !== id)); setDirty(true) }} /></div></details>
        <details className="editor-section popover" onToggle={(event) => { if (event.currentTarget.open) setMediaPopoverOpen(true) }}><summary className="icon-button" aria-label="Images, drawing and audio" title="Images, drawing and audio"><IconPhoto aria-hidden="true" /></summary>
        <div className="media-editor popover-panel">
          <label className="upload-button">Add image<input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy || uploadBusy || pendingSelection}
            onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void upload(file)
              event.target.value = ''
            }} /></label>
          {uploadProgress > 0 && <progress max={100} value={uploadProgress} aria-label="Image upload progress" />}
          {uploadFile && error && uploadFile !== previewFile.current?.file && <button type="button" onClick={() => void retrySelectedFile()} disabled={busy || uploadBusy}>{uploadFile.type.startsWith('audio/') ? 'Retry audio upload' : 'Retry image upload'}</button>}
          <button type="button" disabled={pendingSelection} onClick={() => setDrawingOpen(true)}>{drawing ? 'Edit drawing' : 'Add drawing'}</button>
          {drawingOpen && <button type="button" onClick={() => setDrawingOpen(false)}>Close drawing</button>}
          {drawing && <button type="button" disabled={busy || pendingSelection} onClick={() => {
            setAttachmentIds((current) => current.filter((item) => item !== drawing.previewAttachmentId))
            setDrawing(null)
            setDrawingPreviewSource('')
            setDrawingOpen(false)
            setDrawingUploadFailed(false)
            setDirty(true)
          }}>Remove drawing</button>}
          {drawingOpen && <Suspense fallback={<p role="status">Loading drawing canvas…</p>}><DrawingCanvas value={drawing ?? emptyDrawing()} disabled={busy || note.trashed} canvasRef={drawingCanvas} onChange={(value) => {
            setDrawing(value)
            setDirty(true)
          }} /></Suspense>}
          {drawingOpen && attachmentIds.length > 0 && <label>Annotation background<select value={drawing?.backgroundAttachmentId ?? ''} onChange={(event) => {
            setDrawing({ ...(drawing ?? emptyDrawing()), backgroundAttachmentId: event.target.value || null })
            setDirty(true)
          }}>
            <option value="">None</option>
            {attachmentIds.filter((id) => attachmentKinds[id] === 'image' || id === drawing?.backgroundAttachmentId).map((id, index) => <option key={id} value={id}>{attachmentNames[id] || `Image ${index + 1}`}</option>)}
          </select></label>}
          <button type="button" disabled={pendingSelection} onClick={() => setAudioOpen(true)}>{audioAttachmentId ? 'Record another audio' : 'Record audio'}</button>
          {audioOpen && <Suspense fallback={<p role="status">Loading audio recorder…</p>}><AudioRecorder onActivity={setAudioActive} onFile={async (file) => {
            const id = await upload(file, 'audio')
            if (id) {
              setAudioAttachmentId(id)
              setDirty(true)
            }
          }} onCancel={() => setAudioOpen(false)} /></Suspense>}
          {audioAttachmentId && <>
            <audio controls src={accountResourceUrl(`/api/v1/attachments/${audioAttachmentId}`)} aria-label="Recorded audio" />
            <button type="button" onClick={() => {
              setAttachmentIds((current) => current.filter((id) => id !== audioAttachmentId))
              setAudioAttachmentId(null)
              setDirty(true)
            }}>Remove audio</button>
          </>}
          {mediaPopoverOpen && <ProcessingControls attachmentIds={attachmentIds} audioAttachmentId={audioAttachmentId} />}
          {attachmentIds.filter((id) => id !== audioAttachmentId).map((id) => <div className="media-edit-row" key={id}>
            <img src={accountResourceUrl(`/api/v1/attachments/${id}/thumbnail`)} alt="Note attachment" loading="lazy" />
            <a href={accountResourceUrl(`/api/v1/attachments/${id}`)}>Download</a>
            <button type="button" onClick={() => {
              setAttachmentIds((current) => current.filter((item) => item !== id))
              if (drawing?.backgroundAttachmentId === id) setDrawing({ ...drawing, backgroundAttachmentId: null })
              if (drawing?.previewAttachmentId === id) {
                setDrawing(null)
                setDrawingPreviewSource('')
                setDrawingOpen(false)
                setDrawingUploadFailed(false)
              }
              setDirty(true)
            }}>Remove image</button>
          </div>)}
        </div>
        </details>
        <details className="editor-section popover" onToggle={(event) => { if (event.currentTarget.open) setHistoryPopoverOpen(true) }}><summary className="icon-button" aria-label="History and reminders" title="History and reminders"><IconBell aria-hidden="true" /></summary><div className="popover-panel">
        {historyPopoverOpen && (!capture || automatic.base) && <><HistoryControls key={`history:${resourceId}`} noteId={resourceId} currentRevision={automatic.base?.revision ?? note.revision} disabled={!serverReady || (exceptionalRecovery ? dirty : !automatic.durable || Boolean(automatic.error)) || pendingSelection || busy} onRestoring={setBusy} beforeRestore={async () => (await actionBase(true)).revision} onRestored={closeAfterIntent} />
        <ReminderControls key={`reminders:${resourceId}`} noteId={resourceId} ready={serverReady} /></>}
        </div></details>
        </fieldset>

          {exceptionalRecovery && <button type="button" disabled={busy} onClick={() => void save({}, true)}>{rawConversionSource ? 'Save raw source as a text note' : 'Save recovery as a copy'}</button>}
          {note.trashed ? <>
            <button className="primary" type="button" disabled={busy} onClick={() => void runLifecycleAction(async () => { await onRestore(await actionBase(), crypto.randomUUID()) }, 'Could not restore the note.')}>Restore note</button>
            <button type="button" disabled={busy} onClick={() => {
              if (window.confirm('Permanently purge this note? This cannot be undone.')) void runLifecycleAction(async () => { await onPurge(await actionBase(), crypto.randomUUID()) }, 'Could not purge the note.')
            }}>Purge forever</button>
          </> : <>
            <details className="popover editor-more"><summary className="icon-button" aria-label="More note actions" title="More note actions"><IconDots aria-hidden="true" /></summary><div className="popover-panel">
            <button type="button" onClick={() => { if (exceptionalRecovery) void save({ archived: !archived }); else { setArchived(!archived); setDirty(true) } }} disabled={busy || pendingSelection || (capture && !automatic.base) || (rawConversionSource && note.type === 'checklist')}>
              {archived ? 'Unarchive' : 'Archive'}
            </button>
            <button type="button" disabled={busy || uploadBusy || pendingSelection || (capture && !automatic.base)} onClick={() => {
              if (pendingSelection) { setError('Retry or discard the selected file before moving this note to trash.'); return }
              if (window.confirm('Move this note to trash on this device and sync the deletion?')) {
                void runLifecycleAction(async () => { await onTrash(await actionBase(), crypto.randomUUID()) }, 'Could not delete the note.')
              }
            }}>Move to trash</button>
            {note.type === 'text' && <button type="button" onClick={() => void convert()} disabled={busy || pendingSelection}>Convert to checklist</button>}
            {note.type === 'checklist' && !rawConversionSource && <>
              {onConvertToText && (!capture || automatic.base) && <>
                <button type="button" onClick={() => void convertToText()} disabled={busy || pendingSelection || exceptionalRecovery}>Convert to text</button>
                {exceptionalRecovery && <p>Save a copy to convert the recovered checklist to text.</p>}
              </>}
              <button type="button" disabled={busy || !items.some((item) => item.checked)} onClick={() => {
                setItems((current) => current.map((item) => item.checked ? { ...item, checked: false } : item))
                setDirty(true)
              }}>Uncheck all items</button>
              <button type="button" disabled={busy || !items.some((item) => item.checked)} onClick={() => {
                setItems((current) => {
                  let next = current
                  for (const item of current) {
                    if (item.checked) next = removeChecklistItem(next, item.id)
                  }
                  return next.length ? next : [{ id: crypto.randomUUID(), text: '', checked: false, parentId: null }]
                })
                setDirty(true)
              }}>Delete checked items</button>
            </>}
            {!capture && <button type="button" onClick={() => void duplicateNote()} disabled={busy || pendingSelection}>Make a copy</button>}
            <button type="button" onClick={() => void copyContent(true)} disabled={busy}>Copy as Markdown</button>
            <button type="button" onClick={() => void copyContent(false)} disabled={busy}>Copy plain text</button>
            </div></details>

            <button type="button" className="icon-button editor-pin" aria-label={pinned ? 'Unpin' : 'Pin'} title={pinned ? 'Unpin' : 'Pin'} aria-pressed={pinned}
              onClick={() => { if (exceptionalRecovery) void save({ pinned: !pinned }); else { setPinned(!pinned); setDirty(true) } }}
              disabled={busy || pendingSelection || (rawConversionSource && note.type === 'checklist')}>
              {pinned ? <IconPinFilled aria-hidden="true" /> : <IconPin aria-hidden="true" />}
            </button>
            {exceptionalRecovery && dirty && <button type="button" disabled={busy || uploadBusy || pendingSelection} onClick={() => { void draft.discard().then(closeAfterIntent).catch(() => {}) }}>Discard preserved edit</button>}
          </>}
        </div>
        {showEditorLinkPreview && syncedPreviewUrl && remoteNote && (
          <div className="editor-link-preview">
            <LinkPreviewCard key={`${resourceId}:${syncedPreviewUrl}`} noteId={resourceId} url={syncedPreviewUrl} revision={remoteNote.revision} />
          </div>
        )}
      </section>
    </div>
  )
}
