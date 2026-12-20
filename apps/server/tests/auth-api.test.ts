import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { sql } from 'kysely'
import { createAccount, resetPassword } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { createTestDatabase } from '@openkeep/db/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const origin = 'http://127.0.0.1:3000'
const password = 'correct-horse-battery-staple'
let database: Awaited<ReturnType<typeof createTestDatabase>>
let app: FastifyInstance

const config: ServerConfig = {
  port: 3000,
  host: '127.0.0.1',
  baseUrl: origin,
  databaseUrl: 'not-used-by-inject',
  cookieSecure: false,
  tokenSecret: 'synthetic-token-secret-for-tests',
  trustProxy: false,
  loginRateLimit: 5,
  trashRetentionDays: 7,
  mediaRoot: 'data/test-media',
  staticRoot: null
}

beforeAll(async () => {
  database = await createTestDatabase()
})

beforeEach(async () => {
  await sql`TRUNCATE users CASCADE`.execute(database.db)
  app = await buildApp({ db: database.db, config })
  await app.ready()
})

afterEach(async () => {
  await app.close()
})

afterAll(async () => {
  await database.stop()
})

async function setupOwner() {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/auth/setup',
    headers: { origin },
    payload: { username: 'martin', displayName: 'Martin', password }
  })
  expect(response.statusCode).toBe(201)
  return { cookie: cookieFrom(response), user: response.json().user }
}

function cookieFrom(response: Awaited<ReturnType<FastifyInstance['inject']>>) {
  const header = response.headers['set-cookie']
  expect(header).toBeDefined()
  return (Array.isArray(header) ? header[0] : header)!.split(';')[0]!
}

async function login(username = 'martin') {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/auth/login', headers: { origin },
    payload: { username, password }
  })
  expect(response.statusCode).toBe(200)
  return cookieFrom(response)
}

async function createToken(cookie: string, operationId = 'token-operation-1', scopes = ['notes:read']) {
  return app.inject({
    method: 'POST', url: '/api/v1/tokens',
    headers: { cookie, origin, 'idempotency-key': operationId },
    payload: { name: 'Test integration', password, scopes, expiresAt: null }
  })
}

describe('first-run setup and validation', () => {
  it('allows one owner setup and keeps registration closed', async () => {
    const { user } = await setupOwner()
    expect(user).toMatchObject({ username: 'martin', isOwner: true })
    const second = await app.inject({
      method: 'POST', url: '/api/v1/auth/setup', headers: { origin },
      payload: { username: 'other', displayName: 'Other', password }
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().code).toBe('SETUP_COMPLETE')
    expect(second.body).not.toContain(password)
  })

  it('rejects malformed requests and wrong or missing origins', async () => {
    const malformed = await app.inject({
      method: 'POST', url: '/api/v1/auth/setup', headers: { origin },
      payload: { username: 'x', displayName: 'X', password: 'short' }
    })
    expect(malformed.statusCode).toBe(400)
    expect(malformed.json().code).toBe('INVALID_REQUEST')

    for (const headers of [{}, { origin: 'https://attacker.example' }]) {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/auth/setup', headers,
        payload: { username: 'martin', displayName: 'Martin', password }
      })
      expect(response.statusCode).toBe(403)
      expect(response.json().code).toBe('ORIGIN_REJECTED')
    }
  })

  it('publishes an OpenAPI document from the registered schemas', async () => {
    const document = app.swagger() as { paths: Record<string, unknown> }
    expect(document.paths).toHaveProperty('/api/v1/auth/login')
    expect(document.paths).toHaveProperty('/api/v1/tokens')
    expect(document.paths).toHaveProperty('/api/v1/notes')
  })
})

