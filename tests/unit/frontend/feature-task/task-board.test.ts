import { localDay, taskTree, workflowChildren } from '../../../../frontend/feature-task/internal/task-planning.js'
import { it, expect } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { canAssignTask, statusLabel, taskView, lanes, recurringRuleId } from '../../../../frontend/feature-task/internal/task-view.js'

const task = (id: number, fields: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  status: 'todo',
  title: 'Draft',
  description: '',
  priority: 2,
  workerProjects: ['P'],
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

it('orders by creation time across hosts, including lower IDs and priorities', () => {
  const rows = [task(8, {created: 100, priority: 0}), {...task(1,{created:200,priority:3}), host:'mini'}]
  expect(taskView(rows, '', '', '', '').visible.map(t=>t.id)).toEqual([1,8])
})

it('offers assignment only before the Bot starts', () => {
  expect(canAssignTask(task(1))).toBe(true)
  expect(canAssignTask(task(1,{status:'in_progress',phase:'tracking'}))).toBe(true)
  expect(canAssignTask(task(1,{status:'in_progress',phase:'tracking',linked:['s']}))).toBe(false)
  for (const phase of ['queued','running'] as const)
    expect(canAssignTask(task(1,{status:'in_progress',phase}))).toBe(false)
  expect(canAssignTask(task(1,{status:'cancelled'}))).toBe(false)
})

it('separates queue from schedules and scopes counts to search, project and owner', () => {
  const rows = [
    task(1, { status: 'in_progress', phase: 'queued' }),
    task(2, { status: 'todo', schedule: { at: 100 } }),
    task(3, { status: 'needs_me', attention: 'review' }),
    task(4, { status: 'needs_me', attention: 'approval' }),
    task(5, { status: 'needs_me', attention: 'failed' }),
    task(6, { archived: true, status: 'needs_me', attention: 'failed' }),
    task(7, { workerProjects: ['Q'] }),
    task(8, { bot: 'B' }),
    task(9, { title: 'Other' })
  ]
  const view = (filter: string) => taskView(rows, ' DRAFT ', 'P', 'A', filter)
  expect(view('needs_me').visible.map((t) => t.id)).toEqual([5, 4, 3])
  expect(view('attention:review').visible.map((t) => t.id)).toEqual([3])
  expect(view('attention:approval').visible.map((t) => t.id)).toEqual([4])
  expect(view('attention:blocked').visible.map((t) => t.id)).toEqual([5])
  expect(view('scheduled').visible.map((t) => t.id)).toEqual([2])
  expect(view('in_progress').visible.map((t) => t.id)).toEqual([1])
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

it('excludes cancelled children from progress and counts archived completions', () => {
  const rows = [
    task(1),
    task(2, { parent: 1, status: 'done', archived: true }),
    task(3, { parent: 1, status: 'cancelled' }),
    task(4, { parent: 1, status: 'needs_me', attention: 'review' })
  ]
  expect(taskView(rows, '#1', '', '', '').progress.get(1)).toEqual({ done: 1, total: 2 })
})

it('surfaces a pending decision in the needs_me inbox without creating another task', () => {
  const goal = task(1, { status: 'needs_me', attention: 'decision', pending: 'Choose an index' })
  expect(taskView([goal], '', '', '', 'needs_me').visible).toEqual([goal])
  expect(taskView([goal], '', '', '', 'attention:decision').visible).toEqual([goal])
})

it('combines finished outcomes without losing individual filters', () => {
  const rows = [task(1, { status: 'done' }), task(2, { status: 'cancelled' }), task(3)]
  const view = (key: string) => taskView(rows, '', '', '', key).visible.map(t => t.id)
  expect(view('closed')).toEqual([2, 1])
  expect(view('completed')).toEqual([1])
  expect(view('cancelled')).toEqual([2])
})

it('separates recurring rules and historical runs while retaining one-off reminders', () => {
  expect(recurringRuleId(task(1, { schedule: { at: 100, minutes: 20, paused: true } }))).toBe(1)
  expect(recurringRuleId(task(2, { author: 'schedule #1' }))).toBe(1)
  expect(recurringRuleId(task(3, { schedule: { at: 100 } }))).toBeUndefined()
  expect(recurringRuleId(task(4, { title: 'schedule #1' }))).toBeUndefined()
})

it('keeps equal task numbers visible and counts children only on their own host', () => {
  const view = taskView([
    task(1), task(2, { parent: 1, status: 'done' }),
    { ...task(1), host: 'mini' }, { ...task(2, { parent: 1 }), host: 'mini' }
  ], '#1', '', '', '')
  expect(view.visible.map(t => t.host)).toEqual([undefined, 'mini'])
  expect(view.progress.get(1)).toEqual({ done: 1, total: 1 })
  expect(view.progressByHost.get('mini')?.get(1)).toEqual({ done: 0, total: 1 })
})

it('separates active work from attention filters', () => {
  const rows = [
    task(1,{status:'in_progress',phase:'tracking',signal:'checkWorker'}),
    task(2,{status:'in_progress',phase:'tracking',signal:'worker'}),
    task(3,{status:'in_progress',phase:'discussing',signal:'decision'}),
    task(4,{status:'needs_me',attention:'review'}),
    task(5,{status:'in_progress',phase:'discussing',signal:'approval'})
  ]
  const ids = (filter:string) => taskView(rows,'','','',filter).visible.map(t => t.id).sort()
  expect(ids('needs_me')).toEqual([1,3,4,5])
  expect(ids('in_progress')).toEqual([2])
  expect(ids('attention:approval')).toEqual([5])
  expect(ids('attention:review')).toEqual([4])
})

it('filters manual work independently of bot IDs and counts all children', () => {
  const rows = [task(1, { bot: '' }), task(2, { bot: 'manual', parent: 1, status: 'done' })]
  const view = taskView(rows, '', 'P', '', '', true)
  expect(view.visible.map(t => t.id)).toEqual([1])
  expect(view.progress.get(1)).toEqual({ done: 1, total: 1 })
  expect(taskView(rows, '', 'P', 'manual', '').visible.map(t => t.id)).toEqual([2])
})

it('uses the same eight labels for badges and filters regardless of stage or execution phase', () => {
  const active = { status: 'in_progress' } as const
  const rows = [
    task(1), task(2, { ...active, phase:'queued' }),
    task(3, { ...active, signal:'input' }),
    task(4, { ...active, signal:'approval' }),
    task(5, { status:'needs_me', attention:'review' }),
    task(6, { ...active, uncertain:true }),
    task(7, { status:'done' }), task(8, { status:'cancelled' }),
    task(9, { status:'needs_me', attention:'decision', checkpoint:true, stage:'Proposal' }),
    task(10, { ...active, signal:'decision' }),
    task(11, { ...active, phase:'running', sending:true }),
    task(12, { ...active, signal:'working', phase:'discussing' }),
    task(13, { status:'needs_me', attention:'failed' }),
    task(14, { ...active, signal:'blocked' })
  ]
  expect(rows.map(t => statusLabel(t,'zh'))).toEqual([
    '待处理','进行中','待确认','待授权','待验收','待推进','已完成','已取消',
    '待确认','待确认','进行中','进行中','待推进','待推进'
  ])
  const ids = (filter:string) => taskView(rows,'','','',filter).visible.map(t => t.id)
  expect(ids('attention:decision')).toEqual([10,9,3])
  expect(ids('attention:blocked')).toEqual([14,13,6])
  expect(ids('in_progress')).toEqual([12,11,2])
})

it('keeps personal planning separate from deadlines, schedules and recurring work', () => {
  const today = '2026-12-17'
  const rows = [
    task(1, { planned: today }), task(2, { planned: '2026-12-18' }),
    task(3, { planned: '2026-12-16' }), task(4, { bot: '' }),
    task(5, { due: new Date(2026, 11, 17, 23, 59).getTime() }),
    task(6, { schedule: { at: 10 } }), task(7, { author: 'schedule #6', planned: today }),
    task(8, { status: 'done', planned: today }), task(9, { archived: true, planned: today }),
    task(10, { status: 'needs_me', attention: 'review', planned: today }),
    task(11, { status: 'in_progress', phase: 'tracking', bot: '', planned: today })
  ]
  const ids = (filter: string) => taskView(rows, '', '', '', filter, false, today).visible.map(t => t.id)
  expect(ids('today')).toEqual([11, 10, 1])
  expect(ids('overduePlan')).toEqual([3])
  expect(ids('due')).toEqual([5])
  expect(ids('inbox')).toEqual([4])
  expect(ids('delegated')).toEqual([10])
  expect(ids('working')).toEqual([11, 10])
  expect(ids('ready').sort()).toEqual([1, 3, 4, 5])
  expect(taskView(rows, '', '', '', 'today', false, '2026-12-18').visible.map(t => t.id)).toEqual([2])
})

it('resolves readiness across hidden dependencies only on the same host', () => {
  const rows = [
    task(1, { bot: 'other', status: 'cancelled', parent: 2 }),
    task(2), task(3, { depends: [1] }), task(4, { parent: 3, bot: 'other' }),
    { ...task(1, { status: 'done', archived: true }), host: 'mini' },
    { ...task(3, { depends: [1] }), host: 'mini' },
    task(5, { depends: [99] }), task(6, { linked: ['session'] })
  ]
  const view = taskView(rows, '', '', 'A', 'ready')
  expect(view.visible.map(t => [t.host, t.id])).toEqual([['mini', 3], [undefined, 2]])
  expect([...view.relations.waiting.get(':3')!]).toEqual([1, 4])
  expect(taskView(rows, '', '', 'A', 'waiting').visible.map(t => t.id)).toEqual([5, 3])
})

it('preserves descendants when filtering out a parent and isolates expansion by host', () => {
  const rows = [task(1), task(2, { parent: 1 }), task(3, { parent: 2 })]
  const both = [...rows, ...rows.map(row => ({ ...row, host: 'mini' }))]
  expect(taskTree(both, new Set([':1'])).map(x => [x.row.id, x.depth, x.expandable])).toEqual([
    [1, 0, true], [1, 0, true], [2, 1, true], [3, 2, false]
  ])
  expect(taskTree(rows.slice(1), new Set()).map(x => x.depth)).toEqual([0, 1])
  expect(localDay(new Date(2026, 0, 2, 0, 1))).toBe('2026-01-02')
})

it('previews nested workflow branches and recommends available tasks by priority then deadline', () => {
  const root = task(1)
  const rows = [
    root, task(2, { parent: 1, status: 'done' }), task(3, { parent: 2, status: 'cancelled' }),
    task(4, { parent: 1 }), task(5, { parent: 4, priority: 0 }), task(6, { parent: 4, due: 50 }),
    task(7, { parent: 4, due: 100 }), task(8, { parent: 4 })
  ]
  const remote = { ...task(9, { parent: 1 }), host: 'mini' }
  expect(workflowChildren([...rows, remote], root).map(row => row.id)).toEqual([4, 5, 6, 7, 8])
  expect(taskView(rows, '', '', '', 'ready').visible.map(row => row.id)).toEqual([5, 6, 7, 8])
})
