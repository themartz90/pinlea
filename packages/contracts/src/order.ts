export type RankedNote = { id: string; rank: number; createdAt: string }

export function compareManual(a: RankedNote, b: RankedNote) {
  return a.rank - b.rank || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
}

export function manualMove(section: RankedNote[], sourceId: string, targetId: string, direction: 'before' | 'after') {
  const source = section.find((note) => note.id === sourceId)
  const remaining = section.filter((note) => note.id !== sourceId).sort(compareManual)
  const targetIndex = remaining.findIndex((note) => note.id === targetId)
  if (!source || sourceId === targetId || targetIndex < 0) throw new Error('A move needs two different notes in the same section.')
  const target = remaining[targetIndex]!
  const neighbor = remaining[targetIndex + (direction === 'before' ? -1 : 1)]
  const rank = neighbor ? target.rank / 2 + neighbor.rank / 2 : target.rank + (direction === 'before' ? -1 : 1)
  const renumber = !Number.isFinite(rank) || rank === target.rank || (neighbor && rank === neighbor.rank)
  remaining.splice(targetIndex + (direction === 'after' ? 1 : 0), 0, source)
  return { order: remaining.map((note) => note.id), ranks: renumber
    ? remaining.map((note, index) => ({ id: note.id, rank: index + 1 }))
    : [{ id: sourceId, rank }] }
}
