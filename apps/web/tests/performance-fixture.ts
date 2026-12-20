import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import type { createDatabase } from '@openkeep/db'
import { createAccount } from '../../server/src/accounts'
import { createLabel } from '../../server/src/labels'
import { completeUpload, createUpload, writeUploadContent } from '../../server/src/media'

export async function seedPerformanceFixture(db: ReturnType<typeof createDatabase>, mediaRoot: string, audioPath = resolve('../server/tests/fixtures/synthetic-tone.webm')) {
  const user = await createAccount(db, { username: 'performance', displayName: 'Synthetic performance account', password: 'synthetic-performance-password' })
  const ownerId = user.id
  const labels: Array<Awaited<ReturnType<typeof createLabel>>> = []
  for (const name of ['Work', 'Home', 'Recipes', 'Projects', 'Reading', 'Travel', 'Práce', 'Nápady', 'Garden', 'Planning', 'Music', 'Archive']) labels.push(await createLabel(db, ownerId, name, randomUUID()))
  async function upload(content: Buffer, filename: string, mediaType: string, kind: 'image' | 'audio') {
    const result = await createUpload(db, ownerId, { filename, mediaType, kind, size: content.length }, randomUUID(), mediaRoot)
    await writeUploadContent(db, ownerId, result.uploadId, content, mediaRoot)
    await completeUpload(db, ownerId, result.uploadId, randomUUID(), mediaRoot)
    return result.uploadId
  }
  const image = await upload(await sharp({ create: { width: 256, height: 192, channels: 3, background: '#6591a8' } }).png().toBuffer(), 'synthetic-board-image.png', 'image/png', 'image')
  const audio = await upload(await readFile(audioPath), 'synthetic-audio.webm', 'audio/webm', 'audio')
  const now = Date.now()
  let textBytes = 0
  const reminderNotes: string[] = []
  for (let start = 0; start < 10_000; start += 250) {
    const values = Array.from({ length: 250 }, (_, offset) => {
      const index = start + offset
      const id = randomUUID()
      const checklist = index % 5 === 0
      const topic = ['Project workshop', 'Výlet a čaj', 'Recipe notebook', 'Book notes', 'Home planning'][index % 5]!
      const title = `${topic} ${String(index).padStart(5, '0')}`
      const text = `${index % 250 === 0 ? `needle${String(index).padStart(5, '0')} ` : ''}${title}\n` +
        'Synthetic working notes with concrete next steps, a few observations and an explanation of the decision. Čaj po práci, úkoly na zítra a poznámky k projektu. '.repeat(3 + index % 5) +
        (index % 13 === 0 ? '\nReference: https://example.com/synthetic/reference' : '')
      textBytes += Buffer.byteLength(text)
      const items = checklist ? Array.from({ length: 6 }, (_, item) => ({ id: `${id}:${item}`, text: `${item === 0 ? text : 'Synthetic task'} ${item + 1}`, checked: item < index % 4, parentId: item === 2 ? `${id}:1` : null })) : null
      const drawing = index % 100 === 0 ? { version: 1, width: 640, height: 480, backgroundAttachmentId: null, strokes: [{ id: 'fixture-stroke', tool: 'pen', color: '#355f39', size: 4, points: [{ x: 10, y: 20 }, { x: 100, y: 140 }] }] } : null
      if (index % 50 === 0) reminderNotes.push(id)
      return { owner_id: ownerId, id, type: checklist ? 'checklist' as const : 'text' as const, title,
        document: checklist ? undefined : JSON.stringify({ version: 1, document: { type: 'doc', content: text.split('\n').map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] })) } }),
        checklist: items ? JSON.stringify(items) : undefined, plain_text: items ? items.map((item) => item.text).join('\n') : text,
        color: ['neutral', 'mint', 'ocean', 'amber', 'coral'][index % 5]!, background: index % 19 === 0 ? 'dots' : null,
        pinned: index % 33 === 0, archived: index % 10 === 0, trashed_at: index % 97 === 0 ? new Date(now - 86_400_000) : null,
        label_ids: [labels[index % labels.length]!.id], rank: index,
        attachment_ids: [...(index % 20 === 0 ? [image] : []), ...(index % 100 === 1 ? [audio] : [])],
        audio_attachment_id: index % 100 === 1 ? audio : null, drawing: drawing ? JSON.stringify(drawing) : undefined,
        extracted_text: index % 20 === 0 ? 'Synthetic OCR: workshop supplies and travel details' : '',
        created_at: new Date(now - index * 90_000), updated_at: new Date(now - index * 60_000) }
    })
    await db.insertInto('notes').values(values).execute()
  }
  for (const noteId of reminderNotes) await db.insertInto('reminders').values({ owner_id: ownerId, id: randomUUID(), note_id: noteId,
    local_date_time: '2050-05-01T10:00', time_zone: 'Europe/Prague', next_occurrence_at: new Date('2050-05-01T08:00Z'), status: 'scheduled' }).execute()
  return { ownerId, notes: 10_000, checklistNotes: 2000, imageNotes: 500, audioNotes: 100, drawingNotes: 100, reminders: reminderNotes.length, labels: labels.length, textBytes }
}
