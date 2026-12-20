import { performance } from 'node:perf_hooks'
import { createTestDatabase } from '@openkeep/db/testing'
import { createAccount } from '../src/accounts'
import { listNotes, searchNotes } from '../src/notes'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let database: Awaited<ReturnType<typeof createTestDatabase>>
let ownerId: string

beforeAll(async () => {
  database = await createTestDatabase()
  const owner = await createAccount(database.db, {
    username: 'performance', displayName: 'Performance', password: 'synthetic-performance-password'
  })
  ownerId = owner.id
  const now = new Date()
  for (let start = 0; start < 10_000; start += 500) {
    const values = Array.from({ length: 500 }, (_, index) => {
      const item = start + index
      const title = item === 5000 ? 'Needle in the local dataset' : `Synthetic note ${item}`
      return {
        owner_id: ownerId,
        id: `note-${item}`,
        type: 'text' as const,
        title,
        document: JSON.stringify({ version: 1, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] } }),
        plain_text: title,
        color: 'neutral',
        background: null,
        pinned: false,
        archived: false,
        trashed_at: null,
        label_ids: [],
        rank: 0,
        created_at: now,
        updated_at: now
      }
    })
    await database.db.insertInto('notes').values(values).execute()
  }
}, 120_000)

afterAll(async () => { await database.stop() })

describe('10,000-note working set', () => {
  it('keeps indexed search p95 under 200 ms on the test machine', async () => {
    const durations: number[] = []
    for (let index = 0; index < 25; index += 1) {
      const started = performance.now()
      const result = await searchNotes(database.db, ownerId, { q: 'needle', limit: 50 })
      durations.push(performance.now() - started)
      expect(result.notes).toHaveLength(1)
      expect(result.notes[0]!.title).toBe('Needle in the local dataset')
    }
    durations.sort((a, b) => a - b)
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1]!
    console.log(`CP06 10,000-note search p95: ${p95.toFixed(1)} ms`)
    expect(p95).toBeLessThan(200)
  })

  it('loads the first summary page without returning the full dataset', async () => {
    const result = await listNotes(database.db, ownerId, { archived: false, limit: 50 })
    expect(result.notes).toHaveLength(50)
    expect(result.nextCursor).toBeTruthy()
  })
})
