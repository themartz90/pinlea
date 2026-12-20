import { useEffect, useId, useRef, useState, type PointerEvent } from 'react'
import type { ChecklistItem } from '@openkeep/content'
import { IconGripVertical, IconPlus, IconX, IconChevronDown } from './icons'
import { indentChecklistItem, moveChecklistItem, placeChecklistItem, removeChecklistItem } from './checklist'

type Props = {
  items: ChecklistItem[]; groupCompleted: boolean; disabled: boolean; onChange: (items: ChecklistItem[]) => void
  onCheck: (id: string, changes: Partial<ChecklistItem>) => void
  onActive: (id: string) => void; onAdd: () => void
}

export function ChecklistEditor(props: Props) {
  const root = useRef<HTMLDivElement>(null)
  const current = useRef(props); current.current = props
  const [preview, setPreview] = useState<ChecklistItem[] | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [completedOpen, setCompletedOpen] = useState(true)
  const hint = useId()
  const gesture = useRef<{ id: string; pointer: number; x: number; y: number; offset: number; items: ChecklistItem[]; ghost: HTMLElement | null; active: boolean; frame: number; cleanup: () => void } | null>(null)
  function finish(commit: boolean) {
    const drag = gesture.current
    if (!drag) return
    gesture.current = null
    cancelAnimationFrame(drag.frame)
    drag.cleanup(); drag.ghost?.remove()
    if (root.current?.hasPointerCapture(drag.pointer)) root.current.releasePointerCapture(drag.pointer)
    setPreview(null); setDragId(null)
    const changed = drag.items.some((item, index) => item.id !== current.current.items[index]?.id || item.parentId !== current.current.items[index]?.parentId)
    if (commit && drag.active && changed) { current.current.onChange(drag.items); setAnnouncement('Item moved.') }
    else if (drag.active) setAnnouncement('Move cancelled.')
  }
  useEffect(() => {
    const cancel = () => finish(false)
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && gesture.current) { event.preventDefault(); event.stopPropagation(); finish(false) } }
    window.addEventListener('blur', cancel); window.addEventListener('resize', cancel)
    document.addEventListener('keydown', escape, true)
    return () => { window.removeEventListener('blur', cancel); window.removeEventListener('resize', cancel); document.removeEventListener('keydown', escape, true); finish(false) }
  }, [])
  useEffect(() => { finish(false) }, [props.items, props.disabled])

  function start(event: PointerEvent<HTMLButtonElement>, id: string) {
    if (props.disabled || event.button !== 0 || gesture.current) return
    event.preventDefault(); event.currentTarget.focus()
    const list = root.current!
    const row = event.currentTarget.closest<HTMLElement>('.checklist-edit-row')!
    const bounds = row.getBoundingClientRect()
    const drag = { id, pointer: event.pointerId, x: event.clientX, y: event.clientY, offset: event.clientY - bounds.top, items: props.items, ghost: null as HTMLElement | null, active: false, frame: 0, cleanup: () => {} }
    gesture.current = drag
    list.setPointerCapture(event.pointerId)
    function place() {
      const bounds = list.getBoundingClientRect()
      if (drag.x < bounds.left || drag.x > bounds.right || drag.y < bounds.top || drag.y > bounds.bottom) return
      const rows = [...list.querySelectorAll<HTMLElement>('[data-item-id]')]
      const target = rows.find((element) => { const rect = element.getBoundingClientRect(); return drag.y >= rect.top && drag.y <= rect.bottom })
      if (!target || target.dataset.itemId === id) return
      if (props.groupCompleted && drag.items.find(item => item.id === id)?.checked !== drag.items.find(item => item.id === target.dataset.itemId)?.checked) return
      const rect = target.getBoundingClientRect()
      const next = placeChecklistItem(drag.items, id, target.dataset.itemId!, drag.y > rect.top + rect.height / 2)
      if (next.map(item => `${item.id}:${item.parentId}`).join('|') !== drag.items.map(item => `${item.id}:${item.parentId}`).join('|')) {
        drag.items = next; setPreview(next)
      }
    }
    function move(e: globalThis.PointerEvent) {
      if (e.pointerId !== drag.pointer) return
      if (!drag.active && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return
      e.preventDefault()
      if (!drag.active) {
        drag.active = true; setDragId(id)
        const ghost = row.cloneNode(true) as HTMLElement
        ghost.classList.add('checklist-drag-preview'); ghost.inert = true; ghost.setAttribute('aria-hidden', 'true'); ghost.removeAttribute('data-item-id')
        const style = getComputedStyle(row.closest('.note-editor')!)
        Object.assign(ghost.style, { width: `${bounds.width}px`, left: `${bounds.left}px`, color: style.color, background: style.backgroundColor })
        ghost.querySelectorAll<HTMLInputElement>('input').forEach((input, index) => { input.value = row.querySelectorAll('input')[index]!.value })
        document.body.append(ghost); drag.ghost = ghost
        drag.frame = requestAnimationFrame(scroll)
      }
      drag.x = e.clientX; drag.y = e.clientY
      drag.ghost!.style.top = `${drag.y - drag.offset}px`
      place()
    }
    function scroll() {
      if (!drag.active) return
      const editor = list.closest<HTMLElement>('.note-editor')!
      const bounds = editor.getBoundingClientRect()
      const top = Math.max(0, bounds.top), bottom = Math.min(window.innerHeight, bounds.bottom)
      const dy = drag.y < top + 45 ? -8 : drag.y > bottom - 45 ? 8 : 0
      if (dy) { if (editor.scrollHeight > editor.clientHeight) editor.scrollTop += dy; else window.scrollBy(0, dy); place() }
      drag.frame = requestAnimationFrame(scroll)
    }
    const up = (e: globalThis.PointerEvent) => {
      const bounds = list.getBoundingClientRect()
      if (e.pointerId === drag.pointer) finish(e.type === 'pointerup' && e.clientX >= bounds.left && e.clientX <= bounds.right && e.clientY >= bounds.top && e.clientY <= bounds.bottom)
    }
    list.addEventListener('pointermove', move); list.addEventListener('pointerup', up); list.addEventListener('pointercancel', up)
    drag.cleanup = () => { list.removeEventListener('pointermove', move); list.removeEventListener('pointerup', up); list.removeEventListener('pointercancel', up) }
  }

  const items = preview ?? props.items
  const active = props.groupCompleted ? items.filter(item => !item.checked) : items
  const completed = props.groupCompleted ? items.filter(item => item.checked) : []
  const displayed = [...active, ...completed]
  const depths = new Map<string, number>()
  for (const item of items) depths.set(item.id, item.parentId ? (depths.get(item.parentId) ?? 0) + 1 : 0)
  function renderItem(item: ChecklistItem) {
    const index = displayed.findIndex(candidate => candidate.id === item.id)
      const depth = depths.get(item.id) ?? 0
      return <div key={item.id} data-item-id={item.id} className={`checklist-edit-row${item.checked ? ' is-checked' : ''}${dragId === item.id ? ' is-dragging' : ''}`} style={{ paddingLeft: `${Math.min(depth, 5) * 18}px` }}>
        <button type="button" className="icon-button checklist-grip" aria-label={`Move item ${index + 1}`} aria-describedby={hint} disabled={props.disabled}
          onPointerDown={(event) => start(event, item.id)} onKeyDown={(event) => {
            if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
            event.preventDefault()
            const next = event.key === 'ArrowUp' || event.key === 'ArrowDown'
              ? moveChecklistItem(props.items, item.id, event.key === 'ArrowUp' ? -1 : 1, props.groupCompleted ? item.checked : undefined)
              : indentChecklistItem(props.items, item.id, event.key === 'ArrowLeft', props.groupCompleted ? item.checked : undefined)
            if (next !== props.items) { props.onChange(next); setAnnouncement('Item moved.') }
            requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(item.id)}"] .checklist-grip`)?.focus())
          }}><IconGripVertical aria-hidden="true" /></button>
        <input type="checkbox" checked={item.checked} aria-label={`Check ${item.text || 'item'}`} disabled={props.disabled} onChange={(event) => { if (event.target.checked) setCompletedOpen(true); props.onCheck(item.id, { checked: event.target.checked }); requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>(`[data-item-id="${CSS.escape(item.id)}"] input[type="checkbox"]`)?.focus()) }} />
        <input aria-label={`Item ${index + 1}`} value={item.text} disabled={props.disabled} placeholder="List item" onFocus={() => props.onActive(item.id)} onChange={(event) => props.onCheck(item.id, { text: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              props.onActive(item.id)
              props.onAdd()
              return
            }
            if (event.key === 'Backspace' && !event.ctrlKey && !event.metaKey && !event.altKey && item.text === '' && props.items.length > 1) {
              event.preventDefault()
              const next = removeChecklistItem(props.items, item.id)
              props.onChange(next)
              const visible = props.groupCompleted ? [...next.filter(candidate => !candidate.checked), ...(completedOpen ? next.filter(candidate => candidate.checked) : [])] : next
              const focusId = visible[Math.max(0, index - 1)]?.id
              requestAnimationFrame(() => (focusId ? root.current?.querySelector<HTMLInputElement>(`[data-item-id="${CSS.escape(focusId)}"] input:not([type="checkbox"])`) : root.current?.querySelector<HTMLButtonElement>('.checklist-add'))?.focus())
              return
            }
            if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault()
              const next = indentChecklistItem(props.items, item.id, event.shiftKey, props.groupCompleted ? item.checked : undefined)
              if (next !== props.items) {
                props.onChange(next)
                setAnnouncement(event.shiftKey ? 'Item outdented.' : 'Item indented.')
              }
              requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>(`[data-item-id="${CSS.escape(item.id)}"] input:not([type="checkbox"])`)?.focus())
            }
          }} />
        <button type="button" className="icon-button checklist-remove" aria-label={`Remove item ${index + 1}`} title="Remove item" disabled={props.disabled} onClick={() => {
          const next = removeChecklistItem(props.items, item.id)
          props.onChange(next)
          const visible = props.groupCompleted ? [...next.filter(candidate => !candidate.checked), ...(completedOpen ? next.filter(candidate => candidate.checked) : [])] : next
          const focusId = visible[Math.min(index, visible.length - 1)]?.id
          requestAnimationFrame(() => (focusId ? root.current?.querySelector<HTMLInputElement>(`[data-item-id="${CSS.escape(focusId)}"] input:not([type="checkbox"])`) : root.current?.querySelector<HTMLButtonElement>('.checklist-add'))?.focus())
        }}><IconX aria-hidden="true" /></button>
      </div>
  }
  return <div className="checklist-editor" ref={root}>
    <span id={hint} className="sr-only">Drag to move. Use Up and Down to reorder, Right to indent, Left to outdent. Escape cancels a drag.</span>
    <span className="sr-only" role="status">{announcement}</span>
    {active.map(renderItem)}
    <button type="button" className="checklist-add" onClick={props.onAdd} disabled={props.disabled}><IconPlus aria-hidden="true" />Add item</button>
    {completed.length > 0 && <div className="completed-items">
      <button type="button" className="completed-toggle" aria-expanded={completedOpen} onClick={() => setCompletedOpen(!completedOpen)}><IconChevronDown aria-hidden="true" />{completed.length} completed {completed.length === 1 ? 'item' : 'items'}</button>
      {completedOpen && completed.map(renderItem)}
    </div>}
  </div>
}
