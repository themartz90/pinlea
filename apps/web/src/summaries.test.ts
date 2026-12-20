import { expect, it } from 'vitest'
import { markdownToContent } from '@openkeep/content'
import type { Note } from '@openkeep/contracts'
import { summarize, summaryAfterChanges } from './summaries'

it('reindexes nested document changes when a named link keeps the same visible text', () => {
  const note: Note = { id: 'summary-fixture', title: 'Reference', type: 'text', document: markdownToContent('[Project page](https://example.test/docs)'),
    checklist: null, plainText: 'Project page', revision: 1, color: 'neutral', background: null, labelIds: [], attachmentIds: [], audioAttachmentId: null,
    drawing: null, extractedText: '', rank: 0, pinned: false, archived: false, trashed: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  const changed = summaryAfterChanges(note, { 'document.document.content': markdownToContent('Project page').document.content }, true)
  expect(changed.hasUrl).toBe(false)
  expect(changed.plainText).toBe('Project page')
  expect(changed.hasReminder).toBe(true)
  expect(summarize(note).hasUrl).toBe(true)
})