describe('browser sessions', () => {
  it('rotates, revokes, expires, and logs out sessions', async () => {
    const { cookie: first } = await setupOwner()
    const second = await login()
    const rotated = await app.inject({
      method: 'POST', url: '/api/v1/auth/rotate', headers: { origin, cookie: first }
    })
    expect(rotated.statusCode).toBe(200)
    const current = cookieFrom(rotated)
    expect(current).not.toBe(first)
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: first } })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: current } })).statusCode).toBe(200)

    const list = await app.inject({ url: '/api/v1/sessions', headers: { cookie: current } })
    expect(list.statusCode).toBe(200)
    const other = list.json().sessions.find((session: { current: boolean }) => !session.current)
    const revoked = await app.inject({
      method: 'DELETE', url: `/api/v1/sessions/${other.id}`, headers: { origin, cookie: current }
    })
    expect(revoked.statusCode).toBe(204)
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: second } })).statusCode).toBe(401)

    const raw = current.split('=')[1]!
    const hash = createHash('sha256').update(raw).digest('hex')
    await database.db.updateTable('sessions').set({ expires_at: new Date(Date.now() - 1000) })
      .where('id_hash', '=', hash).execute()
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: current } })).statusCode).toBe(401)

    const loggedIn = await login()
    expect((await app.inject({
      method: 'POST', url: '/api/v1/auth/logout', headers: { origin, cookie: loggedIn }
    })).statusCode).toBe(204)
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: loggedIn } })).statusCode).toBe(401)
  })

  it('does not reveal or revoke another account session by ID', async () => {
    const { cookie } = await setupOwner()
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const otherCookie = await login('other')
    const otherList = await app.inject({ url: '/api/v1/sessions', headers: { cookie: otherCookie } })
    const foreignId = otherList.json().sessions[0].id
    const response = await app.inject({
      method: 'DELETE', url: `/api/v1/sessions/${foreignId}`, headers: { origin, cookie }
    })
    expect(response.statusCode).toBe(404)
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: otherCookie } })).statusCode).toBe(200)
  })
})

describe('personal API tokens', () => {
  it('deduplicates creation without storing the secret and rejects changed reuse', async () => {
    const { cookie } = await setupOwner()
    const created = await createToken(cookie)
    expect(created.statusCode).toBe(201)
    expect(created.json().secret).toMatch(/^ok_[a-f0-9]{32}_/)
    const retry = await createToken(cookie)
    expect(retry.json()).toEqual(created.json())
    expect(await database.db.selectFrom('tokens').selectAll().execute()).toHaveLength(1)
    const stored = await database.db.selectFrom('tokens').selectAll().executeTakeFirstOrThrow()
    expect(JSON.stringify(stored)).not.toContain(created.json().secret)
    const receipts = await database.db.selectFrom('operation_receipts').selectAll().execute()
    expect(JSON.stringify(receipts)).not.toContain(created.json().secret)

    const changed = await app.inject({
      method: 'POST', url: '/api/v1/tokens',
      headers: { cookie, origin, 'idempotency-key': 'token-operation-1' },
      payload: { name: 'Changed', password, scopes: ['notes:read'], expiresAt: null }
    })
    expect(changed.statusCode).toBe(409)
    expect(changed.json().code).toBe('OPERATION_CONFLICT')
  })

  it('records last use only for the token that authenticated the request', async () => {
    const { cookie } = await setupOwner()
    const used = await createToken(cookie, 'last-used-operation')
    const unused = await createToken(cookie, 'not-used-operation')
    const response = await app.inject({ url: '/api/v1/me', headers: { authorization: `Bearer ${used.json().secret}` } })
    expect(response.statusCode).toBe(200)
    const listed = await app.inject({ url: '/api/v1/tokens', headers: { cookie } })
    const tokens = listed.json().tokens
    expect(tokens.find((token: { id: string }) => token.id === used.json().token.id).lastUsedAt).not.toBeNull()
    expect(tokens.find((token: { id: string }) => token.id === unused.json().token.id).lastUsedAt).toBeNull()
  })

  it('enforces scope, expiry, revocation, and account isolation', async () => {
    const { cookie } = await setupOwner()
    await createAccount(database.db, { username: 'other', displayName: 'Other', password })
    const otherCookie = await login('other')
    const created = await createToken(cookie, 'scope-operation', ['media:read'])
    const authorization = `Bearer ${created.json().secret}`
    expect((await app.inject({ url: '/api/v1/notes', headers: { authorization } })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/tokens', headers: { authorization } })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/me', headers: { authorization } })).statusCode).toBe(200)

    const foreign = await app.inject({
      method: 'DELETE', url: `/api/v1/tokens/${created.json().token.id}`,
      headers: { origin, cookie: otherCookie, 'idempotency-key': 'foreign-revoke' }
    })
    expect(foreign.statusCode).toBe(404)

    const notesToken = await createToken(cookie, 'notes-operation', ['notes:read'])
    const notesAuthorization = `Bearer ${notesToken.json().secret}`
    expect((await app.inject({ url: '/api/v1/notes', headers: { authorization: notesAuthorization } })).statusCode).toBe(200)

    await database.db.updateTable('tokens').set({ expires_at: new Date(Date.now() - 1000) })
      .where('id', '=', created.json().token.id).execute()
    expect((await app.inject({ url: '/api/v1/me', headers: { authorization } })).statusCode).toBe(401)

    const revoked = await app.inject({
      method: 'DELETE', url: `/api/v1/tokens/${notesToken.json().token.id}`,
      headers: { origin, cookie, 'idempotency-key': 'revoke-operation' }
    })
    expect(revoked.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/v1/me', headers: { authorization: notesAuthorization } })).statusCode).toBe(401)
  })
})

