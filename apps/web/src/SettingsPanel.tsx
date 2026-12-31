import { useEffect, useLayoutEffect, useState, type FormEvent } from 'react'
import { useSettingsList } from './useSettingsList'
import { ChecklistSettings } from './ChecklistSettings'
import type { PreferenceControls } from './usePreferences'
import { api, ApiError, changePasswordRequest, listSessionsRequest, revokeSessionRequest, updateProfileRequest } from './api'
import { TokenSettings } from './TokenSettings'
import { accountResourceUrl, currentAccountBinding } from './identity'
import { clearInstallPrompt, getInstallPrompt, subscribeInstallPrompt, type InstallPromptEvent } from './pwaInstall'
import './workspace-pages.css'

type Preview = { kind: 'openkeep' | 'takeout'; total: number; epoch: string | number; digest: string; canApply: boolean; entries: Array<{ externalId: string; title: string }>; warnings: string[] }
type ImportProgress = { id: string; status: string; progress: number; total: number; error: string | null; sourceState: string; retryAvailable: boolean; sourceDeleteAfter: string; retainedSourceBytes: number; report: Array<{ externalId: string; title: string; status: string; noteId?: string; warnings: string[] }> }

type ImportReceipt = Pick<ImportProgress, 'id' | 'status' | 'total'> & { progress?: number }
const sessionList = async () => (await listSessionsRequest()).sessions
const importList = async () => (await api<{ imports: ImportProgress[] }>('/api/v1/imports')).imports

const sections = [
  ['checklists', 'Checklists'], ['link-previews', 'Link previews'], ['account', 'Account'], ['sessions', 'Sessions'],
  ['app-install', 'App'], ['export', 'Export'], ['import', 'Import'], ['api-tokens', 'API tokens']
] as const

