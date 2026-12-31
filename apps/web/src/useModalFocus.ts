import { useEffect, useRef, type RefObject } from 'react'

export function useModalFocus<T extends HTMLElement>(active: boolean, onClose: () => void): RefObject<T | null> {
  const dialog = useRef<T | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  if (!active) {
    opener.current = null
  } else if (!opener.current && document.activeElement instanceof HTMLElement) {
    opener.current = document.activeElement
  }
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    if (!active || !dialog.current) return
    const element = dialog.current
    const previous = opener.current
    const scrollX = window.scrollX
    const scrollY = window.scrollY
    const path = window.location.pathname
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const background = document.querySelectorAll<HTMLElement>('.topbar, .workspace')
    background.forEach((item) => { item.inert = true })

    function focusables() {
      return Array.from(element.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, a[href], [tabindex]:not([tabindex="-1"])'
      )).filter((item) => item.getClientRects().length > 0)
    }

    const preferred = element.querySelector<HTMLElement>('[autofocus]')
    ;(preferred ?? focusables()[0] ?? element).focus()
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        close.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusables()
      if (!items.length) {
        event.preventDefault()
        element.focus()
        return
      }
      const first = items[0]!
      const last = items[items.length - 1]!
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    element.addEventListener('keydown', keydown)
    return () => {
      element.removeEventListener('keydown', keydown)
      background.forEach((item) => { item.inert = false })
      document.body.style.overflow = overflow
      if (window.location.pathname === path) window.scrollTo(scrollX, scrollY)
      previous?.focus({ preventScroll: true })
    }
  }, [active])

  return dialog
}
