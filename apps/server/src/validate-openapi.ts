import { Validator } from '@seriousme/openapi-schema-validator'

const validator = new Validator()
const result = await validator.validate('./openapi/openapi.json')
if (!result.valid) {
  console.error(result.errors)
  process.exit(1)
}
console.log(`Validated OpenAPI ${validator.version}`)
