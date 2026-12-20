import { expect, it } from 'vitest'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../src/app'

it('serves the generated binary, revision and authorization contract without changing JSON problem responses', async () => {
  const database = await createTestDatabase()
  const mediaRoot = await mkdtemp(join(tmpdir(), 'openkeep-r5-spec-'))
  const origin = 'http://127.0.0.1:5173'
  const app = await buildApp({ db: database.db, config: { port: 0, host: '127.0.0.1', baseUrl: origin, databaseUrl: database.connectionString,
    cookieSecure: false, tokenSecret: 'synthetic-r5-schema', trustProxy: false, loginRateLimit: 100, trashRetentionDays: 7, mediaRoot, staticRoot: null } })
  try {
    expect((await app.inject({ method: 'GET', url: '/api/docs/json' })).statusCode).toBe(401)
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', headers: { origin }, payload: { username: 'schema', displayName: 'Schema', password: 'synthetic-schema-password' } })
    expect(setup.statusCode).toBe(201)
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!
    const response = await app.inject({ method: 'GET', url: '/api/docs/json', headers: { cookie } })
    expect(response.statusCode).toBe(200)
    const spec = response.json()
    const preview = spec.paths['/api/v1/imports/preview'].post
    expect(preview.requestBody?.required).toBe(true)
    expect(preview.requestBody.content['application/zip'].schema).toMatchObject({ type: 'string', format: 'binary' })
    expect(spec.paths['/api/v1/imports'].post.requestBody.content['application/octet-stream']).toBeDefined()
    expect(spec.paths['/api/v1/uploads/{id}/content'].put.requestBody.content['image/png']).toBeDefined()
    const uploadHeaders = spec.paths['/api/v1/uploads/{id}/content'].put.parameters.filter((parameter: { in: string }) => parameter.in === 'header')
    for (const name of ['sync-epoch', 'operation-origin-epoch', 'operation-queued-at']) {
      expect(uploadHeaders).toContainEqual(expect.objectContaining({ name, required: false }))
    }
    for (const [path, media] of [['/api/v1/attachments/{id}', 'image/png'], ['/api/v1/attachments/{id}/thumbnail', 'image/webp'], ['/api/v1/export', 'application/zip'], ['/api/v1/sync/events', 'text/event-stream']]) {
      expect(spec.paths[path!].get.responses['200'].content[media!]).toBeDefined()
      expect(spec.paths[path!].get.responses['400'].content['application/json']).toBeDefined()
    }
    expect(spec.paths['/api/v1/attachments/{id}'].get.responses['206'].content['audio/webm']).toBeDefined()
    expect(spec.paths['/api/v1/attachments/{id}'].get.responses['416'].content['application/json']).toBeDefined()
    for (const [path, method] of [['/api/v1/notes/{id}', 'patch'], ['/api/v1/notes/{id}/reorder', 'post'], ['/api/v1/me/preferences', 'patch']]) {
      expect(spec.paths[path!][method!].parameters.find((parameter: { name: string }) => parameter.name === 'if-match').required).toBe(true)
      expect(spec.paths[path!][method!].responses['428'].content['application/json']).toBeDefined()
    }
    expect(spec.components.securitySchemes.sessionAuth).toMatchObject({ type: 'apiKey', in: 'cookie', name: 'openkeep_session' })
    expect(spec.components.securitySchemes.bearerAuth).toMatchObject({ type: 'http', scheme: 'bearer' })
    expect(spec.security).toEqual([{ sessionAuth: [] }, { bearerAuth: [] }])
    expect(spec.paths['/api/v1/auth/login'].post.security).toEqual([])
    expect(spec.paths['/api/v1/me/preferences'].patch.security).toEqual([{ sessionAuth: [] }])
    expect(spec.paths['/api/v1/imports'].post['x-required-scopes']).toEqual(['import'])
    const generated = JSON.parse(await readFile('openapi/openapi.json', 'utf8'))
    expect(spec.paths).toEqual(generated.paths)
    expect(spec.components.securitySchemes).toEqual(generated.components.securitySchemes)
    const created = await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { origin, cookie, 'idempotency-key': crypto.randomUUID() }, payload: { type: 'text', title: 'Revision fixture' } })
    expect(created.statusCode).toBe(201)
    for (const reorder of [false, true]) {
      const missing = await app.inject({ method: reorder ? 'POST' : 'PATCH', url: `/api/v1/notes/${created.json().id}${reorder ? '/reorder' : ''}`, headers: { origin, cookie, 'idempotency-key': crypto.randomUUID() }, payload: reorder ? { targetId: created.json().id, direction: 'before' } : { title: 'Requires a precondition' } })
      expect(missing.statusCode).toBe(428)
      expect(missing.headers['content-type']).toContain('application/json')
      expect(missing.json()).toMatchObject({ code: 'PRECONDITION_REQUIRED', retryable: false })
    }
  } finally { await app.close(); await database.stop(); await rm(mediaRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) }
}, 30000)
