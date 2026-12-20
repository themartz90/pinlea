import { describe, expect, it } from 'vitest'
import {
  checklistToDocument,
  contentToMarkdown,
  contentToPlainText,
  markdownToChecklist,
  markdownToContent,
  validateContent,
  validateChecklist,
  emptyDrawing,
  validateDrawing
} from '../src'

const corpus = [
  '# Nákupní seznam\n\n## Dnes\n\n**tučně**, *kurzíva*, <u>podtržení</u> a ~~škrtnutí~~.',
  '1. První\n   - Vnořené\n   - Druhé\n2. Poslední',
  '> Poznámka s `inlineCode()`.\n\n```ts\nconst greeting = \'Přihlášení\'\n```',
  '| Místo | Stav |\n| --- | --- |\n| Praha | Hotovo |',
  '[Projekt](https://example.com/docs) 🚀\n\nNapiš na [podporu](mailto:support@example.com).'
]

describe('versioned content', () => {
  it.each(corpus)('preserves supported Markdown semantics: %s', (markdown) => {
    const content = markdownToContent(markdown)
    const serialized = contentToMarkdown(content)
    expect(markdownToContent(serialized)).toEqual(content)
    expect(contentToPlainText(content).length).toBeGreaterThan(0)
  })

  it.each([1, 2, 3])('accepts heading level %i through JSON and Markdown', (level) => {
    const markdown = `${'#'.repeat(level)} Heading`
    const fromMarkdown = markdownToContent(markdown)
    expect(fromMarkdown.document.content?.[0]?.attrs?.level).toBe(level)
    expect(markdownToContent(contentToMarkdown(fromMarkdown))).toEqual(fromMarkdown)
    expect(validateContent(fromMarkdown)).toEqual(fromMarkdown)
  })

  it('rejects a canonical heading level that the Markdown parser does not support', () => {
    const content = markdownToContent('# Heading')
    content.document.content![0]!.attrs = { level: 4 }
    expect(() => validateContent(content)).toThrowError(/heading levels 1, 2 and 3/i)
  })

  it('accepts simple rectangular tables and rejects table semantics Markdown cannot preserve', () => {
    const content = markdownToContent('| A | B |\n| --- | --- |\n| x | y |')
    expect(markdownToContent(contentToMarkdown(content))).toEqual(content)
    const alignedTable = markdownToContent('| A | B |\n| :--- | ---: |\n| x | y |')
    expect(markdownToContent(contentToMarkdown(alignedTable))).toEqual(alignedTable)

    const spanningCell = structuredClone(content)
    spanningCell.document.content![0]!.content![0]!.content![0]!.attrs = { colspan: 2 }
    expect(() => contentToMarkdown(spanningCell)).toThrowError(/table/i)

    const sizedCell = structuredClone(content)
    sizedCell.document.content![0]!.content![0]!.content![0]!.attrs = { colwidth: [120] }
    expect(() => contentToMarkdown(sizedCell)).toThrowError(/table/i)

    const attributedTable = structuredClone(content)
    attributedTable.document.content![0]!.attrs = { layout: 'fixed' }
    expect(() => contentToMarkdown(attributedTable)).toThrowError(/table/i)

    const raggedRows = structuredClone(content)
    raggedRows.document.content![0]!.content![1]!.content!.pop()
    expect(() => contentToMarkdown(raggedRows)).toThrowError(/table/i)

    const multipleBlocks = structuredClone(content)
    multipleBlocks.document.content![0]!.content![1]!.content![0]!.content!.push({ type: 'paragraph' })
    expect(() => contentToMarkdown(multipleBlocks)).toThrowError(/table/i)
  })

  it('normalizes empty Markdown and rejects unsafe canonical links', () => {
    expect(markdownToContent('')).toEqual({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph' }] } })
    expect(() => markdownToContent('# Safe')).not.toThrow()
    expect(() => markdownToContent('# Safe')).toBeDefined()
    expect(() => {
      const content = markdownToContent('Safe')
      content.document.content![0]!.content![0]!.marks = [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]
      return contentToMarkdown(content)
    }).toThrowError(/only HTTP/i)
  })

  it.each([
    '<script>window.compromised = true</script>',
    '![private image](https://example.com/private.png)',
    '#### Unsupported',
    '- [ ] Explicit conversion only',
    '[unsafe](javascript:alert(1))',
    '<u class="unsafe">text</u>'
  ])('rejects unsupported input: %s', (markdown) => {
    expect(() => markdownToContent(markdown)).toThrowError(/unsupported content/i)
  })

  it('rejects excessively nested JSON documents before overflowing the stack', () => {
    let inner: Record<string, unknown> = { type: 'paragraph', content: [{ type: 'text', text: 'Deep' }] }
    for (let depth = 0; depth < 80; depth += 1) {
      inner = { type: 'blockquote', content: [inner] }
    }
    const document = { version: 1 as const, document: { type: 'doc' as const, content: [inner] } }
    expect(() => validateContent(document)).toThrowError(/maximum depth/i)
    expect(() => contentToPlainText(document)).toThrowError(/maximum depth/i)
  })
})

describe('checklists', () => {
  it('converts an explicit task list with stable IDs, state, order, and parents', () => {
    const items = markdownToChecklist('- [ ] Parent\n  - [x] Child\n- [ ] Next', 'note-1', 3)
    expect(items).toEqual([
      { id: 'note-1:item:3:0', text: 'Parent', checked: false, parentId: null },
      { id: 'note-1:item:3:1', text: 'Child', checked: true, parentId: 'note-1:item:3:0' },
      { id: 'note-1:item:3:2', text: 'Next', checked: false, parentId: null }
    ])
  })

  it('rejects mixed or formatting-dropping conversions', () => {
    expect(() => markdownToChecklist('Before\n\n- [ ] Task', 'n', 1)).toThrow()
    expect(() => markdownToChecklist('- [ ] **Bold**', 'n', 1)).toThrow()
    expect(() => markdownToChecklist('- [ ] Parent\n  1. [ ] Ordered child', 'n', 1)).toThrow()
    expect(() => validateChecklist([{ id: 'child', text: 'Child', checked: false, parentId: 'missing' }])).toThrow()
    expect(() => validateChecklist([
      { id: 'same', text: 'One', checked: false, parentId: null },
      { id: 'same', text: 'Two', checked: false, parentId: null }
    ])).toThrow()
  })

  it('converts checklists back to valid text documents preserving indentation', () => {
    const doc = checklistToDocument([
      { id: 'a', text: 'Parent', checked: false, parentId: null },
      { id: 'b', text: 'Child', checked: true, parentId: 'a' }
    ])
    expect(validateContent(doc)).toEqual(doc)
    expect(contentToPlainText(doc)).toBe('Parent\n  Child')
    expect(contentToPlainText(checklistToDocument([]))).toBe('')
  })
})


describe('drawings', () => {
  it('validates editable strokes and rejects out-of-bounds or unsafe values', () => {
    const drawing = emptyDrawing()
    drawing.strokes.push({ id: 'stroke-1', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 10, y: 10, pressure: 0.5 }] })
    expect(validateDrawing(drawing)).toEqual(drawing)
    drawing.strokes[0]!.points[0]!.x = 700
    expect(() => validateDrawing(drawing)).toThrowError(/within the canvas/i)
  })
})
