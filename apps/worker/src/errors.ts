export const DEFAULT_ENGINE_ERROR = 'The local processing engine failed.'

/**
 * Sanitizes an engine or database error message for safe diagnostic logging and job error reporting.
 * Strips stack frames, URL credentials, and local filesystem paths.
 */
export function sanitizeEngineErrorMessage(error: unknown, fallback = DEFAULT_ENGINE_ERROR): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return fallback

  const sanitized = firstLine
    .replace(/\s+at\s+\S+\s+\([^)]*\).*$/, '')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@]+@/g, '$1***@')
    .replace(/file:\/\/[^\s"'):,]+/gi, '[path]')
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s"'):,]+/g, '[path]')
    .replace(/(^|[\s"'(:=])\/(?!\/)[^\s"'):,]+/g, '$1[path]')
    .replace(/\s+/g, ' ')
    .trim()

  const meaningful = sanitized.replace(/\[path\]/g, '').replace(/[^a-zA-Z0-9]/g, '')
  if (!sanitized || meaningful.length === 0) return fallback
  return sanitized.length > 240 ? `${sanitized.slice(0, 237)}...` : sanitized
}

/** Extracts non-sensitive error metadata suitable for structured worker logs. */
export function formatSafeErrorMetadata(error: unknown): { name: string; code?: string; message: string } {
  const name = error instanceof Error && error.name ? error.name : 'Error'
  const rawCode = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode) : undefined
  const message = sanitizeEngineErrorMessage(error, 'Unknown error')
  return code !== undefined ? { name, code, message } : { name, message }
}
