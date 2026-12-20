import { marked, type Tokens } from 'marked'
import { emptyDocument, UnsupportedContentError, validateContent, type ContentDocument } from './document'

export type ChecklistItem = {
  id: string
  text: string
  checked: boolean
  parentId: string | null
}

export function validateChecklist(items: ChecklistItem[]) {
  if (items.length > 1000) throw new UnsupportedContentError('a checklist can contain at most 1000 items')
  const ids = new Set<string>()
  for (const item of items) {
    if (!item.id || item.text.length > 5000 || ids.has(item.id)) {
      throw new UnsupportedContentError('checklist item IDs must be unique and text is limited to 5000 characters')
    }
    if (item.parentId && !ids.has(item.parentId)) {
      throw new UnsupportedContentError('a checklist parent must be an earlier item')
    }
    ids.add(item.id)
  }
  return items
}

function plainItemText(item: Tokens.ListItem) {
  const textToken = item.tokens?.find((token) => token.type === 'text')
  if (!textToken || !('tokens' in textToken)) throw new UnsupportedContentError('checklist item text is missing')
  if (textToken.tokens?.some((token) => !['text', 'escape'].includes(token.type))) {
    throw new UnsupportedContentError('checklist conversion supports plain item text only')
  }
  return textToken.tokens?.map((token) => token.raw).join('').trim() ?? ''
}

export function markdownToChecklist(markdown: string, noteId: string, identity: number | { operationId: string }): ChecklistItem[] {
  const tokens = marked.lexer(markdown).filter((token) => token.type !== 'space')
  if (tokens.length !== 1 || tokens[0]?.type !== 'list' || tokens[0].ordered) {
    throw new UnsupportedContentError('conversion requires one unordered task list and no other content')
  }
  const items: ChecklistItem[] = []
  const parents: string[] = []
  const namespace = typeof identity === 'number' ? identity : `op-${identity.operationId}`
  function addItems(list: Tokens.List, depth: number) {
    if (list.ordered) throw new UnsupportedContentError('ordered lists are not supported during checklist conversion')
    for (const item of list.items) {
      if (!item.task) throw new UnsupportedContentError('every list item must be a task')
      if (depth === 0) parents.length = 0
      else if (!parents[depth - 1]) throw new UnsupportedContentError('checklist indentation cannot skip a level')
      const id = `${noteId}:item:${namespace}:${items.length}`
      items.push({
        id,
        text: plainItemText(item),
        checked: Boolean(item.checked),
        parentId: depth === 0 ? null : parents[depth - 1]!
      })
      parents[depth] = id
      parents.length = depth + 1
      for (const nested of item.tokens?.filter((token) => token.type === 'list') ?? []) {
        addItems(nested as Tokens.List, depth + 1)
      }
      const unsupported = item.tokens?.find((token) => !['checkbox', 'text', 'list', 'space'].includes(token.type))
      if (unsupported) throw new UnsupportedContentError('task items cannot contain other block content')
    }
  }
  addItems(tokens[0] as Tokens.List, 0)
  return validateChecklist(items)
}

export function checklistToDocument(items: ChecklistItem[]): ContentDocument {
  validateChecklist(items)
  const depths = new Map<string, number>()
  const paragraphs: Array<{ type: 'paragraph'; content?: Array<{ type: 'text'; text: string }> }> = []
  for (const item of items) {
    const depth = item.parentId ? (depths.get(item.parentId) ?? 0) + 1 : 0
    depths.set(item.id, depth)
    const text = `${'  '.repeat(Math.min(depth, 5))}${item.text}`.trimEnd()
    if (text) paragraphs.push({ type: 'paragraph', content: [{ type: 'text', text }] })
  }
  if (!paragraphs.length) return emptyDocument()
  return validateContent({ version: 1, document: { type: 'doc', content: paragraphs } })
}
