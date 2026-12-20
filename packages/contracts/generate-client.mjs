import { writeFile } from 'node:fs/promises'
import { URL } from 'node:url'
import openapiTS, { astToString, COMMENT_HEADER } from 'openapi-typescript'
import ts from 'typescript'

const ast = await openapiTS(new URL('../../apps/server/openapi/openapi.json', import.meta.url), {
  transform(schema) {
    if (schema.type === 'string' && schema.format === 'binary') return ts.factory.createTypeReferenceNode('Blob')
  }
})
await writeFile(new URL('src/generated/api.ts', import.meta.url), COMMENT_HEADER + astToString(ast))
