import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { archiveLimits } from '@openkeep/contracts'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { buildApp } from '../src/app'
import type { ServerConfig } from '../src/config'
import { prepareAccountExport } from '../src/export'
import { startImport, processImports, previewImport } from '../src/import'

const enabled = process.env.OPENKEEP_LARGE_ARCHIVE === '1'
const origin = 'http://127.0.0.1:5173'
const mediaLimit = archiveLimits.mediaBytes
const mediaCount = 5
const perMediaBytes = mediaLimit / mediaCount
const timeoutMs = 600_000
const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')

type LatencySample = { milliseconds: number; status: number }

function p95(values: number[]) {
  if (!values.length) return null
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!
}

async function hashFile(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function makeLargeWebm(path: string, base: Buffer) {
  const payloadBytes = perMediaBytes - base.length - 5
  if (payloadBytes <= 0 || payloadBytes >= 0x0fffffff) throw new Error('Fixture cannot fit in a four-byte EBML Void element.')
  const size = Buffer.from([
    0x10 | ((payloadBytes >>> 24) & 0x0f),
    (payloadBytes >>> 16) & 0xff,
    (payloadBytes >>> 8) & 0xff,
    payloadBytes & 0xff
  ])
  const handle = await open(path, 'w', 0o600)
  try {
    await handle.writeFile(base)
    await handle.writeFile(Buffer.concat([Buffer.from([0xec]), size]))
    let left = payloadBytes
    while (left > 0) {
      const chunk = randomBytes(Math.min(left, 1024 * 1024))
      await handle.writeFile(chunk)
      left -= chunk.length
    }
    await handle.sync()
  } finally { await handle.close() }
  expect((await stat(path)).size).toBe(perMediaBytes)
  return hashFile(path)
}

async function saveNote(baseUrl: string, cookie: string, counter: number): Promise<LatencySample> {
  const started = performance.now()
  const response = await fetch(`${baseUrl}/api/v1/notes`, {
    method: 'POST',
    headers: {
      origin, cookie, 'content-type': 'application/json',
      'idempotency-key': `large-archive-latency-${counter}-${randomUUID()}`
    },
    body: JSON.stringify({ type: 'text', title: `Synthetic latency sample ${counter}`, content: { format: 'markdown', value: 'Synthetic HTTP save.' } })
  })
  await response.arrayBuffer()
  return { milliseconds: performance.now() - started, status: response.status }
}

describe('large archive boundaries', () => {
  it.skipIf(!enabled)('exports, imports and re-exports exactly 250 MiB of validated media within the boundary', async () => {
    const database = await createTestDatabase()
    const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-large-archive-media-'))
    let app: Awaited<ReturnType<typeof buildApp>> | undefined
    let prepared: Awaited<ReturnType<typeof prepareAccountExport>> | undefined
    let destinationPrepared: Awaited<ReturnType<typeof prepareAccountExport>> | undefined
    try {
      await mkdir(mediaRoot, { recursive: true })
      const sourceName = `large-source-${randomUUID().slice(0, 8)}`
      const destinationName = `large-destination-${randomUUID().slice(0, 8)}`
      await createAccount(database.db, { username: sourceName, displayName: 'Large archive source', password: 'synthetic-large-archive-password' })
      await createAccount(database.db, { username: destinationName, displayName: 'Large archive destination', password: 'synthetic-large-archive-password' })
      const sourceOwner = (await database.db.selectFrom('users').select('id').where('username', '=', sourceName).executeTakeFirstOrThrow()).id
      const destinationOwner = (await database.db.selectFrom('users').select('id').where('username', '=', destinationName).executeTakeFirstOrThrow()).id
      const config: ServerConfig = {
        port: 3000, host: '127.0.0.1', baseUrl: origin, databaseUrl: 'unused', cookieSecure: false,
        tokenSecret: 'synthetic-large-archive-token', trustProxy: false, loginRateLimit: 100,
        trashRetentionDays: 7, mediaRoot, staticRoot: null
      }
      app = await buildApp({ db: database.db, config })
      await app.ready()
      await app.listen({ host: '127.0.0.1', port: 0 })
      const address = app.addresses()[0]!
      if (typeof address === 'string') throw new Error('Expected a TCP address for the test server.')
      const baseUrl = `http://${address.address}:${address.port}`
      const sourceLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: sourceName, password: 'synthetic-large-archive-password' } })
      const destinationLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload: { username: destinationName, password: 'synthetic-large-archive-password' } })
      expect(sourceLogin.statusCode).toBe(200)
      expect(destinationLogin.statusCode).toBe(200)
      const destinationCookie = String(destinationLogin.headers['set-cookie']).split(';')[0]!

      const fixture = await readFile(join(process.cwd(), 'tests', 'fixtures', 'synthetic-tone.webm'))
      const media: Array<{ id: string; storageId: string; filename: string; size: number; hash: string }> = []
      for (let index = 0; index < mediaCount; index += 1) {
        const id = randomUUID()
        const storageId = randomUUID()
        const filename = `synthetic-${index + 1}.webm`
        const path = join(mediaRoot, `${storageId}.bin`)
        const hash = await makeLargeWebm(path, fixture)
        media.push({ id, storageId, filename, size: perMediaBytes, hash })
        await database.db.insertInto('attachments').values({
          owner_id: sourceOwner, id, storage_id: storageId, filename, media_type: 'audio/webm', kind: 'audio',
          size: perMediaBytes, state: 'ready', content_hash: hash
        }).execute()
      }

      const sourceNotes = media.map((item, index) => ({
        owner_id: sourceOwner, id: randomUUID(), type: 'text' as const, title: `Large audio note ${index + 1}`,
        document: JSON.stringify({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Synthetic recording ${index + 1}` }] }] } }),
        plain_text: `Synthetic recording ${index + 1}`, color: 'neutral', background: null, pinned: false, archived: false,
        trashed_at: null, audio_attachment_id: item.id
      }))
      for (const note of sourceNotes) await database.db.insertInto('notes').values(note).execute()

      const baselineLatency: LatencySample[] = []
      for (let index = 0; index < 5; index += 1) baselineLatency.push(await saveNote(baseUrl, destinationCookie, index))
      expect(baselineLatency.every((sample) => sample.status === 201)).toBe(true)

      const rssBaselineBytes = process.memoryUsage.rss()
      let rssPeakBytes = rssBaselineBytes
      const memoryTimer = setInterval(() => { rssPeakBytes = Math.max(rssPeakBytes, process.memoryUsage.rss()) }, 50)
      memoryTimer.unref()
      const duringLatency: LatencySample[] = []
      let exportComplete = false
      const exportStartedAt = performance.now()
      const monitor = (async () => {
        while (!exportComplete && duringLatency.length < 40) {
          duringLatency.push(await saveNote(baseUrl, destinationCookie, duringLatency.length + 5))
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      })()
      try {
        prepared = await prepareAccountExport(database.db, sourceOwner, mediaRoot, 'json')
      } finally {
        exportComplete = true
        await monitor
        rssPeakBytes = Math.max(rssPeakBytes, process.memoryUsage.rss())
        clearInterval(memoryTimer)
      }
      const exportDurationMs = performance.now() - exportStartedAt
      expect(duringLatency.length).toBeGreaterThan(0)
      expect(duringLatency.every((sample) => sample.status === 201)).toBe(true)
      const exportBytes = (await stat(prepared.path)).size
      const sourceManifest = JSON.parse(await readFile(join(dirname(prepared.path), 'manifest.json'), 'utf8')) as {
        notes: Array<Record<string, unknown>>; attachments: Array<{ id: string; size: number; sha256: string; path: string }>
      }
      expect(sourceManifest.notes).toHaveLength(mediaCount)
      expect(sourceManifest.attachments).toHaveLength(mediaCount)
      expect(sourceManifest.attachments.reduce((sum, item) => sum + item.size, 0)).toBe(mediaLimit)

      const metrics = {
        measuredAt: new Date().toISOString(),
        mediaBytes: mediaLimit,
        mediaCount,
        sourceNoteCount: sourceManifest.notes.length,
        exportBytes,
        exportDurationMs,
        parentRssBaselineBytes: rssBaselineBytes,
        parentRssPeakBytes: rssPeakBytes,
        parentRssDeltaBytes: rssPeakBytes - rssBaselineBytes,
        workerPeakRssKiB: prepared.metrics.workerPeakRssKiB,
        baselineHttpSave: { count: baselineLatency.length, p95Ms: p95(baselineLatency.map((sample) => sample.milliseconds)), samples: baselineLatency },
        duringExportHttpSave: { count: duringLatency.length, p95Ms: p95(duringLatency.map((sample) => sample.milliseconds)), samples: duringLatency }
      }
      const metricsPath = join(repositoryRoot, 'data', 'r2-large-archive-metrics.json')
      await mkdir(dirname(metricsPath), { recursive: true })
      await writeFile(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`)

      // Buffering and parsing the archive happens only after the export RSS measurement has ended.
      const archive = await readFile(prepared.path)
      const destinationEpoch = (await database.db.selectFrom('owner_streams').select('sync_epoch').where('owner_id', '=', destinationOwner).executeTakeFirstOrThrow()).sync_epoch
      const started = await startImport(database.db, destinationOwner, 'openkeep', archive, mediaRoot, false, {
        operationId: 'large-archive-import-250mib', epoch: destinationEpoch, acceptWarnings: true
      })
      expect(await processImports(database.db, mediaRoot)).toBe(1)
      const importRow = await database.db.selectFrom('imports').select(['status', 'progress', 'total'])
        .where('owner_id', '=', destinationOwner).where('id', '=', started.id).executeTakeFirstOrThrow()
      expect(importRow).toMatchObject({ status: 'succeeded', progress: mediaCount, total: mediaCount })
      const importedMedia = await database.db.selectFrom('attachments').select(['content_hash', 'size'])
        .where('owner_id', '=', destinationOwner).where('state', '=', 'ready').execute()
      expect(importedMedia).toHaveLength(mediaCount)
      expect(importedMedia.reduce((sum, item) => sum + item.size, 0)).toBe(mediaLimit)

      destinationPrepared = await prepareAccountExport(database.db, destinationOwner, mediaRoot, 'json')
      const destinationManifest = JSON.parse(await readFile(join(dirname(destinationPrepared.path), 'manifest.json'), 'utf8')) as {
        attachments: Array<{ sha256: string; size: number }>
      }
      expect(destinationManifest.attachments.map((item) => item.sha256).sort())
        .toEqual(sourceManifest.attachments.map((item) => item.sha256).sort())

      const extraId = randomUUID()
      await database.db.insertInto('attachments').values({
        owner_id: sourceOwner, id: extraId, storage_id: randomUUID(), filename: 'over-limit.bin', media_type: 'audio/webm', kind: 'audio',
        size: 1, state: 'ready', content_hash: createHash('sha256').update('x').digest('hex')
      }).execute()
      await expect(prepareAccountExport(database.db, sourceOwner, mediaRoot, 'json')).rejects.toMatchObject({ code: 'EXPORT_TOO_LARGE', statusCode: 413 })
      await database.db.deleteFrom('attachments').where('owner_id', '=', sourceOwner).where('id', '=', extraId).execute()

      const overLimitManifest = {
        format: 'openkeep-export', version: 2, notes: [sourceManifest.notes[0]],
        attachments: [...sourceManifest.attachments, { ...sourceManifest.attachments[0]!, id: randomUUID(), size: 1, path: 'media/one-extra-byte.bin' }]
      }
      const overLimit = Buffer.from(zipSync({
        'manifest.json': strToU8(JSON.stringify(overLimitManifest)), 'media/one-extra-byte.bin': Uint8Array.of(1)
      }))
      const preview = await previewImport('openkeep', overLimit)
      expect(preview.canApply).toBe(false)
      expect(preview.warnings).toContain('Archive media exceeds 250 MiB.')
      await writeFile(metricsPath, `${JSON.stringify({ ...metrics, importedMediaBytes: mediaLimit, roundTripHashesMatch: true }, null, 2)}\n`)
    } finally {
      await destinationPrepared?.dispose()
      await prepared?.dispose()
      await app?.close()
      await rm(mediaRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      await database.stop()
    }
  }, timeoutMs)
})
