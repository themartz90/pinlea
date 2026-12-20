import { lazy, Suspense, useEffect, useLayoutEffect, useState, type FormEvent } from 'react'
import type { User } from '@openkeep/contracts'
import { ApiError, getMe, getSetupStatus, login, setupOwner } from './api'
import { Brand } from './Brand'
import { cachedUserKey } from './identity'
import './pwaInstall'
import { setUpdateClientReady } from './updateSafety'

const NotesBoard = lazy(() => import('./NotesBoard').then((module) => ({ default: module.NotesBoard })))

type Access = { kind: 'loading' } | { kind: 'setup' } | { kind: 'login' } | { kind: 'ready'; user: User }

function cachedUser(): User | null {
  try {
    const value = localStorage.getItem(cachedUserKey)
    return value ? JSON.parse(value) as User : null
  } catch {
    return null
  }
}

function AccessForm({ setup, onComplete }: { setup: boolean; onComplete: (user: User) => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    const form = new FormData(event.currentTarget)
    try {
      const result = setup
        ? await setupOwner({
            username: String(form.get('username')),
            displayName: String(form.get('displayName')),
            password: String(form.get('password'))
          })
        : await login({ username: String(form.get('username')), password: String(form.get('password')) })
      onComplete(result.user)
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Pinlea could not be reached. Check the server and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="access">
      <section className="access-card">
        <Brand />
        <h1>{setup ? 'Set up Pinlea' : 'Welcome back'}</h1>
        <p>{setup ? 'Create the first owner account. Registration stays closed afterward.' : 'Log in to your Pinlea account.'}</p>
        <form onSubmit={submit}>
          {setup && <label>Display name<input name="displayName" autoComplete="name" required maxLength={80} /></label>}
          <label>Username<input name="username" autoComplete="username" required minLength={3} maxLength={32} pattern="[A-Za-z0-9._\-]+" /></label>
          <label>Password<input name="password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} required minLength={12} maxLength={256} /></label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" type="submit" disabled={busy}>{busy ? 'Please wait…' : setup ? 'Create owner account' : 'Log in'}</button>
        </form>
      </section>
    </main>
  )
}

export function App() {
  const [access, setAccess] = useState<Access>({ kind: 'loading' })
  useLayoutEffect(() => {
    if (access.kind === 'ready') return
    const scheme = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => { document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light' }
    apply()
    scheme.addEventListener('change', apply)
    return () => scheme.removeEventListener('change', apply)
  }, [access.kind])
  const [updateReady, setUpdateReady] = useState(false)
  const [updateMessage, setUpdateMessage] = useState('')
  useEffect(() => { setUpdateClientReady(access.kind !== 'loading'); return () => setUpdateClientReady(false) }, [access.kind])

  useEffect(() => {
    let observing = true
    const listener = () => { setUpdateReady(true); setUpdateMessage('') }
    window.addEventListener('openkeep-update-ready', listener)
    if ('serviceWorker' in navigator) void navigator.serviceWorker.getRegistration().then((registration) => {
      if (observing && registration?.waiting && navigator.serviceWorker.controller) listener()
    }).catch(() => {})
    const result = () => setUpdateMessage('Sync pending changes and resolve any device storage errors in every open tab before applying this update. Finish pending uploads and copy or dismiss new tokens.')
    window.addEventListener('openkeep-update-blocked', result)
    return () => { observing = false; window.removeEventListener('openkeep-update-ready', listener); window.removeEventListener('openkeep-update-blocked', result) }
  }, [])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const setup = await getSetupStatus()
        if (setup.required) {
          if (active) setAccess({ kind: 'setup' })
          return
        }
        const { user } = await getMe()
        if (active) {
          localStorage.setItem(cachedUserKey, JSON.stringify(user))
          setAccess({ kind: 'ready', user })
        }
      } catch (cause) {
        if (!active) return
        if (cause instanceof ApiError && cause.status === 401) {
          localStorage.removeItem(cachedUserKey)
          setAccess({ kind: 'login' })
        } else {
          const cached = cachedUser()
          setAccess(cached ? { kind: 'ready', user: cached } : { kind: 'login' })
        }
      }
    }
    void load()
    return () => { active = false }
  }, [])

  function complete(user: User) {
    localStorage.setItem(cachedUserKey, JSON.stringify(user))
    setAccess({ kind: 'ready', user })
    if ('serviceWorker' in navigator) void navigator.serviceWorker.ready.then((registration) => {
      ;(registration.waiting ?? registration.active)?.postMessage({ type: 'warm-openkeep-shell' })
    })
  }

  function applyUpdate() {
    window.dispatchEvent(new Event('openkeep-activate-update'))
  }

  if (access.kind === 'loading') return <main className="access"><p>Loading Pinlea…</p></main>
  if (access.kind === 'setup') return <AccessForm setup onComplete={complete} />
  if (access.kind === 'login') return <AccessForm setup={false} onComplete={complete} />
  return <>
    <Suspense fallback={<main className="access"><p>Loading Pinlea…</p></main>}>
      <NotesBoard user={access.user} onLogout={() => {
        localStorage.removeItem(cachedUserKey)
        setAccess({ kind: 'login' })
      }} />
    </Suspense>
    {updateReady && <aside className="update-banner" role="status"><strong>Pinlea update available</strong>
      <button type="button" onClick={applyUpdate}>Update Pinlea</button>
      {updateMessage && <p>{updateMessage}</p>}
    </aside>}
  </>
}
