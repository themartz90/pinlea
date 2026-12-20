import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export function NotePopover({ label, icon, children, className = '', disabled = false }: { label: string; icon: ReactNode; children: ReactNode; className?: string; disabled?: boolean }) {
  const root = useRef<HTMLDetailsElement>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (!open) return
    const panel = root.current!.querySelector<HTMLElement>('.popover-panel')!
    const place = () => {
      const anchor = root.current!.querySelector('summary')!.getBoundingClientRect()
      const top = Math.max(8, (document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0) + 8)
      panel.style.maxHeight = `${Math.min(440, Math.max(80, window.innerHeight - top - 8))}px`
      panel.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 8))}px`
      const above = anchor.top - panel.offsetHeight - 8
      panel.style.top = `${Math.max(top, Math.min(above >= top ? above : anchor.bottom + 8, window.innerHeight - panel.offsetHeight - 8))}px`
    }
    place()
    const observer = new ResizeObserver(place); observer.observe(panel)
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true)
    return () => { observer.disconnect(); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [open])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); root.current?.querySelector<HTMLElement>('summary')?.focus() } }
    const focusOutside = (event: FocusEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('focusin', focusOutside); document.addEventListener('pointerdown', dismiss); document.addEventListener('keydown', escape, true)
    return () => { document.removeEventListener('focusin', focusOutside); document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape, true) }
  }, [open])
  return <details ref={root} className={`popover card-popover ${className}`} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="icon-button" aria-label={label} title={label} aria-disabled={disabled} onClick={event => { event.preventDefault(); if (!disabled) setOpen(!open) }}>{icon}</summary>
    {open && <div className="popover-panel">{children}</div>}
  </details>
}
