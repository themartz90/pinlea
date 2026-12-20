import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import type { PersonalToken, TokenScope, User } from '@openkeep/contracts'
import { toUser } from './accounts'
import type { ServerConfig } from './config'
import { Problem } from './problem'

declare module 'fastify' {
  interface FastifyRequest {
    openkeepAccountId: string | null
    openkeepRenewedSession: { raw: string; expiresAt: Date } | null
  }
  interface FastifyInstance {
    openkeepSessionDays: number
  }
}

export const sessionCookie = 'openkeep_session'
export const defaultSessionDays = 30
const dayMs = 24 * 60 * 60 * 1000
const activityIntervalMs = 5 * 60 * 1000

function sessionLifetimeMs(sessionDays?: number) {
  return (sessionDays ?? defaultSessionDays) * dayMs
}

export type Actor = {
  user: User
  passwordHash: string
  scopes: TokenScope[] | null
  sessionHash: string | null
  tokenId: string | null
}

function hashSecret(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function hashesEqual(left: string, right: string) {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function newSessionToken() {
  return randomBytes(32).toString('base64url')
}

export async function createSession(db: Kysely<Database>, userId: string, sessionDays = defaultSessionDays) {
  const raw = newSessionToken()
  const idHash = hashSecret(raw)
  const expiresAt = new Date(Date.now() + sessionLifetimeMs(sessionDays))
  const session = await db.insertInto('sessions').values({
    id_hash: idHash,
    user_id: userId,
    expires_at: expiresAt
  }).returningAll().executeTakeFirstOrThrow()
  return { raw, session }
}

export function setSessionCookie(reply: FastifyReply, raw: string, config: ServerConfig, expiresAt: Date) {
  reply.request.openkeepRenewedSession = null
  reply.setCookie(sessionCookie, raw, {
    path: '/',
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    expires: expiresAt
  })
}

export function clearSessionCookie(reply: FastifyReply, config: ServerConfig) {
  reply.request.openkeepRenewedSession = null
  reply.clearCookie(sessionCookie, {
    path: '/',
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict'
  })
}

async function actorFromSession(db: Kysely<Database>, raw: string, request: FastifyRequest): Promise<Actor | null> {
  const idHash = hashSecret(raw)
  const row = await db.selectFrom('sessions').innerJoin('users', 'users.id', 'sessions.user_id')
    .selectAll('users')
    .select(['sessions.id_hash', 'sessions.expires_at', 'sessions.revoked_at', 'sessions.last_used_at'])
    .where('sessions.id_hash', '=', idHash)
    .executeTakeFirst()
  if (!row) return null
  const now = new Date()
  if (row.revoked_at || row.expires_at <= now) return null
  const lifetimeMs = sessionLifetimeMs(request.server?.openkeepSessionDays)
  const renewThresholdMs = Math.min(dayMs, Math.floor(lifetimeMs / 2))
  const nextExpiresAt = new Date(now.getTime() + lifetimeMs)
  if (row.expires_at.getTime() <= nextExpiresAt.getTime() - renewThresholdMs) {
    const renewed = await db.updateTable('sessions')
      .set({ last_used_at: now, expires_at: nextExpiresAt })
      .where('id_hash', '=', idHash)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .returning('expires_at')
      .executeTakeFirst()
    if (!renewed) return null
    request.openkeepRenewedSession = { raw, expiresAt: renewed.expires_at }
  } else if (row.last_used_at < new Date(now.getTime() - activityIntervalMs)) {
    await db.updateTable('sessions').set({ last_used_at: now })
      .where('id_hash', '=', idHash).where('last_used_at', '<', new Date(now.getTime() - activityIntervalMs)).execute()
  }
  return { user: toUser(row), passwordHash: row.password_hash, scopes: null, sessionHash: idHash, tokenId: null }
}

function parseBearer(request: FastifyRequest) {
  const authorization = request.headers.authorization
  if (!authorization) return null
  if (!authorization.startsWith('Bearer ')) {
    throw new Problem(401, 'INVALID_AUTHORIZATION', 'Use a Bearer personal access token.')
  }
  const match = /^ok_([a-f0-9]{32})_([A-Za-z0-9_-]+)$/.exec(authorization.slice(7))
  if (!match) throw new Problem(401, 'INVALID_TOKEN', 'The personal access token is invalid.')
  return { id: match[1]!, secret: match[2]! }
}

async function actorFromToken(db: Kysely<Database>, bearer: NonNullable<ReturnType<typeof parseBearer>>): Promise<Actor | null> {
  const row = await db.selectFrom('tokens').innerJoin('users', 'users.id', 'tokens.user_id')
    .selectAll('users')
    .select(['tokens.id as token_id', 'tokens.secret_hash', 'tokens.scopes', 'tokens.expires_at', 'tokens.revoked_at', 'tokens.last_used_at'])
    .where('tokens.id', '=', bearer.id)
    .executeTakeFirst()
  if (!row || !hashesEqual(row.secret_hash, hashSecret(bearer.secret))) return null
  if (row.revoked_at || (row.expires_at && row.expires_at <= new Date())) return null
  if (!row.last_used_at || row.last_used_at < new Date(Date.now() - activityIntervalMs)) {
    await db.updateTable('tokens').set({ last_used_at: new Date() }).where('id', '=', row.token_id)
      .where((eb) => eb.or([eb('last_used_at', 'is', null), eb('last_used_at', '<', new Date(Date.now() - activityIntervalMs))])).execute()
  }
  return {
    user: toUser(row),
    passwordHash: row.password_hash,
    scopes: row.scopes as TokenScope[],
    sessionHash: null,
    tokenId: row.token_id
  }
}

export async function getActor(db: Kysely<Database>, request: FastifyRequest): Promise<Actor | null> {
  const bearer = parseBearer(request)
  if (bearer) return actorFromToken(db, bearer)
  const raw = request.cookies[sessionCookie]
  return raw ? actorFromSession(db, raw, request) : null
}

export async function requireActor(db: Kysely<Database>, request: FastifyRequest) {
  const actor = await getActor(db, request)
  if (!actor) throw new Problem(401, 'AUTHENTICATION_REQUIRED', 'Log in or provide a valid personal access token.')
  const expected = request.headers['openkeep-account-id'] ?? (request.query as { accountId?: string } | undefined)?.accountId
  if (expected !== undefined && expected !== actor.user.id) {
    throw new Problem(409, 'ACCOUNT_CHANGED', 'This tab belongs to another account. Pending work remains in its original account.')
  }
  request.openkeepAccountId = actor.user.id
  return actor
}

export function requireSession(actor: Actor) {
  if (!actor.sessionHash) {
    throw new Problem(403, 'SESSION_REQUIRED', 'This account action requires an authenticated browser session.')
  }
}

export function requireScope(actor: Actor, scope: TokenScope) {
  if (actor.scopes && !actor.scopes.includes(scope)) {
    throw new Problem(403, 'INSUFFICIENT_SCOPE', `This token requires the ${scope} scope.`)
  }
}

export function toToken(row: {
  id: string
  name: string
  scopes: string[]
  created_at: Date
  last_used_at: Date | null
  expires_at: Date | null
  revoked_at: Date | null
}): PersonalToken {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes as TokenScope[],
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    expiresAt: row.expires_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null
  }
}

export function deriveToken(ownerId: string, operationId: string, config: ServerConfig) {
  const id = createHash('sha256').update(`${ownerId}:${operationId}`).digest('hex').slice(0, 32)
  const secret = createHmac('sha256', config.tokenSecret).update(`${ownerId}:${operationId}:${id}`).digest('base64url')
  return { id, secret, credential: `ok_${id}_${secret}`, secretHash: hashSecret(secret) }
}
