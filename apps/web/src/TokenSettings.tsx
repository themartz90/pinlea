import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { PersonalToken } from '@openkeep/contracts'
import { createTokenRequest, listTokensRequest, revokeTokenRequest } from './api'
import { registerUpdateGuard } from './updateSafety'

const availableScopes = ['notes:read', 'notes:write', 'media:read', 'media:write', 'reminders:read', 'reminders:write', 'import', 'export']

export function TokenSettings() {
  const [tokens, setTokens] = useState<PersonalToken[]>([])
  const [name, setName] = useState('Pinlea Clipper')
  const [password, setPassword] = useState('')
  const [scopes, setScopes] = useState(['notes:write', 'media:write'])
  const [secret, setSecret] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const handoff = useRef({ creating: false, secret: false })
  useEffect(() => registerUpdateGuard({ blocked: () => handoff.current.creating || handoff.current.secret }), [])

  useEffect(() => { void listTokensRequest().then((result) => setTokens(result.tokens)).catch((cause) => setError(cause instanceof Error ? cause.message : 'Tokens could not be loaded.')) }, [])

  async function create(event: FormEvent) {
    event.preventDefault()
    if (handoff.current.creating || handoff.current.secret) return
    handoff.current.creating = true
    setError('')
    try {
      const created = await createTokenRequest({ name, password, scopes })
      setTokens((current) => [created.token, ...current])
      setSecret(created.secret)
      handoff.current.secret = true
      setPassword('')
      setMessage('Copy this token now. It will not be shown again.')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The token could not be created.') }
    finally { handoff.current.creating = false }
  }

  function dismiss() { handoff.current.secret = false; setSecret(''); setMessage('Token dismissed.') }
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret)
      handoff.current.secret = false; setSecret(''); setError(''); setMessage('Token copied.')
    } catch { setError('The token could not be copied. Select and copy it before dismissing it.') }
  }

  async function revoke(token: PersonalToken) {
    if (!window.confirm(`Revoke ${token.name}? Clients using it will lose access.`)) return
    try {
      await revokeTokenRequest(token.id)
      setTokens((current) => current.filter((item) => item.id !== token.id))
      setMessage('Token revoked.')
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'The token could not be revoked.') }
  }

  return <section id="api-tokens"><h2>API tokens</h2><p>For the clipper, use only notes:write and media:write. Tokens stay in the extension’s local storage and are sent as authorization headers.</p>
    <form onSubmit={(event) => void create(event)}>
      <label>Token name<input aria-label="Token name" required value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Account password<input aria-label="Account password" required type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <fieldset><legend>Scopes</legend>{availableScopes.map((scope) => <label key={scope}><input type="checkbox" aria-label={`Scope ${scope}`} checked={scopes.includes(scope)} onChange={(event) => setScopes((current) => event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))} />{scope}</label>)}</fieldset>
      <button type="submit" disabled={!scopes.length || Boolean(secret)}>Create token</button>
    </form>
    {message && <p role="status">{message}</p>}
    {secret && <label>One-time token<textarea aria-label="One-time token" readOnly value={secret} /><button type="button" onClick={() => void copy()}>Copy token</button><button type="button" onClick={dismiss}>Dismiss token</button></label>}
    {error && <p className="error" role="alert">{error}</p>}
    {tokens.length ? <ul>{tokens.map((token) => <li key={token.id}>{token.name} · {token.scopes.join(', ')}<button type="button" onClick={() => void revoke(token)}>Revoke {token.name}</button></li>)}</ul> : <p>No active tokens.</p>}
  </section>
}
