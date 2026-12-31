import { useEffect, useState, type ReactNode, type RefObject } from 'react'
import { Brand } from './Brand'
import { IconMenu2, IconSearch, IconX, IconLayoutGrid, IconRefresh, IconLogout, IconSettings, IconKeyboard } from './icons'

type Props = {
  displayName: string; query: string; onSearch: (query: string) => void
  onSync: () => void; onSettings: () => void; onShortcuts: () => void; onLogout: () => Promise<void>
  navigation: ReactNode; viewOptions: ReactNode; syncStatus: ReactNode; children: ReactNode
  mobileOpen: boolean; onMobileOpen: (open: boolean) => void; drawerRef: RefObject<HTMLElement | null>
}

export function BoardShell(props: Props) {
  const [collapsed, setCollapsed] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState('')
  async function logOut() {
    if (loggingOut) return
    setLoggingOut(true)
    setLogoutError('')
    try { await props.onLogout() }
    catch (cause) { setLogoutError(cause instanceof Error ? cause.message : 'Could not log out.') }
    finally { setLoggingOut(false) }
  }
  useEffect(() => {
    const observers = new Map<HTMLDetailsElement, () => void>()
    function stopObserving(details: HTMLDetailsElement) {
      observers.get(details)?.()
      observers.delete(details)
    }
    function positionMenu(details: HTMLDetailsElement) {
      if (!details.open || !details.isConnected || !details.matches('.editor-section, .editor-more')) {
        stopObserving(details)
        return
      }
      const summary = details.querySelector('summary')
      const panel = details.querySelector<HTMLElement>('.popover-panel')
      if (!summary || !panel) return
      if (window.matchMedia('(max-width: 760px)').matches) {
        stopObserving(details)
        for (const property of ['max-height', 'left', 'top', 'transform']) panel.style.removeProperty(property)
        return
      }
      const rect = summary.getBoundingClientRect()
      const topbarBottom = document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0
      const minTop = Math.max(12, topbarBottom + 8)
      const spaceAbove = Math.max(0, rect.top - topbarBottom - 16)
      const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 16)
      const openBelow = spaceBelow > spaceAbove || (spaceAbove < 220 && spaceBelow >= spaceAbove)
      const maxAvailable = Math.max(100, window.innerHeight - minTop - 12)
      const preferredSpace = openBelow ? spaceBelow : spaceAbove
      panel.style.maxHeight = `${Math.min(maxAvailable, Math.max(120, preferredSpace))}px`
      panel.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 12))}px`
      const idealTop = openBelow ? rect.bottom + 8 : rect.top - panel.offsetHeight - 8
      const maxTop = Math.max(minTop, window.innerHeight - panel.offsetHeight - 12)
      panel.style.top = `${Math.max(minTop, Math.min(idealTop, maxTop))}px`
      panel.style.transform = 'none'
      if (!observers.has(details)) {
        // Changing the height limit can resize this same panel. Let the current
        // observer delivery finish before adjusting it for the new contents.
        let frame = 0
        const observer = new ResizeObserver(() => {
          cancelAnimationFrame(frame)
          frame = requestAnimationFrame(() => positionMenu(details))
        })
        observer.observe(panel)
        observers.set(details, () => { observer.disconnect(); cancelAnimationFrame(frame) })
      }
    }
    function dismiss(event: Event) {
      if (document.querySelector('.app-shell[inert]')) return
      const path = event.composedPath()
      document.querySelectorAll<HTMLDetailsElement>('details.popover[open]').forEach((details) => {
        if (!path.includes(details)) {
          details.open = false
          stopObserving(details)
        }
      })
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      const target = event.target as HTMLElement
      // Disabling a pending control can move focus to the body while its menu is open.
      const details = target.closest<HTMLDetailsElement>('details.popover[open]')
        ?? (target === document.body ? document.querySelector<HTMLDetailsElement>('details.popover[open]:not([inert] *)') : null)
      if (details) {
        event.preventDefault(); event.stopPropagation(); details.open = false; stopObserving(details)
        details.querySelector<HTMLElement>('summary')?.focus()
      }
    }
    function placeEditorMenu(event: Event) {
      const details = event.target
      if (!(details instanceof HTMLDetailsElement) || !details.matches('.editor-section, .editor-more')) return
      if (!details.open) { stopObserving(details); return }
      positionMenu(details)
    }
    function toggleEditorMenu(event: MouseEvent) {
      const summary = event.target instanceof Element ? event.target.closest('summary') : null
      const details = summary?.parentElement
      if (!(details instanceof HTMLDetailsElement) || !details.matches('.editor-section, .editor-more')) return
      event.preventDefault()
      details.open = !details.open
      if (details.open) positionMenu(details)
      else stopObserving(details)
    }
    function repositionOpen() {
      document.querySelectorAll<HTMLDetailsElement>('details.editor-section[open], details.editor-more[open]').forEach(positionMenu)
    }
    document.addEventListener('click', toggleEditorMenu, true)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('click', dismiss); document.addEventListener('keydown', escape, true)
    document.addEventListener('toggle', placeEditorMenu, true)
    window.addEventListener('resize', repositionOpen)
    return () => {
      observers.forEach(dispose => dispose())
      observers.clear()
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('click', toggleEditorMenu, true); document.removeEventListener('click', dismiss); document.removeEventListener('keydown', escape, true); document.removeEventListener('toggle', placeEditorMenu, true)
      window.removeEventListener('resize', repositionOpen)
    }
  }, [])
  return <>
    {loggingOut && <div className="modal-backdrop" role="status"><p className="logout-status">Logging out…</p></div>}
    <div inert={loggingOut} className={`app-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
      <header className="topbar">
        <button type="button" className="icon-button navigation-toggle" aria-label="Open navigation" onClick={() => { if (window.matchMedia('(max-width: 760px)').matches) props.onMobileOpen(true); else setCollapsed((value) => !value) }}><IconMenu2 aria-hidden="true" /></button>
        <Brand />
        <label className="search-field"><IconSearch aria-hidden="true" /><span className="sr-only">Search notes</span><input type="search" aria-label="Search notes" placeholder="Search your notes" value={props.query} onChange={(event) => props.onSearch(event.target.value)} />
          {props.query && <button type="button" className="icon-button" aria-label="Clear search" onClick={() => props.onSearch('')}><IconX aria-hidden="true" /></button>}
        </label>
        <div className="header-actions">
          <button type="button" className="icon-button refresh-button" aria-label="Sync now" title="Sync now" onClick={props.onSync}><IconRefresh aria-hidden="true" /></button>
          <details className="popover view-popover"><summary className="icon-button" aria-label="View options" title="View options"><IconLayoutGrid aria-hidden="true" /></summary><div className="popover-panel view-options"><h2>View options</h2>{props.viewOptions}</div></details>
          <details className="popover account-popover"><summary className="account-avatar" aria-label="Account menu" title={props.displayName}>{props.displayName.slice(0, 1).toLocaleUpperCase()}</summary><div className="popover-panel">
            <strong>{props.displayName}</strong>{props.syncStatus}
            <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); props.onSettings() }}><IconSettings aria-hidden="true" />Settings</button>
            <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); props.onShortcuts() }}><IconKeyboard aria-hidden="true" />Keyboard shortcuts</button>
            <button type="button" disabled={loggingOut} onClick={() => void logOut()}><IconLogout aria-hidden="true" />Log out</button>
            {logoutError && <p className="error" role="alert">{logoutError}</p>}
          </div></details>
        </div>
      </header>
      <div className="workspace"><nav className="sidebar" aria-label="Main navigation">{props.navigation}</nav>{props.children}</div>
      {props.mobileOpen && <div className="modal-backdrop drawer-backdrop" onClick={(event) => { if (event.currentTarget === event.target) props.onMobileOpen(false) }}><nav ref={props.drawerRef} className="mobile-drawer sidebar" role="dialog" aria-modal="true" aria-label="Navigation"><div className="drawer-heading"><Brand /><button type="button" className="icon-button" aria-label="Close navigation" onClick={() => props.onMobileOpen(false)}><IconX aria-hidden="true" /></button></div>{props.navigation}</nav></div>}
    </div>
  </>
}
