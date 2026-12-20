import type { FastifyDynamicSwaggerOptions } from '@fastify/swagger'
import { sessionCookie } from './auth'

const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'audio/webm', 'audio/ogg', 'audio/mp4', 'video/webm', 'video/mp4']
const binary = { type: 'string', format: 'binary' }

// Describe transport details separately from the runtime Buffer and precondition checks.
export const describeOpenApi: NonNullable<FastifyDynamicSwaggerOptions['transformObject']> = (input) => {
  if (!('openapiObject' in input)) throw new Error('OpenKeep requires an OpenAPI document.')
  const document = structuredClone(input.openapiObject) as Record<string, any>
  document.components ??= {}
  document.components.securitySchemes = {
    sessionAuth: { type: 'apiKey', in: 'cookie', name: sessionCookie, description: 'A browser session. State-changing requests also require the configured Origin header.' },
    bearerAuth: { type: 'http', scheme: 'bearer', description: 'A personal token. Each operation enforces its listed x-required-scopes; tokens are never accepted in URLs.' }
  }
  document.security = [{ sessionAuth: [] }, { bearerAuth: [] }]
  for (const [path, item] of Object.entries(document.paths) as Array<[string, Record<string, any>]>) {
    for (const [method, operation] of Object.entries(item) as Array<[string, any]>) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue
      const publicRoute = path === '/api/v1/capabilities' || path === '/api/v1/auth/setup' || path === '/api/v1/auth/login'
      const sessionOnly = /^\/api\/v1\/(tokens|sessions)(\/|$)/.test(path) || ['/api/v1/auth/logout', '/api/v1/auth/rotate', '/api/v1/auth/password', '/api/v1/me/preferences'].includes(path) || (path === '/api/v1/me' && method === 'patch')
      if (publicRoute) operation.security = []
      else if (sessionOnly) operation.security = [{ sessionAuth: [] }]
      if (!publicRoute && !sessionOnly) {
        const access = method === 'get' ? 'read' : 'write'
        const scope = path.startsWith('/api/v1/imports') ? 'import' : path === '/api/v1/export' ? 'export'
          : /^\/api\/v1\/(attachments|uploads|jobs)(\/|$)/.test(path) ? `media:${access}`
            : /^\/api\/v1\/(reminders|notifications|push)(\/|$)/.test(path) ? `reminders:${access}`
              : /^\/api\/v1\/(notes|labels|search)(\/|$)/.test(path) || (path.startsWith('/api/v1/sync/') && !path.endsWith('/context')) ? `notes:${access}` : null
        if (scope) operation['x-required-scopes'] = path.endsWith('/link-preview') && method === 'post' ? ['notes:read', 'notes:write'] : [scope]
      }
      for (const parameter of operation.parameters ?? []) {
        if (parameter.in === 'header' && parameter.name.toLowerCase() === 'if-match') {
          const missingStatus = parameter.required ? 400 : 428
          parameter.required = true
          parameter.description = `Required current revision, optionally quoted. Missing preconditions return HTTP ${missingStatus} with a JSON problem body.`
        }
      }
      if (method !== 'get') {
        operation.parameters ??= []
        operation.parameters.push({ in: 'header', name: 'Origin', required: false, schema: { type: 'string', format: 'uri' }, description: 'Required for session-cookie or unauthenticated mutations. Must match the configured app origin. Bearer-authenticated requests do not require it.' })
      }
      if (method === 'post' && ['/api/v1/imports', '/api/v1/imports/preview'].includes(path)) {
        operation.requestBody = { required: true, description: 'The raw bounded ZIP archive, without a JSON or multipart wrapper.', content: Object.fromEntries(['application/zip', 'application/octet-stream'].map((type) => [type, { schema: binary }])) }
      }
      if (path === '/api/v1/uploads/{id}/content' && method === 'put') {
        operation.requestBody = { required: true, content: Object.fromEntries(mediaTypes.map((type) => [type, { schema: binary }])) }
      }
      const responseTypes = path.endsWith('/link-preview/image') ? ['image/jpeg'] : path === '/api/v1/attachments/{id}' ? mediaTypes : path === '/api/v1/attachments/{id}/thumbnail' ? ['image/webp'] : path === '/api/v1/export' ? ['application/zip'] : path === '/api/v1/sync/events' ? ['text/event-stream'] : null
      if (method === 'get' && responseTypes) {
        for (const status of path === '/api/v1/attachments/{id}' ? ['200', '206'] : ['200']) {
          const response = operation.responses[status]
          response.content = Object.fromEntries(responseTypes.map((type) => [type, { schema: type === 'text/event-stream' ? { type: 'string' } : binary }]))
          if (status === '206') response.headers = { ...response.headers, 'Content-Range': { schema: { type: 'string' }, description: 'The returned byte interval and full file size.' } }
          if (path === '/api/v1/attachments/{id}') response.headers = { ...response.headers, 'Accept-Ranges': { schema: { type: 'string', enum: ['bytes'] } } }
        }
        if (path === '/api/v1/attachments/{id}') {
          operation.parameters ??= []
          operation.parameters.push({ name: 'Range', in: 'header', required: false, schema: { type: 'string' }, description: 'One bytes=start-end range. Invalid ranges return HTTP 416 with a JSON problem body.' })
        }
      }
    }
  }
  return document
}
