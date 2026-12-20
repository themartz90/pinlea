import { describe, expect, it } from 'vitest'
import { createTestDatabase } from '@openkeep/db/testing'
import { buildApp } from '../src/app'
import type { paths } from '../../../packages/contracts/src/generated/api'

type CreateBody = NonNullable<paths['/api/v1/notes']['post']['requestBody']>['content']['application/json']
type CreateResponse = paths['/api/v1/notes']['post']['responses'][201]['content']['application/json']

describe('generated OpenAPI client types', () => {
  it('creates a note through the generated public API shape', async () => {
    const database = await createTestDatabase()
    const app = await buildApp({ db: database.db, config: {
      port: 3000, host: '127.0.0.1', baseUrl: 'http://127.0.0.1:5173', databaseUrl: database.connectionString,
      cookieSecure: false, tokenSecret: 'synthetic-client-secret', trustProxy: false,
      loginRateLimit: 100, trashRetentionDays: 7, mediaRoot: 'data/test-client-media', staticRoot: null
    } })
    try {
      const setup = await app.inject({
        method: 'POST', url: '/api/v1/auth/setup', headers: { origin: 'http://127.0.0.1:5173' },
        payload: { username: 'martin', displayName: 'Martin', password: 'synthetic-client-password' }
      })
      const setupCookie = setup.headers['set-cookie']
      const cookie = (Array.isArray(setupCookie) ? setupCookie[0] : setupCookie)!.split(';')[0]!
      const token = await app.inject({
        method: 'POST', url: '/api/v1/tokens', headers: { origin: 'http://127.0.0.1:5173', cookie, 'idempotency-key': 'client-token-create' },
        payload: { name: 'Generated client', password: 'synthetic-client-password', scopes: ['notes:write'] }
      })
      const secret = token.json().secret
      const input: CreateBody = { type: 'text', title: 'Generated client note', content: { format: 'markdown', value: 'Public API content' } }
      const response = await app.inject({
        method: 'POST', url: '/api/v1/notes', headers: { authorization: `Bearer ${secret}`, 'idempotency-key': 'generated-client-create' },
        payload: input
      })
      expect(response.statusCode, response.body).toBe(201)
      const note = response.json() as CreateResponse
      expect(note.title).toBe('Generated client note')
    } finally {
      await app.close()
      await database.stop()
    }
  })
})
