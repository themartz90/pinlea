import type { ChecklistItem } from '@openkeep/content'

export function subtreeEnd(items: ChecklistItem[], start: number) {
  const descendants = new Set([items[start]!.id])
  let end = start + 1
  for (let index = start + 1; index < items.length; index++) {
    if (items[index]!.parentId && descendants.has(items[index]!.parentId!)) {
      descendants.add(items[index]!.id)
      end = index + 1
    }
  }
  return end
}

function subtreeIds(items: ChecklistItem[], id: string) {
  const ids = new Set([id])
  for (const item of items) if (item.parentId && ids.has(item.parentId)) ids.add(item.id)
  return ids
}

export function changeChecklistItem(items: ChecklistItem[], id: string, changes: Partial<ChecklistItem>, moveChecked: boolean) {
  const next = items.map((item) => item.id === id ? { ...item, ...changes } : item)
  if (changes.checked !== true || !moveChecked) return next
  const start = next.findIndex((item) => item.id === id)
  if (start < 0) return next
  const changed = next[start]!
  const ids = subtreeIds(next, id)
  const block = next.filter((item) => ids.has(item.id))
  const remaining = next.filter((item) => !block.includes(item))
  let lastSibling = -1
  remaining.forEach((item, index) => { if (item.parentId === changed.parentId) lastSibling = index })
  if (lastSibling < 0) return next
  remaining.splice(subtreeEnd(remaining, lastSibling), 0, ...block)
  return remaining
}

export function removeChecklistItem(items: ChecklistItem[], id: string) {
  const removed = items.find((item) => item.id === id)
  if (!removed) return items
  return items.filter((item) => item.id !== id).map((item) => item.parentId === id ? { ...item, parentId: removed.parentId } : item)
}

export function placeChecklistItem(items: ChecklistItem[], id: string, targetId: string, after: boolean) {
  const start = items.findIndex((item) => item.id === id)
  const target = items.find((item) => item.id === targetId)
  if (start < 0 || !target) return items
  const ids = subtreeIds(items, id)
  const block = items.filter((item) => ids.has(item.id))
  if (block.some((item) => item.id === targetId)) return items
  const remaining = items.filter((item) => !block.includes(item))
  const at = remaining.findIndex((item) => item.id === targetId)
  remaining.splice(after ? subtreeEnd(remaining, at) : at, 0, { ...block[0]!, parentId: target.parentId }, ...block.slice(1))
  return remaining
}

export function moveChecklistItem(items: ChecklistItem[], id: string, direction: -1 | 1, checkedGroup?: boolean) {
  const index = items.findIndex((item) => item.id === id)
  if (index < 0) return items
  const siblings = items.filter((item) => item.parentId === items[index]!.parentId && (checkedGroup === undefined || item.checked === checkedGroup))
  const target = siblings[siblings.findIndex((item) => item.id === id) + direction]
  return target ? placeChecklistItem(items, id, target.id, direction === 1) : items
}

export function indentChecklistItem(items: ChecklistItem[], id: string, outdent: boolean, checkedGroup?: boolean) {
  const index = items.findIndex((item) => item.id === id)
  const item = items[index]
  if (!item) return items
  if (outdent) {
    if (!item.parentId) return items
    return placeChecklistItem(items, id, item.parentId, true)
  }
  const previous = items.slice(0, index).reverse().find((candidate) => candidate.parentId === item.parentId && (checkedGroup === undefined || candidate.checked === checkedGroup))
  return previous ? items.map((candidate) => candidate.id === id ? { ...candidate, parentId: previous.id } : candidate) : items
}
