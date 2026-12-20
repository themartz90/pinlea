import { describe, expect, it } from 'vitest'
import { validateChecklist } from '@openkeep/content'
import { changeChecklistItem, removeChecklistItem, placeChecklistItem, indentChecklistItem, moveChecklistItem } from './checklist'
const item = (id: string, parentId: string | null = null) => ({ id, text: id, parentId, checked: false })
describe('checking a checklist subtree', () => {
  it('preserves the only root or the only child when it has no sibling to move past', () => {
    expect(changeChecklistItem([item('only')], 'only', { checked: true }, true)).toEqual([{ ...item('only'), checked: true }])
    const items = [item('parent'), item('child', 'parent'), item('other')]
    expect(changeChecklistItem(items, 'child', { checked: true }, true).map((item) => item.id)).toEqual(['parent', 'child', 'other'])
  })
  it('moves the whole parent block after its last sibling, preserving unchecked descendants', () => {
    const items = [item('parent'), item('child', 'parent'), item('other'), item('other-child', 'other')]
    const next = changeChecklistItem(items, 'parent', { checked: true }, true)
    expect(next.map((item) => item.id)).toEqual(['other', 'other-child', 'parent', 'child'])
    expect(next.find((item) => item.id === 'child')).toEqual(item('child', 'parent'))
  })
  it('keeps order when checking without movement or unchecking', () => {
    const items = [item('first'), item('last')]
    expect(changeChecklistItem(items, 'first', { checked: true }, false).map((item) => item.id)).toEqual(['first', 'last'])
    expect(changeChecklistItem(items, 'last', { checked: false }, true).map((item) => item.id)).toEqual(['first', 'last'])
  })
})

it('promotes direct children when removing a parent, preserving deeper descendants and all text', () => {
  const items = [item('root'), item('parent', 'root'), item('child', 'parent'), item('grandchild', 'child'), item('second child', 'parent'), item('next')]
  const next = removeChecklistItem(items, 'parent')
  expect(next).toEqual([item('root'), item('child', 'root'), item('grandchild', 'child'), item('second child', 'root'), item('next')])
  expect(() => validateChecklist(next)).not.toThrow()
})

it('moves a whole dragged subtree and refuses dropping it inside itself', () => {
  const items = [item('parent'), item('child', 'parent'), item('other')]
  expect(placeChecklistItem(items, 'parent', 'child', true)).toBe(items)
  const next = placeChecklistItem(items, 'parent', 'other', true)
  expect(next).toEqual([item('other'), item('parent'), item('child', 'parent')])
  expect(() => validateChecklist(next)).not.toThrow()
})
it('keeps noncontiguous API children with their parent without self-parenting', () => {
  const items = [item('A'), item('B'), item('C', 'A'), item('D')]
  expect(() => validateChecklist(items)).not.toThrow()
  expect(placeChecklistItem(items, 'A', 'C', true)).toBe(items)
  const moved = placeChecklistItem(items, 'A', 'D', true)
  expect(moved).toEqual([item('B'), item('D'), item('A'), item('C', 'A')])
  expect(() => validateChecklist(moved)).not.toThrow()
})
it('reparents a moved item without changing its descendants and outdents after the old parent subtree', () => {
  const items = [item('parent'), item('child', 'parent'), item('sibling', 'parent'), item('other')]
  const moved = placeChecklistItem(items, 'other', 'child', false)
  expect(moved).toEqual([item('parent'), item('other', 'parent'), item('child', 'parent'), item('sibling', 'parent')])
  expect(indentChecklistItem(items, 'child', true)).toEqual([item('parent'), item('sibling', 'parent'), item('child'), item('other')])
  expect(moveChecklistItem(items, 'parent', 1)).toEqual([item('other'), ...items.slice(0, 3)])
})

it('keyboard reordering skips completed siblings when completion groups are shown', () => {
  const items = [item('A'), { ...item('B'), checked: true }, item('C')]
  const next = moveChecklistItem(items, 'C', -1, false)
  expect(next.filter(value => !value.checked).map(value => value.id)).toEqual(['C', 'A'])
  expect(next.find(value => value.id === 'B')).toEqual({ ...item('B'), checked: true })
  expect(() => validateChecklist(next)).not.toThrow()
})

it('indents under the preceding visible sibling rather than a hidden completed one', () => {
  const items = [item('A'), { ...item('B'), checked: true }, item('C')]
  const next = indentChecklistItem(items, 'C', false, false)
  expect(next.find(value => value.id === 'C')?.parentId).toBe('A')
  expect(() => validateChecklist(next)).not.toThrow()
})
