import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { NotePreviewText } from './NotePreviewText'
import { singlePreviewUrl } from '@openkeep/contracts'
import { LinkPreviewCard } from './LinkPreviewCard'
import type { Label } from '@openkeep/contracts'
import { LabelPicker } from './LabelPicker'
import type { ChecklistItem } from '@openkeep/content'
import { backgrounds, noteColors, colorById, noteStyle, type ThemeName } from './appearance'
import { accountResourceUrl } from './identity'
import type { LocalSummary } from './summaries'
import { IconArchive, IconTag, IconPin, IconPinFilled, IconTrash, IconPalette, IconBell, IconPhoto, IconCheck, IconX } from './icons'

import { NotePopover } from './NotePopover'
import { ReminderControls } from './ReminderControls'
import { useNoteDrag } from './useNoteDrag'
type Props = {
  selectionMode: boolean; notes: LocalSummary[]; layout: 'masonry' | 'grid' | 'list'; density: 'comfortable' | 'compact'; theme: ThemeName
  selectedIds: Set<string>; checklists: Record<string, ChecklistItem[]>; labels: { id: string; name: string }[]
  onCreateAndApplyLabel: (note: LocalSummary, name: string) => Promise<boolean>;
  onCreateLabel: (name: string) => Promise<Label>; onLabel: (note: LocalSummary, id: string, checked: boolean) => Promise<boolean>;
  activeCard: string | null; onActivate: (id: string | null) => void;
  linkPreviews: boolean; manual: boolean; moveChecked: boolean; busyIds: Set<string>
  onOpen: (id: string) => void; onImage: (id: string, image: File) => void; onSelect: (id: string, selected: boolean) => void
  onCheck: (note: LocalSummary, item: ChecklistItem) => void
  onChange: (note: LocalSummary, changes: Record<string, unknown>) => void
  onTrash: (note: LocalSummary) => void
  onMove: (note: LocalSummary, target: LocalSummary, direction: 'before' | 'after') => unknown
}

