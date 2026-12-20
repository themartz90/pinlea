import { resolve } from 'node:path'

export type ServerConfig = {
  port: number
  host: string
  baseUrl: string
  databaseUrl: string
  cookieSecure: boolean
  tokenSecret: string
  trustProxy: boolean
  loginRateLimit: number
  sessionDays?: number
  trashRetentionDays: number
  staticRoot: string | null
  mediaRoot: string
  mediaQuotaBytes?: number
  historyRetentionDays?: number
  vapidPublicKey?: string
  vapidPrivateKey?: string
  vapidSubject?: string
  pushAllowedHosts?: string[]
}

function readEnv(key: string): string | undefined {
  return process.env[`PINLEA_${key}`] ?? process.env[`OPENKEEP_${key}`]
}

export function loadConfig(): ServerConfig {
  const production = process.env.NODE_ENV === 'production'
  const tokenSecret = readEnv('TOKEN_SECRET') ?? 'development-only-token-secret-change-me'
  if (production && (tokenSecret === 'development-only-token-secret-change-me' || tokenSecret.trim().length < 16)) {
    throw new Error('PINLEA_TOKEN_SECRET must be set to at least 16 non-whitespace characters in production')
  }
  const trashRetentionDays = Number(readEnv('TRASH_RETENTION_DAYS') ?? 7)
  if (!Number.isInteger(trashRetentionDays) || trashRetentionDays < 1 || trashRetentionDays > 3650) {
    throw new Error('PINLEA_TRASH_RETENTION_DAYS must be an integer from 1 to 3650')
  }
  const mediaQuotaBytes = Number(readEnv('MEDIA_QUOTA_BYTES') ?? 2_147_483_648)
  if (!Number.isSafeInteger(mediaQuotaBytes) || mediaQuotaBytes < 1) {
    throw new Error('PINLEA_MEDIA_QUOTA_BYTES must be a positive integer')
  }
  const historyRetentionDays = Number(readEnv('HISTORY_RETENTION_DAYS') ?? 30)
  if (!Number.isInteger(historyRetentionDays) || historyRetentionDays < 1 || historyRetentionDays > 3650) {
    throw new Error('PINLEA_HISTORY_RETENTION_DAYS must be an integer from 1 to 3650')
  }
  const sessionDays = Number(readEnv('SESSION_DAYS') ?? 30)
  if (!Number.isInteger(sessionDays) || sessionDays < 1 || sessionDays > 365) {
    throw new Error('PINLEA_SESSION_DAYS must be an integer from 1 to 365')
  }
  const cookieSecureRaw = readEnv('COOKIE_SECURE')
  const vapidPublicKey = readEnv('VAPID_PUBLIC_KEY')
  const vapidPrivateKey = readEnv('VAPID_PRIVATE_KEY')
  const pushAllowedHosts = readEnv('PUSH_ALLOWED_HOSTS')
  const webRoot = readEnv('WEB_ROOT')
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    baseUrl: readEnv('BASE_URL') ?? (production ? 'http://localhost:8080' : 'http://127.0.0.1:5173'),
    databaseUrl: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/pinlea',
    cookieSecure: cookieSecureRaw ? cookieSecureRaw === 'true' : production,
    tokenSecret,
    trustProxy: readEnv('TRUST_PROXY') === 'true',
    loginRateLimit: Number(readEnv('LOGIN_RATE_LIMIT') ?? 5),
    sessionDays,
    trashRetentionDays,
    mediaRoot: readEnv('MEDIA_ROOT') ?? resolve('media'),
    mediaQuotaBytes,
    historyRetentionDays,
    ...(vapidPublicKey ? { vapidPublicKey } : {}),
    ...(vapidPrivateKey ? { vapidPrivateKey } : {}),
    vapidSubject: readEnv('VAPID_SUBJECT') ?? 'mailto:admin@localhost',
    ...(pushAllowedHosts ? { pushAllowedHosts: pushAllowedHosts.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean) } : {}),
    staticRoot: webRoot
      ? resolve(webRoot)
      : production ? resolve('apps/web/dist') : null
  }
}