describe('account preferences', () => {
  it('requires a revision and atomically stores one receipt and event', async () => {
    const { cookie, user } = await setupOwner()
    expect(user.preferences.sort).toBe('manual')
    const payload = { theme: 'dark', layout: 'grid', density: 'compact', sort: 'modified' }
    const missing = await app.inject({
      method: 'PATCH', url: '/api/v1/me/preferences',
      headers: { origin, cookie, 'idempotency-key': 'preferences-missing' }, payload
    })
    expect(missing.statusCode).toBe(428)

    const updated = await app.inject({
      method: 'PATCH', url: '/api/v1/me/preferences',
      headers: { origin, cookie, 'idempotency-key': 'preferences-operation', 'if-match': '"1"' }, payload
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ cursor: 1, epoch: 1, user: { preferences: payload, preferencesRevision: 2 } })
    const retry = await app.inject({
      method: 'PATCH', url: '/api/v1/me/preferences',
      headers: { origin, cookie, 'idempotency-key': 'preferences-operation', 'if-match': '"1"' }, payload
    })
    expect(retry.json()).toEqual(updated.json())
    expect(await database.db.selectFrom('events').selectAll().execute()).toHaveLength(1)

    const stale = await app.inject({
      method: 'PATCH', url: '/api/v1/me/preferences',
      headers: { origin, cookie, 'idempotency-key': 'preferences-stale', 'if-match': '"1"' }, payload
    })
    expect(stale.statusCode).toBe(412)
    expect(stale.json().code).toBe('STALE_REVISION')
  })
})


