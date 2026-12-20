import { getSchema, type JSONContent } from '@tiptap/core'
import { TableKit } from '@tiptap/extension-table'
import { Markdown, MarkdownManager } from '@tiptap/markdown'
import { Node } from '@tiptap/pm/model'
import { StarterKit } from '@tiptap/starter-kit'
import { marked, type Token } from 'marked'

export type ContentDocument = {
  version: 1
  document: JSONContent & { type: 'doc' }
}

export class UnsupportedContentError extends Error {
  constructor(message: string) {
    super(`Unsupported content: ${message}`)
    this.name = 'UnsupportedContentError'
  }
}

function isAllowedLink(href: string) {
  const normalized = href.trim().toLowerCase()
  return normalized.startsWith('https://') || normalized.startsWith('http://') || normalized.startsWith('mailto:')
}

export const editorExtensions = [
  StarterKit.configure({
    heading: { levels: [1, 2, 3] },
    horizontalRule: false,
    link: { openOnClick: false, autolink: true, linkOnPaste: true, isAllowedUri: (url) => isAllowedLink(url) }
  }),
  TableKit,
  Markdown
]

const manager = new MarkdownManager({ extensions: editorExtensions })
const schema = getSchema(editorExtensions)
const supportedTokenTypes = new Set([
  'blockquote', 'br', 'code', 'codespan', 'del', 'em', 'escape', 'heading', 'html',
  'link', 'list', 'list_item', 'paragraph', 'space', 'strong', 'table', 'text'
])

function validateToken(token: Token) {
  if (!supportedTokenTypes.has(token.type)) {
    throw new UnsupportedContentError(`${token.type} is outside the supported subset`)
  }
  if (token.type === 'heading' && token.depth > 3) {
    throw new UnsupportedContentError('only heading levels 1, 2 and 3 are allowed')
  }
  if (token.type === 'html' && token.raw !== '<u>' && token.raw !== '</u>') {
    throw new UnsupportedContentError('only bare <u> and </u> HTML tags are allowed')
  }
  if (token.type === 'link' && !isAllowedLink(token.href)) {
    throw new UnsupportedContentError('only HTTP, HTTPS and mailto links are allowed')
  }
  if (token.type === 'list_item' && token.task) {
    throw new UnsupportedContentError('task lists require explicit checklist conversion')
  }
  if ('tokens' in token) token.tokens?.forEach(validateToken)
  if (token.type === 'list') token.items.forEach(validateToken)
  if (token.type === 'table') {
    ;[...token.header, ...token.rows.flat()].forEach((cell) => cell.tokens.forEach(validateToken))
  }
}

function hasOnlyDefaultAttrs(node: JSONContent, defaults: Record<string, unknown> = {}) {
  return Object.entries(node.attrs ?? {}).every(([key, value]) => key in defaults && defaults[key] === value)
}

function hasSupportedCellAttrs(node: JSONContent) {
  return Object.entries(node.attrs ?? {}).every(([key, value]) => {
    if (key === 'align') return value === null || value === 'left' || value === 'center' || value === 'right'
    return (key === 'colspan' || key === 'rowspan') ? value === 1 : key === 'colwidth' && value === null
  })
}

function validateTable(node: JSONContent) {
  const rows = node.content ?? []
  if (!hasOnlyDefaultAttrs(node) || rows.length === 0 || rows.some((row) => row.type !== 'tableRow' || !hasOnlyDefaultAttrs(row))) {
    throw new UnsupportedContentError('table structure is outside the supported subset')
  }

  const cellsByRow = rows.map((row) => row.content ?? [])
  const columnCount = cellsByRow[0]?.length ?? 0
  if (columnCount === 0 || cellsByRow.some((cells) => cells.length !== columnCount)) {
    throw new UnsupportedContentError('table rows must have the same number of cells')
  }

  for (const [rowIndex, cells] of cellsByRow.entries()) {
    const expectedCellType = rowIndex === 0 ? 'tableHeader' : 'tableCell'
    for (const cell of cells) {
      if (cell.type !== expectedCellType || !hasSupportedCellAttrs(cell)) {
        throw new UnsupportedContentError('table cells cannot use spans or unsupported attributes')
      }
      if (cell.content?.length !== 1 || cell.content[0]?.type !== 'paragraph') {
        throw new UnsupportedContentError('table cells must contain one paragraph')
      }
    }
  }
}

const MAX_DOCUMENT_DEPTH = 64

function validateDocumentSemantics(node: JSONContent, depth = 0) {
  if (depth > MAX_DOCUMENT_DEPTH) {
    throw new UnsupportedContentError('document nesting exceeds the maximum depth')
  }
  if (node.type === 'heading' && ![1, 2, 3].includes(Number(node.attrs?.level ?? 1))) {
    throw new UnsupportedContentError('only heading levels 1, 2 and 3 are allowed')
  }
  if (node.type === 'table') validateTable(node)
  node.content?.forEach((child) => validateDocumentSemantics(child, depth + 1))
}

export function emptyDocument(): ContentDocument {
  return { version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } }
}

export function markdownToContent(markdown: string): ContentDocument {
  if (!markdown.trim()) return emptyDocument()
  marked.lexer(markdown).forEach(validateToken)
  const document = manager.parse(markdown)
  validateDocumentSemantics(document)
  try {
    Node.fromJSON(schema, document).check()
  } catch {
    throw new UnsupportedContentError('the document does not match the restricted schema')
  }
  return { version: 1, document: document as JSONContent & { type: 'doc' } }
}

function validateJsonNode(node: JSONContent, depth = 0) {
  if (depth > MAX_DOCUMENT_DEPTH) {
    throw new UnsupportedContentError('document nesting exceeds the maximum depth')
  }
  for (const mark of node.marks ?? []) {
    if (mark.type === 'link' && !isAllowedLink(String(mark.attrs?.href ?? ''))) {
      throw new UnsupportedContentError('only HTTP, HTTPS and mailto links are allowed')
    }
  }
  node.content?.forEach((child) => validateJsonNode(child, depth + 1))
}

export function validateCanonicalContent(content: ContentDocument): ContentDocument {
  if (content.version !== 1 || content.document?.type !== 'doc') {
    throw new UnsupportedContentError('the document must use content version 1')
  }
  try {
    Node.fromJSON(schema, content.document).check()
  } catch {
    throw new UnsupportedContentError('the document does not match the restricted schema')
  }
  validateJsonNode(content.document)
  return content
}

export function validateContent(content: ContentDocument): ContentDocument {
  validateCanonicalContent(content)
  validateDocumentSemantics(content.document)
  return content
}

export function contentToMarkdown(content: ContentDocument): string {
  validateContent(content)
  return manager.serialize(content.document)
}

export function contentToPlainText(content: ContentDocument): string {
  validateCanonicalContent(content)
  const lines: string[] = []
  function visit(node: JSONContent, depth = 0) {
    if (depth > MAX_DOCUMENT_DEPTH) {
      throw new UnsupportedContentError('document nesting exceeds the maximum depth')
    }
    if (node.type === 'text' && node.text) lines.push(node.text)
    if (node.type === 'hardBreak') lines.push('\n')
    node.content?.forEach((child) => visit(child, depth + 1))
    if (['paragraph', 'heading', 'listItem', 'tableRow', 'blockquote', 'codeBlock'].includes(node.type ?? '')) {
      lines.push('\n')
    }
  }
  visit(content.document)
  return lines.join('').replace(/\n{3,}/g, '\n\n').trim()
}
