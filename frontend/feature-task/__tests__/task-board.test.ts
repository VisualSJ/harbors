import { it, expect } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { taskView, lanes } from '../internal/task-view.js'
const task = (id: number, fields: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  status: 'todo',
  title: 'Draft',
  description: '',
  priority: 2,
  project: 'P',
  bot: 'A',
  archived: false,
  tags: [],
  history: [],
  runs: [],
  parent: null,
  depends: [],
  author: '',
  created: 1,
  version: 1,
  due: null,
  source: '',
  acceptance: '',
  ...fields
})
it('separates queue from schedules and scopes counts to search, project and owner', () => {
  const rows = [
    task(1, { status: 'queued' }),
    task(2, { schedule: { at: 100 } }),
    task(3, { status: 'review' }),
    task(4, { status: 'waiting' }),
    task(5, { status: 'failed' }),
    task(6, { archived: true, status: 'failed' }),
    task(7, { project: 'Q' }),
    task(8, { bot: 'B' }),
    task(9, { title: 'Other' })
  ]
  const view = (filter: string) => taskView(rows, ' DRAFT ', 'P', 'A', filter)
  expect(view('attention').visible.map((t) => t.id)).toEqual([5, 4, 3])
  expect(view('scheduled').visible.map((t) => t.id)).toEqual([2])
  expect(view('queued').visible.map((t) => t.id)).toEqual([1])
  expect(view('archive').visible.map((t) => t.id)).toEqual([6])
  expect(view('').views.all).toHaveLength(5)
  expect(Object.values(lanes).flat().sort()).toEqual([
    'cancelled',
    'done',
    'failed',
    'queued',
    'review',
    'running',
    'todo',
    'tracking',
    'waiting'
  ])
})
it('counts only done children, independent of filters and archive', () => {
  const rows = [
    task(1),
    task(2, { parent: 1, status: 'done', archived: true }),
    task(3, { parent: 1, status: 'cancelled' }),
    task(4, { parent: 1, status: 'review' })
  ]
  expect(taskView(rows, '#1', '', '', '').progress.get(1)).toEqual({ done: 1, total: 3 })
})

it('surfaces a pending decision without creating another task', () => {
  const goal = task(1, { status: 'tracking', pending: 'Choose an index' })
  expect(taskView([goal], '', '', '', 'attention').visible).toEqual([goal])
})