function SettingsNavigation() {
  const [current, setCurrent] = useState('checklists')
  useLayoutEffect(() => {
    const targets = sections.map(([id]) => document.getElementById(id)!).reverse()
    function jumpToSection() {
      targets.find(section => '#' + section.id === window.location.hash)?.scrollIntoView()
      update()
    }
    function update() {
      const top = parseFloat(getComputedStyle(targets[0]!).scrollMarginTop) + 1
      const end = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1
      // On a tall screen several destinations can share the last scroll position.
      const requested = end && targets.find(section => '#' + section.id === window.location.hash && section.getBoundingClientRect().top >= top - 2)
      const active = requested || (end ? targets[0] : targets.find(section => section.getBoundingClientRect().top <= top))
      setCurrent(active?.id ?? 'checklists')
    }
    jumpToSection()
    window.addEventListener('hashchange', jumpToSection)
    window.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('hashchange', jumpToSection)
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])
  return <nav className="settings-links" aria-label="Settings sections">
    {sections.map(([id, name]) => <a key={id} href={'#' + id} aria-current={current === id ? 'location' : undefined}>{name}</a>)}
    <label>Go to
      <select aria-label="Go to settings section" value={current} onChange={event => {
        const id = event.target.value
        if (window.location.hash === '#' + id) document.getElementById(id)?.scrollIntoView()
        else window.location.hash = id
      }}>
        {sections.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>
  </nav>
}

export function SettingsPanel({ preferences }: { preferences: PreferenceControls }) {
  const { account: user, updateAccount: onUserChange, values, pending, errors, change } = preferences
  const [kind, setKind] = useState<'openkeep' | 'takeout'>('openkeep')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const { items: history, loading: jobsLoading, error: jobsError, refresh: loadJobs } = useSettingsList(importList)
  const [startedJobs, setStartedJobs] = useState<ImportReceipt[]>([])
  const [progress, setProgress] = useState<Record<string, ImportProgress>>({})
  const [selectedJob, setSelectedJob] = useState<{ id: string; fromPreview: boolean } | null>(null)
  // A slow history response must not erase the receipt or a more recent progress response.
  const jobs = [...startedJobs.filter(item => !history.some(other => other.id === item.id)), ...history]
  const job = selectedJob && (progress[selectedJob.id] ?? history.find(item => item.id === selectedJob.id))
  const [progressError, setProgressError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [newAttemptAvailable, setNewAttemptAvailable] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(getInstallPrompt)
  const [installMessage, setInstallMessage] = useState('')
  const [displayName, setDisplayName] = useState(user.displayName)
  const [profileBusy, setProfileBusy] = useState(false)
  const [profileMessage, setProfileMessage] = useState('')
  const [profileError, setProfileError] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordMessage, setPasswordMessage] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const { items: sessions, setItems: setSessions, loading: sessionsLoading, error: sessionListError, refresh: loadSessions } = useSettingsList(sessionList)
  const [sessionsBusy, setSessionsBusy] = useState(false)
  const [sessionsMessage, setSessionsMessage] = useState('')
  const [sessionsError, setSessionsError] = useState('')

  useEffect(() => { setDisplayName(user.displayName) }, [user.displayName])

  useEffect(() => subscribeInstallPrompt(setInstallPrompt), [])

  useEffect(() => {
    setProgressError('')
    if (!selectedJob || busy) return
    const { id, fromPreview } = selectedJob
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let delay = 1000
    async function poll() {
      try {
        const result = await api<ImportProgress>(`/api/v1/imports/${id}`)
        if (!active) return
        setProgressError('')
        setProgress(previous => ({ ...previous, [id]: result }))
        if (fromPreview) setNewAttemptAvailable(result.sourceState === 'deleted' && result.status !== 'succeeded')
        if (!['queued', 'running'].includes(result.status)) return
        delay = 1000
      } catch (cause) {
        if (!active) return
        setProgressError(cause instanceof Error ? cause.message : 'Import progress could not be loaded.')
        if (cause instanceof ApiError && cause.status < 500 && cause.status !== 429) return
        delay = Math.min(30_000, delay * 2)
      }
      timer = setTimeout(poll, delay)
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [selectedJob, busy])

  function resetPreview() {
    setPreview(null)
    setSelectedJob(null)
    setError('')
    setNewAttemptAvailable(false)
  }

  async function showPreview() {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      setPreview(await api<Preview>(`/api/v1/imports/preview?kind=${kind}`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: file }))
      setSelectedJob(null)
      setNewAttemptAvailable(false)
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The archive could not be read.') }
    finally { setBusy(false) }
  }

  async function apply(newAttempt = false) {
    if (!file || !preview?.canApply) return
    setBusy(true)
    setError('')
    try {
      const accountId = currentAccountBinding()?.accountId
      if (!accountId) throw new Error('Sign in again before importing.')
      const identity = `openkeep:import:${accountId}:${preview.epoch}:${kind}:${preview.digest}`
      let operationId = newAttempt ? null : localStorage.getItem(identity)
      if (!operationId) { operationId = crypto.randomUUID(); localStorage.setItem(identity, operationId) }
      const started = await api<ImportReceipt>(`/api/v1/imports?kind=${kind}&acceptWarnings=true`, { method: 'POST', headers: { 'content-type': 'application/zip', 'idempotency-key': operationId, 'sync-epoch': String(preview.epoch) }, body: file })
      setStartedJobs(previous => [started, ...previous.filter(item => item.id !== started.id)])
      setSelectedJob({ id: started.id, fromPreview: true })
      setNewAttemptAvailable(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The import could not be started.')
      if (cause instanceof ApiError && ['OPERATION_RECONCILIATION_REQUIRED', 'IMPORT_SOURCE_EXPIRED'].includes(cause.code)) setNewAttemptAvailable(true)
    }
    finally { setBusy(false) }
  }

  async function install() {
    const instructions = 'Use your browser’s install or Add to Home Screen command. The app works at its normal address too.'
    if (!installPrompt) {
      setInstallMessage(instructions)
      return
    }
    clearInstallPrompt()
    try {
      await installPrompt.prompt()
      const choice = await installPrompt.userChoice
      setInstallMessage(choice.outcome === 'accepted' ? 'Pinlea was installed.' : 'Installation was dismissed.')
    } catch { setInstallMessage(instructions) }
  }

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(new URL('/', window.location.href).href)
      setInstallMessage('The app address was copied.')
    } catch { setInstallMessage(`Copy the app address manually. ${window.location.origin}/`) }
  }

  async function jobAction(action: 'cancel' | 'retry' | 'discard-source') {
    if (!job) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/v1/imports/${job.id}/${action}`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } })
      setSelectedJob({ id: job.id, fromPreview: selectedJob?.fromPreview ?? false })
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The import could not be updated.') }
    finally { setBusy(false) }
  }

  async function saveDisplayName(event: FormEvent) {
    event.preventDefault()
    const trimmed = displayName.trim()
    setProfileMessage('')
    setProfileError('')
    if (!trimmed) {
      setProfileError('Display name cannot be empty.')
      return
    }
    setProfileBusy(true)
    try {
      const result = await updateProfileRequest(trimmed)
      onUserChange(result.user)
      setDisplayName(result.user.displayName)
      setProfileMessage('Display name updated.')
    } catch (cause) {
      setProfileError(cause instanceof Error ? cause.message : 'Display name could not be updated.')
    } finally {
      setProfileBusy(false)
    }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault()
    setPasswordMessage('')
    setPasswordError('')
    if (newPassword.length < 12) {
      setPasswordError('New password must be at least 12 characters.')
      return
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('New passwords do not match.')
      return
    }
    setPasswordBusy(true)
    try {
      await changePasswordRequest(currentPassword, newPassword)
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      await loadSessions()
      setPasswordMessage('Password updated. Other sessions were signed out.')
    } catch (cause) {
      setPasswordError(cause instanceof Error ? cause.message : 'Password could not be updated.')
    } finally {
      setPasswordBusy(false)
    }
  }

  async function revokeSession(id: string) {
    setSessionsBusy(true)
    setSessionsError('')
    setSessionsMessage('')
    try {
      await revokeSessionRequest(id)
      setSessions((current) => current.filter((item) => item.id !== id))
      setSessionsMessage('Session revoked.')
    } catch (cause) {
      setSessionsError(cause instanceof Error ? cause.message : 'Session could not be revoked.')
    } finally {
      setSessionsBusy(false)
    }
  }

  async function revokeOtherSessions() {
    const others = sessions.filter((session) => !session.current)
    if (!others.length) return
    setSessionsBusy(true)
    setSessionsError('')
    setSessionsMessage('')
    try {
      const results = await Promise.allSettled(others.map((session) => revokeSessionRequest(session.id)))
      await loadSessions()
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) {
        setSessionsError(failed.reason instanceof Error ? failed.reason.message : 'Some sessions could not be revoked.')
      } else {
        setSessionsMessage('Other sessions were signed out.')
      }
    } finally {
      setSessionsBusy(false)
    }
  }

  const otherSessionCount = sessions.filter((session) => !session.current).length

  return <div className="settings-page workspace-page">
    <h1>Settings</h1>
    <SettingsNavigation />
    <section id="checklists" aria-labelledby="checklist-settings">
      <h2 id="checklist-settings">Checklist settings</h2>
      <p>These settings apply to all your checklists.</p>
      <ChecklistSettings controls={preferences} />
      {values.checklistNewItem === 'after-current' && <p className="setting-hint">Press Enter on a list item to add a new one after it.</p>}
    </section>
    <section id="link-previews" aria-labelledby="link-preview-settings">
      <h2 id="link-preview-settings">Link previews</h2>
      <label className="settings-checkbox">
        <input type="checkbox" checked={values.linkPreviews === true} disabled={pending.linkPreviews !== undefined}
          aria-describedby="preview-privacy" onChange={event => change('linkPreviews', event.target.checked)} />
        Load previews for notes with web links
      </label>
      <p id="preview-privacy">Your server contacts linked websites for titles and images when you open the board. Turning this off clears the preview cache on your server.</p>
      {errors.linkPreviews && <p className="error" role="alert">{errors.linkPreviews}</p>}
    </section>
    <section id="account" aria-labelledby="account-settings">
      <h2 id="account-settings">Account</h2>
      <p className="account-username">Username: <strong>{user.username}</strong></p>
      <div className="account-forms">
        <form className="profile-form" onSubmit={(event) => void saveDisplayName(event)}
          onChange={() => { setProfileMessage(''); setProfileError('') }}>
          <h3>Profile</h3>
          <label>Display name<input required maxLength={80} disabled={profileBusy} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></label>
          <button type="submit" disabled={profileBusy || !displayName.trim()}>Save display name</button>
          {profileMessage && <p role="status">{profileMessage}</p>}
          {profileError && <p className="error" role="alert">{profileError}</p>}
        </form>
        <form className="password-form" onSubmit={(event) => void savePassword(event)}
          onChange={() => { setPasswordMessage(''); setPasswordError('') }}>
          <h3>Change password</h3>
          <p>Use at least 12 characters. Changing your password signs you out on other devices.</p>
          <label className="current-password">Current password<input type="password" autoComplete="current-password" required disabled={passwordBusy} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></label>
          <label>New password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} disabled={passwordBusy} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></label>
          <label>Confirm new password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} disabled={passwordBusy} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} /></label>
          <button type="submit" disabled={passwordBusy}>Change password</button>
          {passwordMessage && <p role="status">{passwordMessage}</p>}
          {passwordError && <p className="error" role="alert">{passwordError}</p>}
        </form>
      </div>
    </section>
    <section id="sessions" aria-labelledby="sessions-settings">
      <h2 id="sessions-settings">Sessions</h2>
      <p>Active sign-in sessions for this account.</p>
      {sessionsLoading && <p>Loading sessions…</p>}
      {sessionListError && <p role="alert" className="error">{sessionListError} <button type="button" disabled={sessionsBusy} onClick={() => void loadSessions()}>Retry loading sessions</button></p>}
      {sessionsMessage && <p role="status">{sessionsMessage}</p>}
      {sessionsError && <p className="error" role="alert">{sessionsError}</p>}
      {!sessionsLoading && sessions.length === 0 && !sessionListError && !sessionsError && <p>No active sessions.</p>}
      {sessions.length > 0 && <ul className="session-list">
        {sessions.map((session) => <li key={session.id} className="session-row">
          <div className="session-meta">
            <span>Created <time dateTime={session.createdAt}>{new Date(session.createdAt).toLocaleString()}</time></span>
            <span>Last used <time dateTime={session.lastUsedAt}>{new Date(session.lastUsedAt).toLocaleString()}</time></span>
            <span>Expires <time dateTime={session.expiresAt}>{new Date(session.expiresAt).toLocaleString()}</time></span>
          </div>
          {session.current ? <span className="session-current">Current session</span>
            : <button type="button" disabled={sessionsBusy || sessionsLoading || passwordBusy} onClick={() => void revokeSession(session.id)}>Revoke</button>}
        </li>)}
      </ul>}
      {otherSessionCount > 0 && <div className="session-actions">
        <button type="button" disabled={sessionsBusy || sessionsLoading || passwordBusy} onClick={() => void revokeOtherSessions()}>Sign out other sessions</button>
      </div>}
    </section>
    <section id="app-install"><h2>App</h2><p>{window.matchMedia('(display-mode: standalone)').matches ? 'Pinlea is running in its own app window.' : 'Install Pinlea to open it in its own window and use downloaded notes offline.'}</p>
      <div className="settings-actions">
        <button type="button" onClick={() => void install()}>Install Pinlea</button>
        <button type="button" onClick={() => void copyAddress()}>Copy app address</button>
      </div>
      {installMessage && <p role="status">{installMessage}</p>}
    </section>
    <section id="export"><h2>Export</h2><p>Choose portable JSON to keep notes, labels, reminders, retained history and media together. Exports support up to 2,000 notes and 250 MiB of media.</p>
      <ul className="export-formats"><li><a href={accountResourceUrl('/api/v1/export?format=json', user.id)}>Portable JSON and media</a></li><li><a href={accountResourceUrl('/api/v1/export?format=markdown', user.id)}>Markdown and media</a></li>
        <li><a href={accountResourceUrl('/api/v1/export?format=text', user.id)}>Plain text and media</a></li><li><a href={accountResourceUrl('/api/v1/export?format=html', user.id)}>HTML and media</a></li></ul>
    </section>
    <section id="import"><h2>Import</h2><p>Choose a Pinlea or Google Takeout ZIP to preview the notes before importing.</p>
      <details className="import-limits"><summary>Archive limits and retention</summary><p>Each import supports up to 2,000 notes, 250 MiB of media, 320 MiB expanded and 384 MiB compressed. Imported notes get new IDs and retain their source IDs. A failed or cancelled import retains its archive for seven days and counts toward your storage quota.</p></details>
      <label>Import type<select disabled={busy} value={kind} onChange={(event) => { setKind(event.target.value as 'openkeep' | 'takeout'); resetPreview() }}>
        <option value="openkeep">Pinlea export</option><option value="takeout">Google Takeout</option>
      </select></label>
      <label>ZIP archive<input disabled={busy} type="file" accept="application/zip,.zip" onChange={(event) => { setFile(event.target.files?.[0] ?? null); resetPreview() }} /></label>
      <button type="button" disabled={!file || busy} onClick={() => void showPreview()}>Preview import</button>
      {preview && <div className="import-preview"><h3>{preview.total} {preview.total === 1 ? 'note' : 'notes'} to import</h3>
        {preview.entries.length > 0 && <details>
          <summary>Preview note titles</summary>
          <ul>{preview.entries.slice(0, 20).map(entry => <li key={entry.externalId}>{entry.title || 'Untitled'}</li>)}</ul>
          {preview.total > 20 && <p>Showing the first 20 titles.</p>}
        </details>}
        {preview.warnings.map((warning) => <p key={warning}>{warning}</p>)}
        <button type="button" disabled={busy || !preview.canApply} onClick={() => void apply()}>{preview.warnings.length ? 'Apply with these warnings' : 'Apply import'}</button>
        {newAttemptAvailable && <><p>The previous attempt is no longer retryable. A new import keeps source provenance, so already imported notes stay deduplicated.</p><button type="button" disabled={busy || !preview.canApply} onClick={() => void apply(true)}>Start a new import</button></>}
      </div>}
      {jobsLoading && <p>Loading previous imports…</p>}
      {jobsError && <p role="alert" className="error">{jobsError} <button type="button" disabled={busy} onClick={() => void loadJobs()}>Retry loading imports</button></p>}
      {jobs.length > 0 && <label>Previous imports<select disabled={busy} value={selectedJob?.id ?? ''} onChange={(event) => {
        setSelectedJob(event.target.value ? { id: event.target.value, fromPreview: false } : null)
        setError('')
      }}><option value="">Select an import</option>{jobs.map(receipt => {
        const item = progress[receipt.id] ?? receipt
        return <option key={item.id} value={item.id}>{item.status}: {item.progress ?? '…'}/{item.total} ({item.id.slice(0, 8)})</option>
      })}</select></label>}
      {selectedJob && !job && !progressError && <p role="status">Loading import progress…</p>}
      {selectedJob && progressError && <p className="error" role="alert">{progressError} <button type="button" disabled={busy} onClick={() => setSelectedJob({ ...selectedJob })}>Retry loading progress</button></p>}
      {job && <div className="import-progress" aria-live="polite"><h3>{job.status}: {job.progress}/{job.total}</h3>
        <progress max={job.total || 1} value={job.progress} aria-label="Import progress" />
        {job.error && <p>{job.error}</p>}
        {['queued', 'running'].includes(job.status) && <button type="button" disabled={busy} onClick={() => void jobAction('cancel')}>Cancel import</button>}
        {['failed', 'cancelled'].includes(job.status) && job.retryAvailable && <button type="button" disabled={busy} onClick={() => void jobAction('retry')}>Retry import</button>}
        {job.sourceState !== 'deleted' && <><p>Source retained until {new Date(job.sourceDeleteAfter).toLocaleString()} ({job.retainedSourceBytes.toLocaleString()} bytes).</p><button type="button" disabled={busy} onClick={() => void jobAction('discard-source')}>Discard source and stop import</button></>}
        {job.report.map((entry) => <p key={entry.externalId}>{entry.title}: {entry.status}{entry.warnings.length ? ` · ${entry.warnings.join(' ')}` : ''}</p>)}
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
    <TokenSettings />
  </div>
}
