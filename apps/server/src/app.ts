import Fastify, {
  type FastifyBaseLogger,
  type FastifyServerOptions,
  type FastifyInstance,
  type RawReplyDefaultExpression,
  type RawRequestDefaultExpression,
  type RawServerDefault
} from 'fastify'
import cookie from '@fastify/cookie'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import fastifyStatic from '@fastify/static'
import multipart from '@fastify/multipart'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Database } from '@openkeep/db'
import { UnsupportedContentError } from '@openkeep/content'
import type { ServerConfig } from './config'
import { Problem } from './problem'
import { registerRoutes } from './routes'
import { defaultSessionDays, requireActor, setSessionCookie } from './auth'
import { createSyncLifetime } from './sync-lifetime'
import { createAppWork, type AppWork } from './app-work'
import { describeOpenApi } from './openapi'

export type TypeBoxFastify = FastifyInstance<RawServerDefault, RawRequestDefaultExpression, RawReplyDefaultExpression, FastifyBaseLogger, TypeBoxTypeProvider>
export type Application = FastifyInstance & { runBackground: AppWork['run'] }

export async function buildApp(options: {
  db: Kysely<Database>
  config: ServerConfig
  logger?: FastifyServerOptions['logger']
}): Promise<Application> {
  const app = Fastify({
    logger: options.logger ? {
      ...(typeof options.logger === 'object' ? options.logger : {}),
      serializers: {
        req: (request) => ({ method: request.method, route: request.routeOptions?.url ?? 'unmatched' }),
        err: (error) => ({ type: error.name, code: error.code, message: 'Request failed', stack: '' })
      }
    } : false,
    trustProxy: options.config.trustProxy,
    bodyLimit: 1_048_576,
    genReqId: () => crypto.randomUUID()
  }).withTypeProvider<TypeBoxTypeProvider>()
  app.decorate('openkeepSessionDays', options.config.sessionDays ?? defaultSessionDays)
  app.decorateRequest('openkeepAccountId', null)
  app.decorateRequest('openkeepRenewedSession', null)
  const streams = createSyncLifetime()
  const work = createAppWork((task, error) => app.log.error({ err: error, task }, 'Background work deferred'))
  app.decorate('runBackground', work.run)
  app.addHook('preClose', async () => { await streams.close() })
  app.addHook('onClose', async () => { await streams.close() })
  app.addHook('onClose', async () => { await work.close() })
  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/v1/')) return
    const headers = (route.schema?.headers ?? { type: 'object', properties: {} }) as { properties: Record<string, unknown> }
    route.schema = { ...route.schema, headers: { ...headers, properties: {
      ...headers.properties,
      'openkeep-account-id': { type: 'string', minLength: 1, maxLength: 128, description: 'Expected authenticated account. A mismatch returns ACCOUNT_CHANGED before account data is read or changed.' }
    } } }
  })
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.openkeepAccountId) reply.header('openkeep-account-id', request.openkeepAccountId)
    if (request.openkeepRenewedSession && reply.statusCode < 400 && !reply.hasHeader('set-cookie')) {
      setSessionCookie(reply, request.openkeepRenewedSession.raw, options.config, request.openkeepRenewedSession.expiresAt)
    }
    if (!reply.hasHeader('x-content-type-options')) reply.header('x-content-type-options', 'nosniff')
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'no-referrer')
    if (!reply.hasHeader('x-frame-options')) reply.header('x-frame-options', 'DENY')
    if (!reply.hasHeader('permissions-policy')) reply.header('permissions-policy', 'camera=(), geolocation=(), microphone=(self)')
    if (!reply.hasHeader('content-security-policy') && !request.url.startsWith('/api/docs')) {
      reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
    }
    return payload
  })

  await app.register(cookie)
  await app.register(multipart, { limits: { fileSize: 64 * 1024, fields: 3, files: 0 } })
  await app.register(rateLimit, { global: false })
  app.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp', 'audio/webm', 'audio/ogg', 'audio/mp4', 'video/webm', 'video/mp4', 'application/zip', 'application/octet-stream'], { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  await app.register(swagger, {
    transformObject: describeOpenApi,
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Pinlea API',
        version: '0.1.0',
        description: 'Experimental private-development API. All durable application operations use this API.'
      },
      servers: [{ url: options.config.baseUrl }]
    }
  })
  await app.register(swaggerUi, { routePrefix: '/api/docs', uiHooks: {
    onRequest: async (request) => { await requireActor(options.db, request) }
  } })

  app.addHook('onRequest', async (request) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
    const contentType = request.headers['content-type']
    const isBinaryUploadPath = /^\/api\/v1\/uploads\/[^/]+\/content(?:\?.*)?$/.test(request.url)
    const isBinaryImportPath = /^\/api\/v1\/imports(?:\/preview)?(?:\?.*)?$/.test(request.url)
    const binaryUpload = isBinaryUploadPath && /^(image\/(png|jpeg|webp)|audio\/(webm|ogg|mp4)|video\/(webm|mp4))/.test(contentType ?? '')
    const binaryImport = isBinaryImportPath && /^(application\/(zip|octet-stream))/.test(contentType ?? '')
    const sharedCapture = request.url === '/share' && contentType?.startsWith('multipart/form-data')
    if ((isBinaryUploadPath && !binaryUpload) || (isBinaryImportPath && !binaryImport)) {
      throw new Problem(415, 'UNSUPPORTED_MEDIA_TYPE', isBinaryUploadPath ? 'Provide a supported image or audio Content-Type header.' : 'Use application/zip or application/octet-stream for archive imports.')
    }
    if (contentType && !contentType.startsWith('application/json') && !binaryUpload && !binaryImport && !sharedCapture) {
      throw new Problem(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json for this request.')
    }
    if (request.headers.authorization || sharedCapture) return
    const origin = request.headers.origin
    const expected = new URL(options.config.baseUrl).origin
    if (!origin || origin !== expected) {
      throw new Problem(403, 'ORIGIN_REJECTED', 'State-changing browser requests must use the configured Pinlea origin.')
    }
  })

  app.setErrorHandler((error, request, reply) => {
    const validation = typeof error === 'object' && error && 'validation' in error && error.validation
    const fields = Array.isArray(validation)
      ? Object.fromEntries(validation.map((item) => [item.instancePath || 'request', item.message ?? 'Invalid value']))
      : undefined
    const statusCode = typeof error === 'object' && error && 'statusCode' in error ? Number(error.statusCode) : 500
    const problem = error instanceof Problem
      ? error
      : error instanceof UnsupportedContentError
        ? new Problem(422, 'UNSUPPORTED_CONTENT', error.message, false)
        : validation
        ? new Problem(400, 'INVALID_REQUEST', 'The request does not match the API schema.', false, fields)
        : statusCode === 413
          ? new Problem(413, 'PAYLOAD_TOO_LARGE', 'The request body exceeds the 1 MiB limit.', false)
          : statusCode === 415
            ? new Problem(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json for this request.', false)
            : statusCode === 429
              ? new Problem(429, 'RATE_LIMITED', 'Too many attempts. Wait before trying again.', true)
              : statusCode === 400
                ? new Problem(400, 'INVALID_REQUEST', 'The request body or parameters are invalid.', false)
                : new Problem(500, 'INTERNAL_ERROR', 'The request could not be completed.', true)
    if (problem.statusCode === 500) {
      request.log.error({ err: error, requestId: request.id }, 'Request failed')
    }
    reply.code(problem.statusCode).send({
      code: problem.code,
      message: problem.message,
      requestId: request.id,
      retryable: problem.retryable,
      ...(problem.fields ? { fields: problem.fields } : {})
    })
  })

  registerRoutes(app, options.db, options.config, streams, work)
  if (options.config.staticRoot) {
    await app.register(fastifyStatic, { root: options.config.staticRoot, prefix: '/' })
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply.sendFile('index.html')
      }
      reply.code(404).send({
        code: 'NOT_FOUND', message: 'The requested resource was not found.',
        requestId: request.id, retryable: false
      })
    })
  }
  return app as unknown as Application
}
