import type { Pool } from 'pg'
import { bootstrap, getChanges, type NoteEvent } from '../src/protocol'

export class ReplayClient {
  cursor = 0
  epoch = 0
  notes = new Map<string, { revision: number; content: string }>()

  constructor(private readonly pool: Pool, private readonly ownerId: string) {}

  async bootstrap() {
    const snapshot = await bootstrap(this.pool, this.ownerId)
    this.cursor = snapshot.cursor
    this.epoch = snapshot.epoch
    this.notes = new Map(snapshot.notes.map((note) => [note.id, {
      revision: note.revision,
      content: note.content,
    }]))
  }

  async reconnect() {
    const events = await getChanges(this.pool, this.ownerId, this.epoch, this.cursor)
    this.apply(events)
  }

  apply(events: NoteEvent[]) {
    for (const event of events) {
      if (event.cursor <= this.cursor) continue
      if (event.kind === 'delete') {
        this.notes.delete(event.noteId)
      } else {
        this.notes.set(event.noteId, {
          revision: event.revision,
          content: event.content!,
        })
      }
      this.cursor = event.cursor
    }
  }
}
