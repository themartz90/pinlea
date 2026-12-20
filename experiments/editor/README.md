# Editor feasibility experiment

This is a disposable CP01 harness, not the OpenKeep application. It checks Tiptap's restricted rich-text schema, Markdown conversion, source-mode recovery, paste handling, composition input, and undo/redo. It stores nothing and uses no hosted editor service.

## Run locally

Tested on Windows with Node.js 24.6.0 and pnpm 11.22.0.

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
pnpm exec playwright install chromium
pnpm test:browser
```

`pnpm dev` starts the harness on Vite's local development address. The browser tests run every scenario with desktop and Pixel 5 emulation. Composition uses Chromium's input pipeline; this is not a test of a physical phone's on-screen keyboard.

## Settled content subset

The authoritative value for CP03 is a version 1 envelope containing a restricted ProseMirror JSON document. Markdown, HTML, and plain text are adapters or derived output, not separate writable copies.

Supported source Markdown:

- paragraphs, H1/H2, bold, italic, underline, strike, links, ordered and unordered lists, quotations, inline code, fenced code, and simple tables;
- Unicode, including Czech text and emoji;
- bare `<u>` and `</u>` tags for underline;
- HTTP, HTTPS, and `mailto:` links.

The adapter rejects unsupported input before conversion. This includes other raw HTML, scripts, images, task-list syntax, headings below H2, horizontal rules, unsafe link schemes, and underline tags with attributes. Nested tokens are checked too. A failed source conversion leaves the exact source draft in place and keeps the last valid rich document unchanged.

Simple table cells contain one inline-formatted line. The serializer pads columns and can add surrounding blank lines. These whitespace changes are allowed; the resulting document must be semantically identical. Arbitrary Markdown or HTML round-trip fidelity is explicitly not supported.

Pasted HTML goes through Tiptap's restricted schema. Supported marks such as bold remain, while unsafe elements and attributes are removed. Source-mode raw HTML follows the stricter rejection rule above. CP03 must add user-facing feedback when a paste removes content the user might expect to keep.

## Checklist conversion decision

Task syntax in a text note never changes its type implicitly. The Markdown adapter rejects it so the syntax cannot disappear during a normal rich/source switch.

CP03 may offer an explicit conversion preview for a document containing one task list and no other content. The preview must show the complete result and reject mixed lists, formatting that checklist item text cannot represent, invalid indentation, or any other content that would be dropped. Conversion preserves item text, checked state, order, and parent relationships. Each parent is the nearest preceding item at one less indentation level; the first item must be at the root, and indentation cannot skip a level.

Applying conversion generates stable item IDs and keeps a recoverable copy of the original text document. Exporting a checklist as a Markdown task list is a derived output and does not change the note type.

## Dependencies and licenses

The experiment pins Tiptap 3.33.1, React 19.3.1, Marked 18.2.0, Vite 8.3.8, Vitest 5.1.0, and Playwright 1.65.0. The installed Tiptap, React, Marked, Vite, and Vitest packages are MIT-licensed; Playwright is Apache-2.0. `pnpm licenses list` also reports BSD, ISC, MPL-2.0, and BlueOak-1.0.0 transitive licenses. No paid or hosted editor component is present.
