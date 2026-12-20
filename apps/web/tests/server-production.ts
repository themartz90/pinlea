import { resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../../server/src/app'
import type { ServerConfig } from '../../server/src/config'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { registerTestControls } from './control'

const database = await createTestDatabase()
const config: ServerConfig = {
  port: 3000,
  host: '127.0.0.1',
  baseUrl: 'http://127.0.0.1:3000',
  databaseUrl: database.connectionString,
  cookieSecure: false,
  tokenSecret: 'synthetic-production-browser-secret',
  trustProxy: false,
  loginRateLimit: 100,
  trashRetentionDays: 7,
  mediaRoot: 'data/test-media',
  vapidPublicKey: 'BDK2GNPbi3Mpb5P7ybFdogPrylIK525tg49uSS8zDg6Dv5hAvcw89vVsH6cvc5bJwQEkx2lNp6KMfynl-V-udGo',
  vapidPrivateKey: 'VUWvzgoYfhPmiINxq1dYzMRpunjhlQLvt54KOsB-_lI',
  vapidSubject: 'mailto:test@example.com',
  staticRoot: resolve('dist')
}
const app = await buildApp({ db: database.db, config })
database.beforeStop(() => app.close())
registerTestControls(app, database, config)
const workerA = await readFile(resolve('dist/sw.js'), 'utf8')
const rootHtmlA = await readFile(resolve('dist/index.html'), 'utf8')
const firstLineEnd = workerA.indexOf('\n')
const declaration = workerA.slice(0, firstLineEnd < 0 ? workerA.length : firstLineEnd).trimEnd()
const declarationMatch = /^const shell = (.+?);?$/.exec(declaration)
if (!declarationMatch) throw new Error('The built service worker does not start with its shell manifest.')
const shellA = JSON.parse(declarationMatch[1]!) as { id: string; files: Array<{ url: string; sha256: string }> }
const workerBody = firstLineEnd < 0 ? '' : workerA.slice(firstLineEnd + 1)
const semicolon = declaration.endsWith(';') ? ';' : ''
const replacementAsset = "window.__r5Shell = 'B'\n"
const replacementTag = '<script type="module" src="/assets/r5-replacement.js"></script>'
const rootHtmlB = rootHtmlA.includes('</body>')
  ? rootHtmlA.replace('</body>', `${replacementTag}</body>`)
  : `${rootHtmlA}${replacementTag}`
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const isRootFile = (url: string) => ['/', '/index.html'].includes(new URL(url, config.baseUrl).pathname)
const rootEntry = shellA.files.find((file) => isRootFile(file.url))
const shellB = {
  id: `${shellA.id}-test-b`,
  files: [
    ...shellA.files.filter((file) => !isRootFile(file.url)),
    { url: rootEntry?.url ?? '/', sha256: sha256(rootHtmlB) },
    { url: '/assets/r5-replacement.js', sha256: sha256(replacementAsset) }
  ]
}
const renderWorker = (shell: typeof shellA) => `const shell = ${JSON.stringify(shell)}${semicolon}\n${workerBody}`
let selectedShell: 'A' | 'B' = 'A'
let missingReplacementAsset = false
app.get('/sw.js', async (_request, reply) => reply.type('application/javascript').send(selectedShell === 'A' ? workerA : renderWorker(shellB)))
const sendRoot = async (_request: FastifyRequest, reply: FastifyReply) => {
  return reply.type('text/html').send(selectedShell === 'A' ? rootHtmlA : rootHtmlB)
}
app.get('/', sendRoot)
app.get('/index.html', sendRoot)
app.get('/assets/r5-replacement.js', async (_request, reply) => {
  if (selectedShell === 'B' && missingReplacementAsset) return reply.code(404).send()
  return reply.type('application/javascript').send(replacementAsset)
})
app.post('/test/update-shell', async (request) => {
  selectedShell = 'B'
  missingReplacementAsset = Boolean((request.body as { missingAsset?: boolean } | undefined)?.missingAsset)
  return { ok: true, id: shellB.id, files: shellB.files, missingAsset: missingReplacementAsset }
})
app.post('/test/reset-shell', async () => {
  selectedShell = 'A'
  missingReplacementAsset = false
  return { ok: true, id: shellA.id }
})
await app.listen({ port: 3000, host: '127.0.0.1' })


async function stop() {
  await database.stop()
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
