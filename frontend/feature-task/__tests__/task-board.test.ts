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
    task(1, { status: 'in_progress', phase: 'queued' }),
    task(2, { status: 'todo', schedule: { at: 100 } }),
    task(3, { status: 'needs_me', attention: 'review' }),
    task(4, { status: 'needs_me', attention: 'approval' }),
    task(5, { status: 'needs_me', attention: 'failed' }),
    task(6, { archived: true, status: 'needs_me', attention: 'failed' }),
    task(7, { project: 'Q' }),
    task(8, { bot: 'B' }),
    task(9, { title: 'Other' })
  ]
  const view = (filter: string) => taskView(rows, ' DRAFT ', 'P', 'A', filter)
  expect(view('needs_me').visible.map((t) => t.id)).toEqual([5, 4, 3])
  expect(view('attention:review').visible.map((t) => t.id)).toEqual([3])
  expect(view('attention:approval').visible.map((t) => t.id)).toEqual([4])
  expect(view('attention:failed').visible.map((t) => t.id)).toEqual([5])
  expect(view('scheduled').visible.map((t) => t.id)).toEqual([2])
  expect(view('in_progress').visible.map((t) => t.id)).toEqual([1])
  expect(view('phase:queued').visible.map((t) => t.id)).toEqual([1])
  expect(view('todo').visible.map((t) => t.id)).toEqual([2])
  expect(view('archive').visible.map((t) => t.id)).toEqual([6])
  expect(view('').views.all).toHaveLength(5)
  expect(Object.values(lanes).flat().sort()).toEqual([
    'cancelled',
    'done',
    'in_progress',
    'needs_me',
    'todo'
  ])
})

it('counts only done children, independent of filters and archive', () => {
  const rows = [
    task(1),
    task(2, { parent: 1, status: 'done', archived: true }),
    task(3, { parent: 1, status: 'cancelled' }),
    task(4, { parent: 1, status: 'needs_me', attention: 'review' })
  ]
  expect(taskView(rows, '#1', '', '', '').progress.get(1)).toEqual({ done: 1, total: 3 })
})

it('surfaces a pending decision in the needs_me inbox without creating another task', () => {
  const goal = task(1, { status: 'needs_me', attention: 'decision', pending: 'Choose an index' })
  expect(taskView([goal], '', '', '', 'needs_me').visible).toEqual([goal])
  expect(taskView([goal], '', '', '', 'attention:decision').visible).toEqual([goal])
})
