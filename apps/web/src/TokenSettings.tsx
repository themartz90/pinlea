import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { PersonalToken } from '@openkeep/contracts'
import { createTokenRequest, listTokensRequest, revokeTokenRequest } from './api'
import { registerUpdateGuard } from './updateSafety'
import { useSettingsList } from './useSettingsList'

const tokenList = async () => (await listTokensRequest()).tokens
const availableScopes = ['notes:read', 'notes:write', 'media:read', 'media:write', 'reminders:read', 'reminders:write', 'import', 'export']

export function TokenSettings() {
  const { items: tokens, setItems: setTokens, error: listError, refresh, loading } = useSettingsList(tokenList)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('Pinlea Clipper')
  const [password, setPassword] = useState('')
  const [scopes, setScopes] = useState(['notes:write', 'media:write'])
  const [issued, setIssued] = useState<{ id: string; secret: string } | null>(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const handoff = useRef({ creating: false, secret: false })
  useEffect(() => registerUpdateGuard({ blocked: () => handoff.current.creating || handoff.current.secret }), [])

  async function create(event: FormEvent) {
    event.preventDefault()
    if (busy || loading || handoff.current.creating || handoff.current.secret) return
    handoff.current.creating = true
    setBusy(true)
    setMessage('')
    setError('')
    try {
      const created = await createTokenRequest({ name, password, scopes })
      setTokens((current) => [created.token, ...current])
      setIssued({ id: created.token.id, secret: created.secret })
      handoff.current.secret = true
      setPassword('')
      setMessage('Copy this token now. It will not be shown again.')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The token could not be created.') }
    finally { handoff.current.creating = false; setBusy(false) }
  }

  function dismiss(message: string) {
    handoff.current.secret = false
    setIssued(null)
    setError('')
    setMessage(message)
  }
  async function copy() {
    if (!issued || busy) return
    setBusy(true)
    try {
      await navigator.clipboard.writeText(issued.secret)
      dismiss('Token copied.')
    } catch { setError('The token could not be copied. Select and copy it before dismissing it.') }
    finally { setBusy(false) }
  }

  async function revoke(token: PersonalToken) {
    if (busy || loading || !window.confirm(`Revoke ${token.name}? Clients using it will lose access.`)) return
    setBusy(true)
    setError('')
    try {
      await revokeTokenRequest(token.id)
      setTokens((current) => current.filter((item) => item.id !== token.id))
      if (issued?.id === token.id) dismiss('Token revoked.')
      else setMessage('Token revoked.')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The token could not be revoked.') }
    finally { setBusy(false) }
  }

  return <section id="api-tokens"><h2>API tokens</h2><p>For the clipper, use only notes:write and media:write. Tokens stay in the extension’s local storage and are sent as authorization headers.</p>
    <form onSubmit={(event) => void create(event)}>
      <label>Token name<input aria-label="Token name" required disabled={busy} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Account password<input aria-label="Account password" required disabled={busy} autoComplete="current-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <fieldset disabled={busy}><legend>Scopes</legend>{availableScopes.map((scope) => <label key={scope}><input type="checkbox" aria-label={`Scope ${scope}`} checked={scopes.includes(scope)} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))} />{scope}</label>)}</fieldset>
      <button type="submit" disabled={busy || loading || !scopes.length || !name.trim() || Boolean(issued)}>Create token</button>
    </form>
    {message && <p role="status">{message}</p>}
    {issued && <>
      <label>One-time token<textarea readOnly value={issued.secret} /></label>
      <div className="settings-actions">
        <button type="button" disabled={busy} onClick={() => void copy()}>Copy token</button>
        <button type="button" disabled={busy} onClick={() => dismiss('Token dismissed.')}>Dismiss token</button>
      </div>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    {loading && <p>Loading tokens…</p>}
    {listError && <p role="alert" className="error">{listError} <button type="button" disabled={busy} onClick={() => void refresh()}>Retry loading tokens</button></p>}
    {!loading && !listError && !tokens.length && <p>No active tokens.</p>}
    {tokens.length > 0 && <ul className="token-list">{tokens.map(token => <li key={token.id}>
      <div><strong>{token.name}</strong><p>{token.scopes.join(', ')}</p></div>
      <button type="button" disabled={busy || loading} aria-label={`Revoke ${token.name}`} onClick={() => void revoke(token)}>Revoke</button>
    </li>)}</ul>}
  </section>
}
