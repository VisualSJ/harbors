import { expect, it } from 'vitest'
import {
  activate, emptyLayout, focusedGroup, maximize, panelIds, place, remove, resize, restoreLayout,
  visibleIds, type Layout
} from '../../../../frontend/workbench/internal/layout.js'

function tabs(...ids: string[]) {
  return ids.reduce((layout, id) => place(layout, id), emptyLayout())
}

it('keeps instance identity when reordering, splitting, moving across groups and collapsing empty branches', () => {
  const initial = tabs('chat', 'term', 'diff')
  const left = focusedGroup(initial)
  const ordered = place(initial, 'diff', left, 'center', 0)
  expect(panelIds(ordered)).toEqual(['diff', 'chat', 'term'])
  const split = place(ordered, 'term', left, 'right')
  const right = focusedGroup(split)
  expect(visibleIds(split)).toEqual(['diff', 'term'])
  const nested = place(split, 'diff', right, 'bottom')
  expect(visibleIds(nested)).toEqual(['chat', 'term', 'diff'])
  const merged = place(nested, 'term', left, 'center', 0)
  expect(visibleIds(merged)).toEqual(['term', 'diff'])
  expect(panelIds(merged)).toEqual(['term', 'chat', 'diff'])
  expect(place(merged, 'diff', 'missing')).toBe(merged)
  const single = remove(merged, 'diff')
  expect(single.root).toEqual({ kind: 'group', id: left, tabs: ['term', 'chat'], active: 'term' })
  expect(remove(remove(single, 'term'), 'chat')).toEqual(emptyLayout())
  expect(initial).toEqual(tabs('chat', 'term', 'diff'))
})

it('temporarily maximizes a group, tracks its active tab and reveals a focused neighboring group', () => {
  const base = tabs('a', 'b')
  const split = place(base, 'c', undefined, 'left')
  const target = focusedGroup(base)!
  const zoomed = maximize(split, target)
  expect(visibleIds(zoomed)).toEqual(['b'])
  expect(zoomed.root).toBe(split.root)
  const changed = activate(zoomed, 'a')
  expect(visibleIds(changed)).toEqual(['a'])
  expect(activate(changed, 'c').maximized).toBeNull()
  expect(visibleIds(maximize(changed, null))).toEqual(['c', 'a'])
  expect(remove(remove(changed, 'a'), 'b')).toMatchObject({ focused: 'c', maximized: null })
  expect(remove(zoomed, 'c').maximized).toBeNull()
})

it('clamps ratios and restores only live, unique tabs without persisting temporary zoom', () => {
  const split = place(tabs('live', 'old'), 'right', undefined, 'right')
  if (split.root?.kind !== 'split') throw new Error('Expected a split')
  const resized = resize(split, split.root.id, 0.35)
  expect(resized.root).toMatchObject({ ratio: 0.35 })
  expect(resize(split, split.root.id, -1).root).toMatchObject({ ratio: 0.1 })
  expect(resize(split, split.root.id, NaN).root).toMatchObject({ ratio: 0.5 })
  const live = new Set(['live', 'right'])
  const raw = {
    ...split,
    maximized: split.root.first.id,
    root: { ...split.root, first: { ...split.root.first, tabs: ['live', 'live', 'old'], secret: 'value' } }
  }
  const restored = restoreLayout(raw, live)
  expect(restored).toEqual(place(tabs('live'), 'right', undefined, 'right'))
  expect(restoreLayout({ root: { kind: 'split' } }, live)).toEqual(emptyLayout())
  expect(restoreLayout(raw, new Set())).toEqual(emptyLayout())
})

it('preserves valid focus and a single position per instance through repeated moves and closes', () => {
  let layout: Layout = tabs('a', 'b', 'c', 'd')
  const ids = ['a', 'b', 'c', 'd']
  for (let i = 0; i < 60; i++) {
    const id = ids[i % ids.length]!
    layout = place(layout, id, undefined, i % 3 === 0 ? 'center' : i % 3 === 1 ? 'top' : 'left')
    if (i % 4 === 2) layout = remove(layout, id)
    expect(panelIds(layout).length).toBe(new Set(panelIds(layout)).size)
    expect(visibleIds(layout)).toContain(layout.focused)
    expect(restoreLayout(layout, new Set(ids))).toEqual(layout)
  }
})
