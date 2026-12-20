import { randomUUID } from 'node:crypto'
import argon2 from 'argon2'
import { sql, type Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { SetupRequestSchema, type Preferences, type User } from '@openkeep/contracts'
import { Value } from '@sinclair/typebox/value'
import { Problem } from './problem'

const defaultPreferences: Preferences = {
  theme: 'system',
  layout: 'masonry',
  density: 'comfortable',
  sort: 'manual'
}

type UserRow = {
  id: string
  username: string
  display_name: string
  is_owner: boolean
  preferences: Record<string, unknown>
  preferences_revision: number
  created_at: Date
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    isOwner: row.is_owner,
    preferences: { ...defaultPreferences, ...row.preferences } as Preferences,
    preferencesRevision: row.preferences_revision,
    createdAt: row.created_at.toISOString()
  }
}

async function insertAccount(db: Kysely<Database>, input: {
  username: string
  password: string
  displayName: string
  isOwner: boolean
}) {
  const id = randomUUID()
  const passwordHash = await argon2.hash(input.password, { type: argon2.argon2id })
  try {
    const user = await db.insertInto('users').values({
      id,
      username: input.username,
      normalized_username: input.username.toLowerCase(),
      display_name: input.displayName,
      password_hash: passwordHash,
      is_owner: input.isOwner
    }).returningAll().executeTakeFirstOrThrow()
    await db.insertInto('owner_streams').values({ owner_id: id }).execute()
    return user
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
      throw new Problem(409, 'USERNAME_EXISTS', 'That username is already in use.')
    }
    throw error
  }
}

function assertAccountInput(input: { username: string; password: string; displayName: string }) {
  if (!Value.Check(SetupRequestSchema, input)) {
    throw new Problem(400, 'INVALID_ACCOUNT', 'Use a valid username, display name, and a password of 12 to 256 characters.')
  }
}

export async function createAccount(db: Kysely<Database>, input: {
  username: string
  password: string
  displayName: string
}) {
  assertAccountInput(input)
  return db.transaction().execute(async (trx) => insertAccount(trx, { ...input, isOwner: false }))
}

export async function createFirstOwner(db: Kysely<Database>, input: {
  username: string
  password: string
  displayName: string
}) {
  assertAccountInput(input)
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(19260417)`.execute(trx)
    const count = await trx.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow()
    if (Number(count.count) !== 0) {
      throw new Problem(409, 'SETUP_COMPLETE', 'First-run setup has already been completed.')
    }
    return insertAccount(trx, { ...input, isOwner: true })
  })
}

async function verifyUser<Row extends { password_hash: string }>(user: Row | undefined, password: string) {
  if (!user) {
    await argon2.hash(password, { type: argon2.argon2id })
    throw new Problem(401, 'INVALID_CREDENTIALS', 'The username or password is incorrect.')
  }
  if (!await argon2.verify(user.password_hash, password)) {
    throw new Problem(401, 'INVALID_CREDENTIALS', 'The username or password is incorrect.')
  }
  return user
}

export async function verifyCredentials(db: Kysely<Database>, username: string, password: string) {
  const user = await db.selectFrom('users').selectAll()
    .where('normalized_username', '=', username.toLowerCase())
    .executeTakeFirst()
  return verifyUser(user, password)
}

export async function verifyCredentialsForIssuance(db: Kysely<Database>, username: string, password: string) {
  const user = await db.selectFrom('users').selectAll()
    .where('normalized_username', '=', username.toLowerCase())
    .forUpdate().executeTakeFirst()
  return verifyUser(user, password)
}

export async function resetPassword(db: Kysely<Database>, username: string, password: string) {
  if (password.length < 12 || password.length > 256) {
    throw new Problem(400, 'INVALID_PASSWORD', 'Password length must be between 12 and 256 characters.')
  }
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id })
  return db.transaction().execute(async (trx) => {
    const user = await trx.updateTable('users').set({ password_hash: passwordHash })
      .where('normalized_username', '=', username.toLowerCase())
      .returning('id').executeTakeFirstOrThrow()
    await trx.updateTable('sessions').set({ revoked_at: new Date() }).where('user_id', '=', user.id).execute()
    await trx.updateTable('tokens').set({ revoked_at: new Date() }).where('user_id', '=', user.id).execute()
    return user
  })
}

export async function changePassword(db: Kysely<Database>, userId: string, username: string, currentPassword: string, newPassword: string, currentSessionHash: string) {
  if (newPassword.length < 12 || newPassword.length > 256) {
    throw new Problem(400, 'INVALID_PASSWORD', 'Password length must be between 12 and 256 characters.')
  }
  return db.transaction().execute(async (trx) => {
    await verifyCredentialsForIssuance(trx, username, currentPassword)
    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id })
    const updated = await trx.updateTable('users').set({ password_hash: passwordHash })
      .where('id', '=', userId).returningAll().executeTakeFirstOrThrow()
    await trx.updateTable('sessions').set({ revoked_at: new Date() })
      .where('user_id', '=', userId)
      .where('id_hash', '!=', currentSessionHash)
      .where('revoked_at', 'is', null)
      .execute()
    return toUser(updated)
  })
}
