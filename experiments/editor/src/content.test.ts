import { describe, expect, it } from 'vitest'
import corpus from '../acceptance-corpus.json'
import { documentToMarkdown, markdownToDocument } from './content'

describe('supported Markdown corpus', () => {
  it.each(corpus)('$id preserves content and formatting', ({ markdown, expectedMarkdown }) => {
    const document = markdownToDocument(markdown)
    const serialized = documentToMarkdown(document)

    expect(serialized).toBe(expectedMarkdown)
    expect(markdownToDocument(serialized)).toEqual(document)
  })
})

describe('unsupported input', () => {
  it.each([
    ['script', '<script>window.compromised = true</script>'],
    ['image', '![private image](https://example.com/private.png)'],
    ['third-level heading', '### Not supported'],
    ['horizontal rule', 'Before\n\n---\n\nAfter'],
    ['task syntax', '- [ ] Convert explicitly'],
    ['unsafe link', '[click](javascript:alert(1))'],
    ['underline attributes', '<u class="unsafe">text</u>'],
    ['nested unsupported HTML', '- Safe item\n- <iframe src="https://example.com"></iframe>'],
    ['HTML inside a table', '| Value |\n| --- |\n| <img src=x onerror=alert(1)> |'],
  ])('rejects %s without dropping it', (_name, markdown) => {
    expect(() => markdownToDocument(markdown)).toThrowError(/unsupported/i)
  })
})