describe('credential race and request hardening', () => {
  it('allows only one replacement when one session rotates concurrently', async () => {
    const { cookie } = await setupOwner()
    const results = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/auth/rotate', headers: { origin, cookie } }),
      app.inject({ method: 'POST', url: '/api/v1/auth/rotate', headers: { origin, cookie } })
    ])
    expect(results.map((response) => response.statusCode).sort()).toEqual([200, 401])
    const active = await database.db.selectFrom('sessions').selectAll()
      .where('revoked_at', 'is', null).execute()
    expect(active).toHaveLength(1)
  })

  it('does not leave credentials valid when issuance races password reset', async () => {
    const { cookie } = await setupOwner()
    await createToken(cookie)
    const results = await Promise.allSettled([
      app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: 'martin', password } }),
      createToken(cookie, 'reset-race-operation'),
      resetPassword(database.db, 'martin', 'a-new-synthetic-password')
    ])
    expect(results[2].status).toBe('fulfilled')
    const sessions = await database.db.selectFrom('sessions').selectAll().execute()
    const tokens = await database.db.selectFrom('tokens').selectAll().execute()
    expect(sessions.every((session) => session.revoked_at !== null)).toBe(true)
    expect(tokens.every((token) => token.revoked_at !== null)).toBe(true)
  })

  it('does not leave a rotated session valid after a racing password reset', async () => {
    const { cookie } = await setupOwner()
    const results = await Promise.allSettled([
      app.inject({ method: 'POST', url: '/api/v1/auth/rotate', headers: { origin, cookie } }),
      resetPassword(database.db, 'martin', 'a-new-synthetic-password')
    ])
    expect(results[1].status).toBe('fulfilled')
    const sessions = await database.db.selectFrom('sessions').selectAll().execute()
    expect(sessions.length).toBeGreaterThan(0)
    expect(sessions.every((session) => session.revoked_at !== null)).toBe(true)
  })

  it('validates accounts created through the local CLI service', async () => {
    await expect(createAccount(database.db, {
      username: 'bad user', displayName: 'Bad', password: 'short'
    })).rejects.toMatchObject({ code: 'INVALID_ACCOUNT' })
    expect(await database.db.selectFrom('users').selectAll().execute()).toHaveLength(0)
  })

  it('maps malformed JSON, oversized bodies, and wrong media types to client errors', async () => {
    const malformed = await app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      headers: { origin, 'content-type': 'application/json' }, payload: '{broken'
    })
    expect(malformed.statusCode).toBe(400)
    expect(malformed.json()).toMatchObject({ code: 'INVALID_REQUEST', retryable: false })

    const oversized = await app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      headers: { origin, 'content-type': 'application/json' },
      payload: `{"username":"${'a'.repeat(1_048_600)}"}`
    })
    expect(oversized.statusCode).toBe(413)
    expect(oversized.json().code).toBe('PAYLOAD_TOO_LARGE')

    const wrongType = await app.inject({
      method: 'POST', url: '/api/v1/auth/login', headers: { origin, 'content-type': 'text/plain' }, payload: 'text'
    })
    expect(wrongType.statusCode).toBe(415)
    expect(wrongType.json().code).toBe('UNSUPPORTED_MEDIA_TYPE')
  })

  it('throttles repeated password attempts', async () => {
    await setupOwner()
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/auth/login', headers: { origin },
        payload: { username: 'martin', password: 'incorrect-password' }
      })
      expect(response.statusCode).toBe(401)
    }
    const limited = await app.inject({
      method: 'POST', url: '/api/v1/auth/login', headers: { origin },
      payload: { username: 'martin', password: 'incorrect-password' }
    })
    expect(limited.statusCode).toBe(429)
    expect(limited.json()).toMatchObject({ code: 'RATE_LIMITED', retryable: true })
  })

  it('accepts POST /share without an Origin header and preserves $-patterns safely', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'openkeep-share-test-'))
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html><html><head><title>OpenKeep</title></head><body><div id="root"></div></body></html>')
    const shareApp = await buildApp({ db: database.db, config: { ...config, staticRoot } })
    try {
      const boundary = '----openkeep-share-boundary'
      const body = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="title"',
        '',
        'Price $$100 $& $` $\' </script>',
        `--${boundary}`,
        'Content-Disposition: form-data; name="text"',
        '',
        'Body with $` and $$ markers',
        `--${boundary}--`,
        ''
      ].join('\r\n')
      const response = await shareApp.inject({
        method: 'POST',
        url: '/share',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body
      })
      expect(response.statusCode).toBe(200)
      expect(response.headers['cache-control']).toBe('no-store')
      expect(response.headers['x-content-type-options']).toBe('nosniff')
      const match = /<script type="application\/json" id="openkeep-share-data">([\s\S]*?)<\/script>/.exec(response.body)
      expect(match).not.toBeNull()
      expect(JSON.parse(match![1]!)).toEqual({
        title: "Price $$100 $& $` $' </script>",
        text: 'Body with $` and $$ markers'
      })
      expect(response.body.match(/<title>OpenKeep<\/title>/g)).toHaveLength(1)
    } finally {
      await shareApp.close()
      await rm(staticRoot, { recursive: true, force: true })
    }
  })

  it('supports configurable sessionDays and slides active sessions without reviving logout or expired sessions', async () => {
    const dayMs = 24 * 60 * 60 * 1000
    const longApp = await buildApp({ db: database.db, config: { ...config, sessionDays: 90 } })
    try {
      const setup = await longApp.inject({
        method: 'POST', url: '/api/v1/auth/setup', headers: { origin },
        payload: { username: 'martin', displayName: 'Martin', password }
      })
      expect(setup.statusCode).toBe(201)
      const cookie = String(setup.headers['set-cookie']).split(';')[0]!
      const initial = await database.db.selectFrom('sessions').selectAll().executeTakeFirstOrThrow()
      expect(initial.expires_at.getTime() - Date.now()).toBeGreaterThan(89 * dayMs)
      expect(initial.expires_at.getTime() - Date.now()).toBeLessThanOrEqual(90 * dayMs + 5000)

      // Fresh session should not re-issue Set-Cookie on every request
      const freshMe = await longApp.inject({ url: '/api/v1/me', headers: { cookie } })
      expect(freshMe.statusCode).toBe(200)
      expect(freshMe.headers['set-cookie']).toBeUndefined()

      // Age the session past the 24h renewal threshold (still active) -> slides expiry + re-issues cookie
      const agedExpiry = new Date(Date.now() + 85 * dayMs)
      await database.db.updateTable('sessions').set({ expires_at: agedExpiry }).where('id_hash', '=', initial.id_hash).execute()
      const renewedMe = await longApp.inject({ url: '/api/v1/me', headers: { cookie } })
      expect(renewedMe.statusCode).toBe(200)
      expect(String(renewedMe.headers['set-cookie'])).toContain(`${cookie};`)
      const afterRenew = await database.db.selectFrom('sessions').selectAll().where('id_hash', '=', initial.id_hash).executeTakeFirstOrThrow()
      expect(afterRenew.expires_at.getTime()).toBeGreaterThan(agedExpiry.getTime() + 4 * dayMs)

      // Logout on an aged session must still clear the cookie instead of renewing it
      await database.db.updateTable('sessions').set({ expires_at: agedExpiry }).where('id_hash', '=', initial.id_hash).execute()
      const logout = await longApp.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { origin, cookie } })
      expect(logout.statusCode).toBe(204)
      expect(String(logout.headers['set-cookie'])).toContain('openkeep_session=;')
      const afterLogout = await database.db.selectFrom('sessions').selectAll().where('id_hash', '=', initial.id_hash).executeTakeFirstOrThrow()
      expect(afterLogout.revoked_at).not.toBeNull()

      // Revoked session is rejected and never renewed
      const afterRevoke = await longApp.inject({ url: '/api/v1/me', headers: { cookie } })
      expect(afterRevoke.statusCode).toBe(401)
      expect(afterRevoke.headers['set-cookie']).toBeUndefined()

      // Expired session is rejected and never renewed
      const login = await longApp.inject({
        method: 'POST', url: '/api/v1/auth/login', headers: { origin },
        payload: { username: 'martin', password }
      })
      expect(login.statusCode).toBe(200)
      const secondCookie = String(login.headers['set-cookie']).split(';')[0]!
      await database.db.updateTable('sessions').set({ expires_at: new Date(Date.now() - 1000) }).where('revoked_at', 'is', null).execute()
      const expired = await longApp.inject({ url: '/api/v1/me', headers: { cookie: secondCookie } })
      expect(expired.statusCode).toBe(401)
      expect(expired.headers['set-cookie']).toBeUndefined()
    } finally {
      await longApp.close()
    }
  })
})
