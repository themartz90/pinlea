import { getSchema, type JSONContent } from '@tiptap/core'
import { TableKit } from '@tiptap/extension-table'
import { Markdown, MarkdownManager } from '@tiptap/markdown'
import { StarterKit } from '@tiptap/starter-kit'
import { Node } from '@tiptap/pm/model'
import { marked, type Token, type Tokens } from 'marked'

export class UnsupportedMarkdownError extends Error {
  constructor(message: string) {
    super(`Unsupported Markdown: ${message}`)
    this.name = 'UnsupportedMarkdownError'
  }
}

const supportedTokenTypes = new Set([
  'blockquote',
  'br',
  'code',
  'codespan',
  'del',
  'em',
  'escape',
  'heading',
  'html',
  'link',
  'list',
  'list_item',
  'paragraph',
  'space',
  'strong',
  'table',
  'text',
])

function isAllowedLink(href: string) {
  const normalized = href.trim().toLowerCase()
  return normalized.startsWith('https://') || normalized.startsWith('http://') || normalized.startsWith('mailto:')
}

function validateLink(token: Tokens.Link) {
  if (!isAllowedLink(token.href)) {
    throw new UnsupportedMarkdownError('only HTTP, HTTPS and mailto links are allowed')
  }
}

function validateToken(token: Token) {
  if (!supportedTokenTypes.has(token.type)) {
    throw new UnsupportedMarkdownError(`${token.type} is outside the supported subset`)
  }

  if (token.type === 'heading' && token.depth > 2) {
    throw new UnsupportedMarkdownError('only heading levels 1 and 2 are allowed')
  }
  if (token.type === 'html' && token.raw !== '<u>' && token.raw !== '</u>') {
    throw new UnsupportedMarkdownError('only bare <u> and </u> HTML tags are allowed')
  }
  if (token.type === 'link') {
    validateLink(token as Tokens.Link)
  }
  if (token.type === 'list_item' && token.task) {
    throw new UnsupportedMarkdownError('task lists require explicit checklist conversion')
  }

  if ('tokens' in token) token.tokens?.forEach(validateToken)
  if (token.type === 'list') token.items.forEach(validateToken)
  if (token.type === 'table') {
    ;[...token.header, ...token.rows.flat()].forEach((cell) => cell.tokens.forEach(validateToken))
  }
}

export const editorExtensions = [
  StarterKit.configure({
    heading: { levels: [1, 2] },
    horizontalRule: false,
    link: {
      openOnClick: false,
      isAllowedUri: (url) => isAllowedLink(url),
    },
  }),
  TableKit,
  Markdown,
]

const manager = new MarkdownManager({ extensions: editorExtensions })
const schema = getSchema(editorExtensions)

export function markdownToDocument(markdown: string): JSONContent {
  marked.lexer(markdown).forEach(validateToken)
  const document = manager.parse(markdown)
  Node.fromJSON(schema, document).check()
  return document
}

export function documentToMarkdown(document: JSONContent): string {
  Node.fromJSON(schema, document).check()
  return manager.serialize(document)
}
