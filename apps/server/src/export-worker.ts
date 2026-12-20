import { createReadStream, closeSync, fsyncSync, openSync, writeSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Zip, ZipDeflate, strToU8 } from 'fflate'
import { archiveLimits, type Note } from '@openkeep/contracts'
import { contentToMarkdown, contentToPlainText, UnsupportedContentError } from '@openkeep/content'

const directory = process.argv[2]!
const format = process.argv[3]!
const manifestBytes = await readFile(join(directory, 'manifest.json'))
const manifest = JSON.parse(manifestBytes.toString()) as { notes: Note[]; attachments: Array<{ id: string; path: string; sha256: string }> }
const fd = openSync(join(directory, 'export.zip'), 'wx', 0o600)
let expanded = 0
let compressed = 0
const zip = new Zip((error, chunk) => {
  if (error) throw error
  compressed += chunk.length
  if (compressed > archiveLimits.compressedBytes) throw new Error('EXPORT_TOO_LARGE')
  let offset = 0
  while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset)
})
function push(entry: ZipDeflate, chunk: Uint8Array, final: boolean) {
  expanded += chunk.length
  if (expanded > archiveLimits.expandedBytes) throw new Error('EXPORT_TOO_LARGE')
  entry.push(chunk, final)
}
function textEntry(path: string, value: Uint8Array) {
  if (value.length > archiveLimits.entryBytes) throw new Error('EXPORT_TOO_LARGE')
  const entry = new ZipDeflate(path, { level: 6 })
  zip.add(entry)
  push(entry, value, true)
}
function escapeHtml(value: string) { return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;') }
try {
  // storageId is a snapshot implementation detail, not portable metadata.
  const portable = JSON.parse(manifestBytes.toString())
  for (const item of portable.attachments) delete item.storageId
  const canonical = strToU8(JSON.stringify(portable))
  if (canonical.length > archiveLimits.metadataBytes) throw new Error('EXPORT_TOO_LARGE')
  textEntry('manifest.json', canonical)
  for (const note of manifest.notes) {
    let content: string
    const extension = format === 'markdown' ? 'md' : format === 'text' ? 'txt' : format
    if (format === 'json') content = JSON.stringify(note)
    else {
      const depths = new Map<string, number>()
      const checklist = (note.checklist ?? []).map((item) => {
        const depth = item.parentId ? (depths.get(item.parentId) ?? 0) + 1 : 0
        depths.set(item.id, depth)
        return { ...item, indent: '  '.repeat(depth) }
      })
      const plain = note.type === 'text' ? contentToPlainText(note.document!) : checklist.map((item) => `${item.indent}${item.checked ? '☑' : '☐'} ${item.text}`).join('\n')
      let markdownText = ''
      if (format === 'markdown') {
        if (note.type === 'text') {
          try { markdownText = contentToMarkdown(note.document!) }
          catch (error) {
            if (error instanceof UnsupportedContentError) markdownText = plain
            else throw error
          }
        } else {
          markdownText = checklist.map((item) => `${item.indent}- [${item.checked ? 'x' : ' '}] ${item.text}`).join('\n')
        }
      }
      content = format === 'markdown' ? markdownText
        : format === 'html' ? `<!doctype html><meta charset="utf-8"><title>${escapeHtml(note.title)}</title><pre>${escapeHtml(plain)}</pre>` : plain
    }
    textEntry(`notes/${note.id}.${extension}`, strToU8(content))
  }
  for (const item of manifest.attachments) {
    const entry = new ZipDeflate(item.path, { level: 6 })
    zip.add(entry)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(directory, 'media', `${item.id}.bin`))) { hash.update(chunk); push(entry, chunk, false) }
    if (hash.digest('hex') !== item.sha256) throw new Error('EXPORT_MEDIA_CORRUPT')
    push(entry, new Uint8Array(), true)
  }
  zip.end()
  fsyncSync(fd)
  process.send?.({ workerPeakRssKiB: process.resourceUsage().maxRSS, archiveBytes: compressed })
} catch (error) {
  const code = error instanceof Error ? error.message : 'EXPORT_FAILED'
  process.send?.({ errorCode: ['EXPORT_TOO_LARGE', 'EXPORT_MEDIA_CORRUPT'].includes(code) ? code : 'EXPORT_FAILED' })
  process.exitCode = 1
} finally { closeSync(fd) }
