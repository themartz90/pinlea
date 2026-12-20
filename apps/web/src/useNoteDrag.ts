import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import type { LocalSummary } from './summaries'

type Options = {
  grid: RefObject<HTMLDivElement | null>
  notes: LocalSummary[]
  manual: boolean
  layout: string
  density: string
  busyIds: Set<string>
  onMove: (note: LocalSummary, target: LocalSummary, direction: 'before' | 'after') => unknown
}

type Gesture = {
  note: LocalSummary
  pointerId: number
  pointerType: string
  originX: number
  originY: number
  x: number
  y: number
  offsetX: number
  offsetY: number
  active: boolean
  inside: boolean
  order: string[]
  lastPlacement: { x: number; y: number; scrollY: number } | null
  timer: ReturnType<typeof setTimeout> | null
  frame: number
  ghost: HTMLElement | null
  article: HTMLElement
  dispose: () => void
}

export function useNoteDrag(options: Options) {
  const latest = useRef(options)
  latest.current = options
  const gesture = useRef<Gesture | null>(null)
  const suppressClick = useRef(false)
  const [dragId, setDragId] = useState<string | null>(null)
  const [preview, setPreview] = useState<string[] | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const positions = useRef(new Map<string, DOMRect>())
  const settling = useRef(false)
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ids = options.notes.map(note => note.id).join(',')
  const notes = preview
    ? preview.flatMap(id => { const note = options.notes.find(item => item.id === id); return note ? [note] : [] })
    : options.notes

  function clearSettleTimer() {
    if (settleTimer.current) {
      clearTimeout(settleTimer.current)
      settleTimer.current = null
    }
  }

  function cleanup() {
    const current = gesture.current
    if (!current) return
    if (current.timer) clearTimeout(current.timer)
    cancelAnimationFrame(current.frame)
    current.dispose()
    current.ghost?.remove()
    if (current.article.hasPointerCapture(current.pointerId)) current.article.releasePointerCapture(current.pointerId)
    gesture.current = null
    document.body.classList.remove('reordering-notes')
    setDragId(null)
  }

  function cancel() {
    cleanup()
    setPreview(null)
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape' && gesture.current) {
        event.preventDefault()
        cancel()
        setAnnouncement('Move cancelled.')
      }
    }
    window.addEventListener('keydown', key)
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    return () => {
      clearSettleTimer()
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      cleanup()
    }
  }, [])
  useEffect(() => { clearSettleTimer(); settling.current = false; cancel() }, [options.manual, options.layout, options.density, ids])

  useLayoutEffect(() => {
    const elements = options.grid.current?.querySelectorAll<HTMLElement>('[data-card-id]')
    if (!elements) return
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    for (const element of elements) {
      element.getAnimations().forEach(animation => animation.cancel())
      const next = element.getBoundingClientRect()
      const previous = positions.current.get(element.dataset.cardId!)
      if (previous && animate && gesture.current?.active) {
        const x = previous.x - next.x
        const y = previous.y - next.y
        if (x || y) element.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' }], { duration: 150, easing: 'ease-out' })
      }
      positions.current.set(element.dataset.cardId!, next)
    }
  }, [preview])

  function locate(current: Gesture) {
    const grid = latest.current.grid.current
    if (!grid) return
    const bounds = grid.getBoundingClientRect()
    current.inside = current.x >= bounds.left && current.x <= bounds.right && current.y >= bounds.top && current.y <= bounds.bottom
    if (!current.inside) return
    const previous = current.lastPlacement
    if (previous && Math.hypot(current.x - previous.x, current.y + window.scrollY - previous.y - previous.scrollY) < 12) return
    const hovered = [...grid.querySelectorAll<HTMLElement>('[data-card-id]')].find(element => {
      const rect = element.getBoundingClientRect()
      const transform = getComputedStyle(element).transform
      const translation = transform === 'none' ? { m41: 0, m42: 0 } : new DOMMatrixReadOnly(transform)
      const left = rect.left - translation.m41
      const top = rect.top - translation.m42
      return current.x >= left && current.x <= left + rect.width && current.y >= top && current.y <= top + rect.height
    })
    const id = hovered?.dataset.cardId
    if (!id || id === current.note.id) return
    const from = current.order.indexOf(current.note.id)
    const to = current.order.indexOf(id)
    if (to < 0 || from === to) return
    // Keep the slot under the pointer occupied by the placeholder after a move.
    const next = current.order.filter(item => item !== current.note.id)
    next.splice(to, 0, current.note.id)
    current.order = next
    current.lastPlacement = { x: current.x, y: current.y, scrollY: window.scrollY }
    grid.querySelectorAll<HTMLElement>('[data-card-id]').forEach(element => {
      positions.current.set(element.dataset.cardId!, element.getBoundingClientRect())
    })
    setPreview(next)
  }

  function activate(current: Gesture) {
    if (gesture.current !== current || current.active) return
    current.active = true
    suppressClick.current = true
    if (current.pointerType !== 'mouse') {
      try {
        current.article.setPointerCapture(current.pointerId)
      } catch {
        // Synthetic or ended pointers cannot be captured.
      }
    }
    const bounds = current.article.getBoundingClientRect()
    const ghost = document.createElement('div')
    ghost.className = `notes-grid ${latest.current.layout} ${latest.current.density} note-drag-preview`
    ghost.setAttribute('aria-hidden', 'true')
    ghost.inert = true
    ghost.style.width = `${bounds.width}px`
    ghost.style.height = `${bounds.height}px`
    const copy = current.article.cloneNode(true) as HTMLElement
    copy.removeAttribute('data-note-id')
    copy.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'))
    copy.style.height = `${bounds.height}px`
    ghost.append(copy)
    document.body.append(ghost)
    current.ghost = ghost
    document.body.classList.add('reordering-notes')
    setDragId(current.note.id)
    setAnnouncement(`Moving ${current.note.title || 'Untitled'}. Escape cancels.`)
    function frame() {
      if (gesture.current !== current) return
      ghost.style.transform = `translate3d(${current.x - current.offsetX}px, ${current.y - current.offsetY}px, 0)`
      const speed = current.y < 80 ? -Math.ceil((80 - current.y) / 6) : current.y > window.innerHeight - 80 ? Math.ceil((current.y - window.innerHeight + 80) / 6) : 0
      if (speed) {
        const before = window.scrollY
        window.scrollBy(0, speed)
        if (window.scrollY !== before) locate(current)
      }
      current.frame = requestAnimationFrame(frame)
    }
    frame()
  }

  async function finish(event: PointerEvent) {
    const current = gesture.current
    if (!current || event.pointerId !== current.pointerId) return
    current.x = event.clientX
    current.y = event.clientY
    if (current.active) locate(current)
    const index = current.order.indexOf(current.note.id)
    const targetId = current.order[index + 1] ?? current.order[index - 1]
    const target = latest.current.notes.find(note => note.id === targetId)
    const changed = current.order.join(',') !== latest.current.notes.map(note => note.id).join(',')
    const commit = current.active && current.inside && changed && target
    cleanup()
    if (!commit) { setPreview(null); return }
    clearSettleTimer()
    const beforeIds = latest.current.notes.map(note => note.id).join(',')
    settling.current = true
    try {
      const result = await latest.current.onMove(current.note, target, current.order[index + 1] ? 'before' : 'after')
      setAnnouncement(result === false ? 'The move could not be saved.' : `Moved ${current.note.title || 'Untitled'}.`)
      const currentIds = latest.current.notes.map(note => note.id).join(',')
      if (result === false || currentIds === current.order.join(',') || currentIds !== beforeIds) {
        clearSettleTimer()
        settling.current = false
        setPreview(null)
      } else {
        settleTimer.current = setTimeout(() => {
          settleTimer.current = null
          settling.current = false
          setPreview(null)
        }, 400)
      }
    } catch {
      clearSettleTimer()
      settling.current = false
      setPreview(null)
      setAnnouncement('The move could not be saved. Try again.')
    }
  }

  function start(event: ReactPointerEvent<HTMLElement>, note: LocalSummary) {
    suppressClick.current = false
    const target = event.target as HTMLElement
    const handle = Boolean(target.closest('.drag-handle'))
    if (!options.manual || settling.current || event.button !== 0 || options.busyIds.has(note.id)) return
    const button = target.closest('button')
    if (!handle && (target.closest('input,label,summary,a,.card-actions') || (button && !button.matches('.note-open,.note-image-open')))) return
    cancel()
    suppressClick.current = handle
    const bounds = event.currentTarget.getBoundingClientRect()
    const current: Gesture = {
      note, pointerId: event.pointerId, pointerType: event.pointerType,
      originX: event.clientX, originY: event.clientY, x: event.clientX, y: event.clientY,
      offsetX: event.clientX - bounds.x, offsetY: event.clientY - bounds.y,
      active: false, inside: true, order: options.notes.map(item => item.id),
      lastPlacement: null,
      timer: null, frame: 0, ghost: null, article: event.currentTarget, dispose: () => {}
    }
    gesture.current = current
    function move(pointer: PointerEvent) {
      if (pointer.pointerId !== current.pointerId || gesture.current !== current) return
      const distance = Math.hypot(pointer.clientX - current.originX, pointer.clientY - current.originY)
      if (!current.active && distance > 8) {
        if (current.pointerType !== 'mouse') { cancel(); return }
        activate(current)
      }
      current.x = pointer.clientX
      current.y = pointer.clientY
      if (current.active) { pointer.preventDefault(); locate(current) }
    }
    function end(pointer: PointerEvent) { void finish(pointer) }
    function interrupted(pointer: PointerEvent) { if (pointer.pointerId === current.pointerId) cancel() }
    function touchMove(touch: TouchEvent) { if (current.active) touch.preventDefault() }
    function scrolled() { if (current.active) locate(current) }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', interrupted)
    window.addEventListener('touchmove', touchMove, { passive: false })
    window.addEventListener('scroll', scrolled, true)
    current.dispose = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', interrupted)
      window.removeEventListener('touchmove', touchMove)
      window.removeEventListener('scroll', scrolled, true)
    }
    if (event.pointerType === 'mouse' || handle) event.currentTarget.setPointerCapture(event.pointerId)
    if (event.pointerType !== 'mouse') current.timer = setTimeout(() => activate(current), 350)
  }

  return { notes, dragId, start, suppressClick, announcement, setAnnouncement }
}
