import { ChecklistItemSchema, routeSchemas } from '@openkeep/contracts'

const fields = routeSchemas.createNote.body.properties
const titleLimit = fields.title.maxLength!
export const checklistLimit = fields.checklist.maxItems!
export const itemTextLimit = ChecklistItemSchema.properties.text.maxLength!

export { exceedsTitleLimit } from '@openkeep/contracts'

export const titleHint = `Shorten the title to ${titleLimit.toLocaleString('en-US')} characters or fewer.`
export const checklistHint = `A checklist can have up to ${checklistLimit.toLocaleString('en-US')} items. Remove an item before adding another.`
export const itemTextHint = `Shorten this item to ${itemTextLimit.toLocaleString('en-US')} characters or fewer to save it.`
