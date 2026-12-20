import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { Session, User } from '@openkeep/contracts'
import { api, ApiError, changePasswordRequest, listSessionsRequest, revokeSessionRequest, updatePreferences, updateProfileRequest } from './api'
import { TokenSettings } from './TokenSettings'
import { accountResourceUrl, currentAccountBinding } from './identity'
import { clearInstallPrompt, getInstallPrompt, subscribeInstallPrompt, type InstallPromptEvent } from './pwaInstall'
import './workspace-pages.css'

type Preview = { kind: 'openkeep' | 'takeout'; total: number; epoch: string | number; digest: string; canApply: boolean; entries: Array<{ externalId: string; title: string }>; warnings: string[] }
type ImportProgress = { id: string; status: string; progress: number; total: number; error: string | null; sourceState: string; retryAvailable: boolean; sourceDeleteAfter: string; retainedSourceBytes: number; report: Array<{ externalId: string; title: string; status: string; noteId?: string; warnings: string[] }> }

export function SettingsPanel({ user, onUserChange }: { user: User; onUserChange: (user: User) => void }) {
  const [previewChoice, setPreviewChoice] = useState<boolean | null>(null)
  const [previewsBusy, setPreviewsBusy] = useState(false)
  const [kind, setKind] = useState<'openkeep' | 'takeout'>('openkeep')
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [job, setJob] = useState<ImportProgress | null>(null)
  const [jobs, setJobs] = useState<ImportProgress[]>([])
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
  const [sessions, setSessions] = useState<Session[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(true)
  const [sessionsBusy, setSessionsBusy] = useState(false)
  const [sessionsMessage, setSessionsMessage] = useState('')
  const [sessionsError, setSessionsError] = useState('')

  useEffect(() => { setDisplayName(user.displayName) }, [user.displayName])

  const loadSessions = useCallback(async () => {
    setSessionsError('')
    try {
      const result = await listSessionsRequest()
      setSessions(result.sessions)
    } catch (cause) {
      setSessionsError(cause instanceof Error ? cause.message : 'Sessions could not be loaded.')
    } finally {
      setSessionsLoading(false)
    }
  }, [])

  useEffect(() => { void loadSessions() }, [loadSessions])

  useEffect(() => {
    void api<{ imports: ImportProgress[] }>('/api/v1/imports').then((result) => setJobs(result.imports)).catch((cause) => setError(cause instanceof Error ? cause.message : 'Previous imports could not be loaded.'))
  }, [])

  useEffect(() => {
    if (job) setJobs((previous) => previous.map((item) => item.id === job.id ? job : item))
  }, [job])

  useEffect(() => subscribeInstallPrompt(setInstallPrompt), [])

  useEffect(() => {
    if (!job || busy || !['queued', 'running'].includes(job.status)) return
    let active = true
    const timer = setTimeout(() => {
      void api<ImportProgress>(`/api/v1/imports/${job.id}`).then(result => { if (active) setJob(result) }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : 'Import progress could not be loaded.') })
    }, 1000)
    return () => { active = false; clearTimeout(timer) }
  }, [job, busy])

  async function showPreview() {
    if (!file) return
    setBusy(true)
    setError('')
    try {
      setPreview(await api<Preview>(`/api/v1/imports/preview?kind=${kind}`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: file }))
      setJob(null)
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
      const started = await api<{ id: string }>(`/api/v1/imports?kind=${kind}&acceptWarnings=true`, { method: 'POST', headers: { 'content-type': 'application/zip', 'idempotency-key': operationId, 'sync-epoch': String(preview.epoch) }, body: file })
      const current = await api<ImportProgress>(`/api/v1/imports/${started.id}`)
      setJob(current)
      setNewAttemptAvailable(current.sourceState === 'deleted' && current.status !== 'succeeded')
      setJobs((await api<{ imports: ImportProgress[] }>('/api/v1/imports')).imports)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The import could not be started.')
      if (cause instanceof ApiError && ['OPERATION_RECONCILIATION_REQUIRED', 'IMPORT_SOURCE_EXPIRED'].includes(cause.code)) setNewAttemptAvailable(true)
    }
    finally { setBusy(false) }
  }

  async function install() {
    if (!installPrompt) {
      setInstallMessage('Use your browser’s install or Add to Home Screen command. The app works at its normal address too.')
      return
    }
    await installPrompt.prompt()
    const choice = await installPrompt.userChoice
    setInstallMessage(choice.outcome === 'accepted' ? 'Pinlea was installed.' : 'Installation was dismissed.')
    clearInstallPrompt()
  }

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setInstallMessage('The app address was copied.')
    } catch { setInstallMessage('Copy the app address from the address bar.') }
  }

  async function jobAction(action: 'cancel' | 'retry' | 'discard-source') {
    if (!job) return
    setBusy(true)
    setError('')
    try {
      await api(`/api/v1/imports/${job.id}/${action}`, { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() } })
      setJob(await api<ImportProgress>(`/api/v1/imports/${job.id}`))
      setJobs((await api<{ imports: ImportProgress[] }>('/api/v1/imports')).imports)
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
      const result = await changePasswordRequest(currentPassword, newPassword)
      onUserChange(result.user)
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
    <section aria-labelledby="link-preview-settings"><h2 id="link-preview-settings">Link previews</h2>
      <label className="settings-checkbox"><input type="checkbox" checked={previewChoice ?? user.preferences.linkPreviews === true} disabled={previewsBusy} onChange={event => {
        const enabled = event.target.checked; setPreviewChoice(enabled); setPreviewsBusy(true)
        void updatePreferences(user, { ...user.preferences, linkPreviews: enabled }).then(result => onUserChange(result.user)).catch(cause => setError(cause instanceof Error ? cause.message : 'The preview setting could not be saved.')).finally(() => { setPreviewsBusy(false); setPreviewChoice(null) })
      }} />Load previews for notes with web links</label>
      <p>When enabled, opening the board lets your server contact linked websites for titles and images. Previews are stored on your server. Turning this off deletes the current preview cache.</p>
    </section>
    <nav className="settings-links" aria-label="Settings sections"><a href="#account">Account</a><a href="#sessions">Sessions</a><a href="#app-install">App</a><a href="#export">Export</a><a href="#import">Import</a><a href="#api-tokens">API tokens</a></nav>
    <section id="account" aria-labelledby="account-settings">
      <h2 id="account-settings">Account</h2>
      <p className="account-username">Username: <strong>{user.username}</strong></p>
      <div className="account-forms">
        <form onSubmit={(event) => void saveDisplayName(event)}>
          <h3>Profile</h3>
          <label>Display name<input required maxLength={80} disabled={profileBusy} value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></label>
          <button type="submit" disabled={profileBusy || !displayName.trim()}>Save display name</button>
          {profileMessage && <p role="status">{profileMessage}</p>}
          {profileError && <p className="error" role="alert">{profileError}</p>}
        </form>
        <form onSubmit={(event) => void savePassword(event)}>
          <h3>Change password</h3>
          <label>Current password<input type="password" autoComplete="current-password" required disabled={passwordBusy} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} /></label>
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
      {sessionsMessage && <p role="status">{sessionsMessage}</p>}
      {sessionsError && <p className="error" role="alert">{sessionsError}</p>}
      {!sessionsLoading && sessions.length === 0 && !sessionsError && <p>No active sessions.</p>}
      {sessions.length > 0 && <ul className="session-list">
        {sessions.map((session) => <li key={session.id} className="session-row">
          <div className="session-meta">
            {session.current && <span className="session-current">Current session</span>}
            <span>Created {new Date(session.createdAt).toLocaleString()}</span>
            <span>Last used {new Date(session.lastUsedAt).toLocaleString()}</span>
            <span>Expires {new Date(session.expiresAt).toLocaleString()}</span>
          </div>
          {!session.current && <button type="button" disabled={sessionsBusy} onClick={() => void revokeSession(session.id)}>Revoke</button>}
        </li>)}
      </ul>}
      {otherSessionCount > 0 && <div className="session-actions">
        <button type="button" disabled={sessionsBusy} onClick={() => void revokeOtherSessions()}>Sign out other sessions</button>
      </div>}
    </section>
    <section id="app-install"><h2>App</h2><p>{window.matchMedia('(display-mode: standalone)').matches ? 'Pinlea is running in its own app window.' : 'Install Pinlea to open it in its own window and use downloaded notes offline.'}</p>
      <button type="button" onClick={() => void install()}>Install Pinlea</button>
      <button type="button" onClick={() => void copyAddress()}>Copy app address</button>
      {installMessage && <p role="status">{installMessage}</p>}
    </section>
    <section id="export"><h2>Export</h2><p>Choose portable JSON to keep notes, labels, reminders, retained history and media together. Exports support up to 2,000 notes and 250 MiB of media.</p>
      <ul className="export-formats"><li><a href={accountResourceUrl('/api/v1/export?format=json', user.id)}>Portable JSON and media</a></li><li><a href={accountResourceUrl('/api/v1/export?format=markdown', user.id)}>Markdown and media</a></li>
        <li><a href={accountResourceUrl('/api/v1/export?format=text', user.id)}>Plain text and media</a></li><li><a href={accountResourceUrl('/api/v1/export?format=html', user.id)}>HTML and media</a></li></ul>
    </section>
    <section id="import"><h2>Import</h2><p>Choose a Pinlea or Google Takeout ZIP to preview the notes before importing.</p>
      <details className="import-limits"><summary>Archive limits and retention</summary><p>Each import supports up to 2,000 notes, 250 MiB of media, 320 MiB expanded and 384 MiB compressed. Imported notes get new IDs and retain their source IDs. A failed or cancelled import retains its archive for seven days and counts toward your storage quota.</p></details>
      <label>Import type<select disabled={busy} value={kind} onChange={(event) => { setKind(event.target.value as 'openkeep' | 'takeout'); setPreview(null); setJob(null) }}>
        <option value="openkeep">Pinlea export</option><option value="takeout">Google Takeout</option>
      </select></label>
      <label>ZIP archive<input disabled={busy} type="file" accept="application/zip,.zip" onChange={(event) => { setFile(event.target.files?.[0] ?? null); setPreview(null); setJob(null) }} /></label>
      <button type="button" disabled={!file || busy} onClick={() => void showPreview()}>Preview import</button>
      {preview && <div className="import-preview"><h3>{preview.total} notes to import</h3>
        {preview.warnings.map((warning) => <p key={warning}>{warning}</p>)}
        <button type="button" disabled={busy || !preview.canApply} onClick={() => void apply()}>{preview.warnings.length ? 'Apply with these warnings' : 'Apply import'}</button>
        {newAttemptAvailable && <><p>The previous attempt is no longer retryable. A new import keeps source provenance, so already imported notes stay deduplicated.</p><button type="button" disabled={busy || !preview.canApply} onClick={() => void apply(true)}>Start a new import</button></>}
      </div>}
      {jobs.length > 0 && <label>Previous imports<select disabled={busy} value={job?.id ?? ''} onChange={(event) => setJob(jobs.find((item) => item.id === event.target.value) ?? null)}><option value="">Select an import</option>{jobs.map((item) => <option key={item.id} value={item.id}>{item.status}: {item.progress}/{item.total} ({item.id.slice(0, 8)})</option>)}</select></label>}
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