function ChecklistPreview({ items, aligned, grouped, disabled, onCheck, onOpen }: {
  items: ChecklistItem[]; aligned: boolean; grouped: boolean; disabled: boolean
  onCheck: (item: ChecklistItem) => void; onOpen: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const [rows, setRows] = useState(10)
  useLayoutEffect(() => {
    if (!aligned) return
    const element = list.current!
    // Reserve a row for the remaining count. Clipped inputs must not be tab stops.
    const measure = () => {
      const height = parseFloat(getComputedStyle(element).gridAutoRows)
      setRows(Math.floor(element.clientHeight / height))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [aligned])
  const limit = aligned ? Math.max(0, Math.min(9, items.length > rows ? rows - 1 : rows)) : 9
  const remaining = items.length - limit
  return <div ref={list} className="card-checklist">
    {items.slice(0, limit).map((item, index) => <label key={item.id} className={`${item.checked ? 'checked' : ''} ${item.parentId ? 'nested' : ''} ${grouped && item.checked && !items[index - 1]?.checked ? 'completed-first' : ''}`}>
      <input type="checkbox" aria-label={`Check ${item.text || 'item'}`} checked={item.checked} disabled={disabled} onChange={() => onCheck(item)} /><span>{item.text || 'Empty item'}</span>
    </label>)}
    {remaining > 0 && <button type="button" className="checklist-more" onClick={onOpen}>
      {limit ? `+${remaining} more` : remaining} {remaining === 1 ? 'item' : 'items'}
    </button>}
  </div>
}

export function NoteCards(props: Props) {
  const selecting = props.selectionMode
  const imageInput = useRef<HTMLInputElement>(null)
  const imageTarget = useRef<string | null>(null)
  const grid = useRef<HTMLDivElement>(null)
  const activeCard = props.activeCard
  const setActiveCard = props.onActivate
  useEffect(() => {
    const dismiss = (event: PointerEvent) => { if (!(event.target as HTMLElement).closest('.note-card')) setActiveCard(null) }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])
  function openNote(id: string, clickCount: number) {
    if (selecting) { props.onSelect(id, !props.selectedIds.has(id)); return }
    if (clickCount > 0 && window.matchMedia('(hover: none)').matches && activeCard !== id) { setActiveCard(id); return }
    props.onOpen(id)
  }
  const { notes, dragId, start, suppressClick, announcement, setAnnouncement } = useNoteDrag({ ...props, manual: props.manual && !selecting, grid })
  useLayoutEffect(() => {
    const element = grid.current
    if (!element || props.layout !== 'masonry') return
    // Measure the whole batch before writing spans. One resized card can move
    // its neighbours into columns with slightly different widths.
    const measure = (rows: Iterable<Element>) => {
      const gap = Number.parseFloat(getComputedStyle(element).getPropertyValue('--note-gap')) || 16
      const sizes = Array.from(rows, card => ({
        wrapper: card.parentElement, span: String(Math.ceil(card.getBoundingClientRect().height + gap))
      }))
      for (const { wrapper, span } of sizes) {
        if (wrapper && wrapper.style.getPropertyValue('--masonry-span') !== span) wrapper.style.setProperty('--masonry-span', span)
      }
    }
    const cards = element.querySelectorAll('.note-card')
    const resized = new Set<Element>()
    let frame = 0
    const observer = new ResizeObserver(entries => {
      entries.forEach(entry => resized.add(entry.target))
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure(resized)
        resized.clear()
      })
    })
    measure(cards)
    cards.forEach(card => observer.observe(card))
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [props.layout, props.notes, props.density])

  function step(note: LocalSummary, direction: 'before' | 'after') {
    const index = props.notes.findIndex((item) => item.id === note.id)
    if (props.busyIds.has(note.id)) return
    const target = props.notes[index + (direction === 'before' ? -1 : 1)]
    if (target) {
      setAnnouncement(`Move requested: ${note.title || 'Untitled'} ${direction} ${target.title || 'Untitled'}.`)
      props.onMove(note, target, direction)
    }
  }
  return <div ref={grid} className={`notes-grid ${props.layout} ${props.density}${selecting ? ' selecting-notes' : ''}`}>
    <input ref={imageInput} type="file" className="sr-only" tabIndex={-1} aria-hidden="true" accept="image/png,image/jpeg,image/webp" onChange={event => { const file = event.target.files?.[0]; if (file && imageTarget.current) props.onImage(imageTarget.current, file); event.target.value = '' }} />
    <span className="sr-only" role="status">{announcement}</span>
    {notes.map((note) => {
      const items = props.checklists[note.id] ?? []
      const orderedItems = props.moveChecked ? [...items.filter(item => !item.checked), ...items.filter(item => item.checked)] : items
      const linkUrl = note.previewUrl ?? singlePreviewUrl(note.plainText, true)
      const busy = props.busyIds.has(note.id)
      const images = note.attachmentIds.filter((id) => id !== note.audioAttachmentId)
      const previewId = note.drawingPreviewId && images.includes(note.drawingPreviewId) ? note.drawingPreviewId : images[0]
      return <div key={note.id} className={`note-card-wrap ${props.selectedIds.has(note.id) ? 'selected' : ''} ${dragId === note.id ? 'dragging' : ''}`} data-card-id={note.id}>
        <article className={`note-card${activeCard === note.id ? ' touch-actions-open' : ''}`} onPointerDown={(event) => start(event, note)}
          onKeyDownCapture={() => { if (!dragId) suppressClick.current = false }}
          onClickCapture={(event) => { if (selecting && !(event.target as HTMLElement).closest('.card-selector')) { event.preventDefault(); event.stopPropagation(); props.onSelect(note.id, !props.selectedIds.has(note.id)); return } if (suppressClick.current) { event.preventDefault(); event.stopPropagation(); suppressClick.current = false } }} data-note-id={note.id} data-color={note.color} data-background={note.background ?? 'none'}
          style={noteStyle(note.color, note.background, props.theme)} onDragStart={(event) => event.preventDefault()} onClick={(event) => { if (!(event.target as HTMLElement).closest('button,input,label,summary,a,.card-actions,.card-popover')) openNote(note.id, event.detail) }}>

          <button type="button" className="card-selector" role="checkbox" aria-label={`Select ${note.title || 'Untitled'}`} aria-checked={props.selectedIds.has(note.id)} onClick={() => props.onSelect(note.id, !props.selectedIds.has(note.id))}><IconCheck aria-hidden="true" /></button>
          <div className="note-card-content" inert={selecting} aria-hidden={selecting ? true : undefined}>
          {Boolean(previewId) && <button type="button" className="note-image-open" aria-label={`Open ${note.title || 'Untitled'} image`} onClick={event => openNote(note.id, event.detail)}><div className="note-media">
            {[previewId!].map((id) => <img key={id} src={accountResourceUrl(`/api/v1/attachments/${id}/thumbnail`)} alt="Note attachment" loading="lazy" />)}
          </div></button>}
          <button type="button" className="note-open" aria-describedby={props.manual && !selecting ? 'reorder-help' : undefined} onKeyDown={event => { if (props.manual && !selecting && event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); step(note, event.key === 'ArrowUp' ? 'before' : 'after') } }} onClick={event => openNote(note.id, event.detail)}>
            <span className="sr-only">Open </span>
            {note.title && <span className="card-title">{note.title}</span>}
            {!note.title && note.type === 'checklist' && items.length > 0 && <span className="card-caption">{note.checklistTotal} {note.checklistTotal === 1 ? 'item' : 'items'}</span>}
            {note.type === 'text' && <NotePreviewText aligned={props.layout === 'grid'} text={note.plainText || (note.attachmentIds.length ? '' : 'Empty note')} truncated={note.previewTruncated ?? note.plainText.length >= 360} />}
            {note.type === 'checklist' && !items.length && <span className="card-text">{note.checklistTotal ? note.plainText : 'Empty checklist'}</span>}
          </button>
          {note.type === 'checklist' && items.length > 0 && <ChecklistPreview items={orderedItems}
            aligned={props.layout === 'grid'} grouped={props.moveChecked} disabled={busy || note.trashed || selecting}
            onCheck={item => props.onCheck(note, item)} onOpen={() => props.onOpen(note.id)} />}
          {(note.labelIds.length > 0 || note.hasReminder || note.audioAttachmentId) && <div className="card-chips">
            {note.labelIds.map((id) => <span key={id}>{props.labels.find((label) => label.id === id)?.name ?? 'Label'}</span>)}
            {note.hasReminder && <span>Reminder</span>}{note.audioAttachmentId && <span>Audio</span>}
          </div>}
          {!note.trashed && <button type="button" className={`icon-button card-pin${note.pinned ? ' is-pinned' : ''}`} aria-label={`${note.pinned ? 'Unpin' : 'Pin'} ${note.title || 'Untitled'}`} title={note.pinned ? 'Unpin' : 'Pin'} aria-pressed={note.pinned} disabled={busy || selecting} onClick={() => props.onChange(note, { pinned: !note.pinned })}>{note.pinned ? <IconPinFilled aria-hidden="true" /> : <IconPin aria-hidden="true" />}</button>}
          <div className="card-actions" inert={selecting}>
            {!note.trashed && <>
              <NotePopover label={`Color ${note.title || 'Untitled'}`} icon={<IconPalette aria-hidden="true" />} disabled={busy} className="card-color-menu">
                <div className="appearance-controls card-appearance-controls">
                  <div className="color-swatches" role="group" aria-label="Note color">{noteColors.map(color => <button type="button" className="color-swatch" key={color.id} aria-label={`Color ${color.name}`} title={color.name} aria-pressed={note.color === color.id} disabled={busy} style={{ backgroundColor: colorById(color.id)[props.theme] }} onClick={() => props.onChange(note, { color: color.id })}>{note.color === color.id && <IconCheck aria-hidden="true" />}</button>)}</div>
                  <div className="background-options" role="group" aria-label="Background">{backgrounds.map(option => <button type="button" className="background-swatch" key={option.id ?? 'none'} data-background={option.id ?? 'none'} aria-label={option.name} title={option.name} aria-pressed={note.background === option.id} disabled={busy} style={noteStyle(note.color, option.id, props.theme)} onClick={() => props.onChange(note, { background: option.id })}>{note.background === option.id ? <IconCheck aria-hidden="true" /> : option.id === null ? <IconX aria-hidden="true" className="background-none-icon" /> : null}</button>)}</div>
                </div>
              </NotePopover>
              <NotePopover label={`Reminder ${note.title || 'Untitled'}`} icon={<IconBell aria-hidden="true" />} className="card-reminder-menu"><ReminderControls noteId={note.id} ready={note.revision > 0 && !busy} /></NotePopover>
              <NotePopover label={`Labels for ${note.title || 'Untitled'}`} icon={<IconTag aria-hidden="true" />} disabled={busy} className="card-label-menu"><LabelPicker labels={props.labels} selectedIds={note.labelIds} disabled={busy} onCreateAndApply={async name => { if (!await props.onCreateAndApplyLabel(note, name)) throw new Error('The label could not be applied. Review the board message before retrying.') }} onToggle={async (id, checked) => { if (!await props.onLabel(note, id, checked)) throw new Error('The label could not be applied. Try again with the current note.') }} onCreate={props.onCreateLabel} /></NotePopover>
              <button type="button" className="icon-button card-image-action" aria-label={`Add image to ${note.title || 'Untitled'}`} title="Add image" disabled={busy} onClick={() => { imageTarget.current = note.id; imageInput.current?.click() }}><IconPhoto aria-hidden="true" /></button>
              <button type="button" className="icon-button" aria-label={`${note.archived ? 'Unarchive' : 'Archive'} ${note.title || 'Untitled'}`} title={note.archived ? 'Unarchive' : 'Archive'} disabled={busy} onClick={() => props.onChange(note, { archived: !note.archived })}><IconArchive aria-hidden="true" /></button>
              <button type="button" className="icon-button" aria-label={`Trash ${note.title || 'Untitled'}`} title="Move to trash" disabled={busy} onClick={() => props.onTrash(note)}><IconTrash aria-hidden="true" /></button>
            </>}

          </div>
          {props.linkPreviews && linkUrl && note.type === 'text' && !note.trashed && <LinkPreviewCard key={`${note.id}:${linkUrl}`} noteId={note.id} url={linkUrl} revision={note.revision} />}
          </div>
        </article>
      </div>
    })}
  </div>
}
