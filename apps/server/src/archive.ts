import { Unzip, UnzipInflate } from 'fflate'
import { Problem } from './problem'
import { archiveLimits } from '@openkeep/contracts'

export async function readArchive(input: Buffer) {
  if (input.length > archiveLimits.compressedBytes) throw new Problem(413, 'IMPORT_TOO_LARGE', 'The compressed archive exceeds the 384 MiB limit.')
  const entries = new Map<string, Buffer>()
  let discovered = 0
  let declaredTotal = 0
  let actualTotal = 0
  const pending: Array<Promise<{ name: string; content: Buffer }>> = []
  const archive = new Unzip((file) => {
    if (file.name.endsWith('/')) return
    discovered += 1
    if (discovered > archiveLimits.entries) throw new Problem(413, 'IMPORT_TOO_MANY_FILES', 'The archive contains too many files.')
    if (file.name.startsWith('/') || file.name.includes('\\') || file.name.split('/').includes('..') || /^[a-zA-Z]:/.test(file.name)) {
      throw new Problem(422, 'UNSAFE_ARCHIVE_PATH', 'The archive contains an unsafe path.')
    }
    if ((file.originalSize ?? 0) > archiveLimits.entryBytes) throw new Problem(413, 'IMPORT_ENTRY_TOO_LARGE', 'An archive entry exceeds the 96 MiB limit.')
    declaredTotal += file.originalSize ?? 0
    if (declaredTotal > archiveLimits.expandedBytes) throw new Problem(413, 'IMPORT_EXPANDED_TOO_LARGE', 'The expanded archive exceeds the 320 MiB limit.')
    pending.push(new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      file.ondata = (error, chunk, final) => {
        if (error) { reject(error); return }
        size += chunk.length
        actualTotal += chunk.length
        if (size > archiveLimits.entryBytes || actualTotal > archiveLimits.expandedBytes) {
          file.terminate()
          reject(new Problem(413, 'IMPORT_EXPANDED_TOO_LARGE', 'The actual expanded archive exceeds the allowed size.'))
          return
        }
        chunks.push(Buffer.from(chunk))
        if (final) resolve({ name: file.name, content: Buffer.concat(chunks) })
      }
      file.start()
    }))
  })
  archive.register(UnzipInflate)
  let parseError: unknown
  try { archive.push(input, true) } catch (error) { parseError = error }
  if (parseError) {
    for (const promise of pending) void promise.catch(() => {})
    throw parseError
  }
  const completed = await Promise.allSettled(pending)
  for (const result of completed) {
    if (result.status === 'rejected') throw result.reason
    const entry = result.value
    if (entries.has(entry.name)) throw new Problem(422, 'DUPLICATE_ARCHIVE_PATH', 'The archive contains a duplicate path.')
    entries.set(entry.name, entry.content)
  }
  return entries
}

export function safeFilename(value: string) {
  const normalized = Array.from(value.replaceAll('\\', '/').split('/').pop()!, (character) => character.charCodeAt(0) < 32 ? '_' : character).join('')
  return normalized || 'attachment'
}
