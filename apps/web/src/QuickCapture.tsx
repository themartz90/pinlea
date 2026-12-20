import { useEffect, useRef, useState } from 'react'
import { liveQuery } from 'dexie'
import { emptyDocument } from '@openkeep/content'
import type { Note } from '@openkeep/contracts'
import type { AccountDatabase, LocalDraft } from './local'
import type { AutomaticPersistence } from './automaticSave'
import { NoteEditor, type NoteEditorProps } from './NoteEditor'
import { registerUpdateGuard } from './updateSafety'
import { IconChecklist, IconX, IconPhoto } from './icons'
type CaptureProps = {
  db: AccountDatabase; timestamp: () => string; persistence: AutomaticPersistence
  editorProps: Pick<NoteEditorProps, 'theme' | 'labels' | 'onCreateLabel' | 'checklistSettings' | 'onSave' | 'onSaveCopy' | 'onConvert' | 'onConvertToText' | 'onTrash' | 'onRestore' | 'onPurge'>
  onCreated: (note: Note) => void; initialTitle?: string; initialText?: string; defaultLabelId?: string
  onOpen?: (id: string) => void; onImage?: (file: File, operationId: string) => Promise<void>
  onInitialConsumed?: () => void
}
export function QuickCapture(props: CaptureProps) {
  const [draft, setDraft] = useState<LocalDraft | null>()
  const [generation, setGeneration] = useState(0)
  const [shareConsumed, setShareConsumed] = useState(false)
  const [recent, setRecent] = useState<Note | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const subscription = liveQuery(() => props.db.drafts.toArray()).subscribe({ next: (rows) => {
      setDraft((current) => current === undefined ? rows.filter((row) => !row.baseNote).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] ?? null : current)
    }, error: () => setError('The saved capture could not be read. Reload before starting another note.') })
    return () => subscription.unsubscribe()
  }, [props.db])
  if (error) return <p role="alert">{error}</p>
  if (draft === undefined) return null
  return <>
    <CaptureForm key={draft?.key ?? generation} {...props} initialTitle={draft || shareConsumed ? '' : props.initialTitle ?? ''} initialText={draft || shareConsumed ? '' : props.initialText ?? ''} recovered={draft} onCreated={(note) => { setRecent(note); props.onCreated(note) }} onFinished={() => { if (!draft) { setShareConsumed(true); props.onInitialConsumed?.() } setDraft(null); setGeneration((value) => value + 1) }} />
    {recent && props.onOpen && <div className="capture-receipt"><button type="button" onClick={() => props.onOpen!(recent.id)}>Open latest note</button><button type="button" className="icon-button" aria-label="Dismiss latest note" onClick={() => setRecent(null)}><IconX aria-hidden="true" /></button></div>}
  </>
}
function CaptureForm({ db, timestamp, persistence, editorProps, onCreated, onImage, initialTitle = '', initialText = '', defaultLabelId = '', recovered, onFinished }: CaptureProps & { recovered: LocalDraft | null; onFinished: () => void }) {
  const [type, setType] = useState<'text' | 'checklist'>(recovered?.values.type === 'checklist' ? 'checklist' : 'text')
  const [expanded, setExpanded] = useState(Boolean(recovered || initialTitle || initialText))
  const [id] = useState(() => recovered?.noteId ?? crypto.randomUUID())
  const [createdAt] = useState(timestamp)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [image, setImage] = useState<{ file: File; key: string } | null>(null)
  const imageActivity = useRef(false); imageActivity.current = busy || Boolean(image)
  useEffect(() => registerUpdateGuard({ blocked: () => imageActivity.current }), [])
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => { if (imageActivity.current) event.preventDefault() }
    window.addEventListener('beforeunload', unload)
    return () => window.removeEventListener('beforeunload', unload)
  }, [])
  const captureDraft = recovered && { ...recovered, values: { ...recovered.values,
    sourceMode: recovered.values.sourceMode ?? true,
    sourceDraft: recovered.values.sourceDraft ?? recovered.values.body ?? '',
    richDocument: recovered.values.richDocument ?? emptyDocument(),
    items: recovered.values.items ?? String(recovered.values.body ?? '').split('\n').filter(Boolean).map((text, index) => ({ id: `capture-${index}`, text, checked: false, parentId: null }))
  } }
  const content = emptyDocument()
  if (initialText) content.document.content = [{ type: 'paragraph', content: [{ type: 'text', text: initialText }] }]
  const note: Note = { id, type, title: initialTitle, plainText: initialText, document: content,
    checklist: type === 'checklist' ? [{ id: `${id}-first`, text: '', checked: false, parentId: null }] : null,
    color: 'neutral', background: null, labelIds: defaultLabelId ? [defaultLabelId] : [], attachmentIds: [], drawing: null, audioAttachmentId: null,
    extractedText: '', revision: 0, rank: 0, pinned: false, archived: false, trashed: false, createdAt, updatedAt: createdAt }
  async function createImage(value: { file: File; key: string }) {
    if (!onImage) return
    setImage(value); setBusy(true); setError('')
    try { await onImage(value.file, value.key); setImage(null) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'The image note could not be started. Try again.') }
    finally { setBusy(false) }
  }
  return <div className={`quick-capture ${expanded ? 'expanded' : 'collapsed'}`}>
    {expanded ? <NoteEditor {...editorProps} note={note} db={db} persistence={persistence} timestamp={timestamp}
      recovered={captureDraft} baseEpoch={recovered?.epoch} capture={{ onCreated }} onClose={onFinished}
      /> : <div className="capture-entry">
      <button type="button" className="capture-prompt" disabled={busy} onClick={() => setExpanded(true)}>Take a note…</button>
      <button type="button" className="icon-button" disabled={busy} aria-label="New checklist" title="New checklist" onClick={() => { setType('checklist'); setExpanded(true) }}><IconChecklist aria-hidden="true" /></button>
      {onImage && <label className="icon-button capture-image" title="New image note"><IconPhoto aria-hidden="true" /><input type="file" aria-label="New image note" accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={(event) => { const file = event.target.files?.[0]; if (file) void createImage({ file, key: crypto.randomUUID() }); event.target.value = '' }} /></label>}
    </div>}
    {error && <div className="error" role="alert">{error}</div>}
    {image && error && <div className="capture-image-error"><button type="button" disabled={busy} onClick={() => void createImage(image)}>Retry image note</button><button type="button" disabled={busy} onClick={() => { setImage(null); setError('') }}>Cancel image</button></div>}
  </div>
}
