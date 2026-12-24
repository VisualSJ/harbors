import { localDay, taskTree } from '../../../../frontend/feature-task/internal/task-planning.js'
import { it, expect } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import {
  canEditTask,
  descendantAttention,
  lanes,
  recurringRuleId,
  resolveLinkedSessions,
  statusLabel,
  summarizeTaskSessions,
  taskView,
  type TaskLinkedSessionOption
} from '../../../../frontend/feature-task/internal/task-view.js'

const task = (id: string | number, fields: Partial<TaskRecord> = {}): TaskRecord => ({
  id: String(id),
  status: 'todo',
  title: 'Draft',
  description: '',
  priority: 2,
  archived: false,
  tags: [],
  history: [],
  parent: null,
  depends: [],
  planned: null,
  author: 'user',
  created: 1,
  version: 1,
  due: null,
  source: '',
  acceptance: '',
  ...fields
})

it('orders by creation time across hosts, including lower IDs and priorities', () => {
  const rows = [
    task(8, { created: 100, priority: 0 }),
    { ...task(1, { created: 200, priority: 3 }), host: 'mini' }
  ]
  expect(taskView(rows, '', '').visible.map((t) => t.id)).toEqual(['1', '8'])
})

it('allows editing unarchived personal tasks and blocks archived ones', () => {
  expect(canEditTask(task(1))).toBe(true)
  expect(canEditTask(task(1, { archived: true }))).toBe(false)
})

it('filters personal kanban states, schedules and archives cleanly across 3 lanes', () => {
  const rows = [
    task(1, { status: 'in_progress' }),
    task(2, { status: 'todo', schedule: { at: 100 } }),
    task(3, { status: 'done' }),
    task(4, { status: 'cancelled' }),
    task(5, { archived: true, status: 'done' }),
    task(6, { title: 'Other' })
  ]
  const view = (filter: string) => taskView(rows, ' DRAFT ', filter)
  expect(view('scheduled').visible.map((t) => t.id)).toEqual(['2'])
  expect(view('in_progress').visible.map((t) => t.id)).toEqual(['1'])
  expect(view('todo').visible.map((t) => t.id)).toEqual(['2'])
  expect(view('closed').visible.map((t) => t.id)).toEqual(['4', '3'])
  expect(view('completed').visible.map((t) => t.id)).toEqual(['3'])
  expect(view('cancelled').visible.map((t) => t.id)).toEqual(['4'])
  expect(view('archive').visible.map((t) => t.id)).toEqual(['5'])
  expect(view('').views.all).toHaveLength(4)
  expect(Object.values(lanes).flat().sort()).toEqual(['cancelled', 'done', 'in_progress', 'todo'])
})

it('excludes cancelled children from progress and counts archived completions', () => {
  const rows = [
    task(1),
    task(2, { parent: '1', status: 'done', archived: true }),
    task(3, { parent: '1', status: 'cancelled' }),
    task(4, { parent: '1', status: 'in_progress' })
  ]
  expect(taskView(rows, '#1', '').progress.get('1')).toEqual({ done: 1, total: 2 })
})

it('separates recurring rules and historical runs while retaining one-off reminders', () => {
  expect(recurringRuleId(task(1, { schedule: { at: 100, minutes: 20, paused: true } }))).toBe('1')
  expect(recurringRuleId(task(2, { author: 'schedule #1' }))).toBe('1')
  expect(recurringRuleId(task(3, { schedule: { at: 100 } }))).toBeUndefined()
  expect(recurringRuleId(task(4, { title: 'schedule #1' }))).toBeUndefined()
})

it('keeps equal task numbers visible and counts children only on their own host', () => {
  const view = taskView(
    [
      task(1),
      task(2, { parent: '1', status: 'done' }),
      { ...task(1), host: 'mini' },
      { ...task(2, { parent: '1' }), host: 'mini' }
    ],
    '#1',
    ''
  )
  expect(view.visible.map((t) => t.host)).toEqual([undefined, 'mini'])
  expect(view.progress.get('1')).toEqual({ done: 1, total: 1 })
  expect(view.progressByHost.get('mini')?.get('1')).toEqual({ done: 0, total: 1 })
})

it('uses 4 clean personal status labels in Chinese and English', () => {
  const rows = [
    task(1, { status: 'todo' }),
    task(2, { status: 'in_progress' }),
    task(3, { status: 'done' }),
    task(4, { status: 'cancelled' })
  ]
  expect(rows.map((t) => statusLabel(t, 'zh'))).toEqual(['待开始', '进行中', '已完成', '已取消'])
  expect(rows.map((t) => statusLabel(t, 'en'))).toEqual(['To do', 'In progress', 'Completed', 'Cancelled'])
})

it('keeps personal planning separate from deadlines, schedules and recurring rules across the 7 Things 3 lists', () => {
  const today = '2026-12-17'
  const rows = [
    task(1, { planned: today }),
    task(2, { planned: '2026-12-18' }),
    task(3, { planned: '2026-12-16' }),
    task(4),
    task(5, { due: new Date(2026, 11, 17, 23, 59).getTime() }),
    task(6, { schedule: { at: 10, minutes: 30 } }),
    task(7, { author: 'schedule #6', planned: today }),
    task(8, { status: 'done', planned: today }),
    task(9, { archived: true, planned: today }),
    task(10, { status: 'in_progress', planned: today })
  ]
  const viewOf = (filter: string) => taskView(rows, '', filter, today)
  const ids = (filter: string) => viewOf(filter).visible.map((t) => t.id)
  // Today folds past plans (`planned <= today`) and items due today/overdue (`due <= today`),
  // while `todayUrgent` counts only overdue plans + due-today/overdue items.
  expect(ids('today')).toEqual(['7', '5', '3', '10', '1'])
  expect(viewOf('today').views.todayUrgent.map((t) => t.id)).toEqual(['3', '5'])
  expect(ids('upcoming')).toEqual(['2'])
  expect(ids('anytime')).toEqual(['7', '5', '4', '3', '2', '10', '1'])
  expect(ids('logbook')).toEqual(['8'])
  expect(ids('overduePlan')).toEqual(['3'])
  expect(ids('due')).toEqual(['5'])
  expect(ids('inbox')).toEqual(['4'])
  expect(ids('working')).toEqual(['10'])
  expect(ids('ready').sort()).toEqual(['1', '3', '4', '5', '7'])
  expect(taskView(rows, '', 'today', '2026-12-18').visible.map((t) => t.id)).toEqual(['7', '5', '3', '2', '10', '1'])
})

it('resolves readiness across dependencies only on the same host and orders ready items by priority then due date', () => {
  const rows = [
    task(1, { status: 'cancelled', parent: '2' }),
    task(2, { priority: 2 }),
    task(3, { depends: ['1'] }),
    task(4, { parent: '3' }),
    { ...task(1, { status: 'done', archived: true }), host: 'mini' },
    { ...task(3, { depends: ['1'], priority: 1 }), host: 'mini' },
    task(5, { depends: ['99'] }),
    task(6, { priority: 0 }),
    task(7, { priority: 2, due: 50 })
  ]
  const view = taskView(rows, '', 'ready')
  expect(view.visible.map((t) => [t.host, t.id])).toEqual([
    [undefined, '6'],
    ['mini', '3'],
    [undefined, '7'],
    [undefined, '4'],
    [undefined, '2']
  ])
  expect([...view.relations.waiting.get(':3')!]).toEqual(['1', '4'])
  expect(taskView(rows, '', 'waiting').visible.map((t) => t.id)).toEqual(['5', '3'])
})

it('preserves descendants when filtering out a parent and isolates expansion by host', () => {
  const rows = [task(1), task(2, { parent: '1' }), task(3, { parent: '2' })]
  const both = [...rows, ...rows.map((row) => ({ ...row, host: 'mini' }))]
  expect(taskTree(both, new Set([':1'])).map((x) => [x.row.id, x.depth, x.expandable])).toEqual([
    ['1', 0, true],
    ['1', 0, true],
    ['2', 1, true],
    ['3', 2, false]
  ])
  expect(taskTree(rows.slice(1), new Set()).map((x) => x.depth)).toEqual([0, 1])
  expect(localDay(new Date(2026, 0, 2, 0, 1))).toBe('2026-01-02')
})

it('excludes tasks with linked sessions from inbox while retaining preselected bots, and summarizes 1..N sessions into a single hot/cold pill', () => {
  const rows = [
    task(1, { title: 'Pure inbox' }),
    task(2, { title: 'Linked todo', sessionIds: ['s-proj'] }),
    task(3, { title: 'Bot assigned', assigneeBotId: 'bot-1' })
  ]
  expect(taskView(rows, '', 'inbox').visible.map((t) => t.id)).toEqual(['3', '1'])

  const sessionsById = new Map<string, TaskLinkedSessionOption>([
    [
      's-idle',
      {
        id: 's-idle',
        host: '',
        title: 'API refactor',
        scopeName: 'backend',
        kind: 'project',
        updatedAtMs: 100,
        mirror: { state: 'idle', preview: 'Done refactoring' }
      }
    ],
    [
      's-term',
      {
        id: 's-term',
        host: '',
        title: 'Dev server',
        scopeName: 'frontend',
        kind: 'terminal',
        updatedAtMs: 90,
        mirror: { state: 'running' }
      }
    ],
    [
      's-run',
      {
        id: 's-run',
        host: '',
        title: 'UI polish',
        scopeName: 'frontend',
        kind: 'project',
        updatedAtMs: 200,
        mirror: { state: 'running' }
      }
    ],
    [
      's-appr',
      {
        id: 's-appr',
        host: '',
        title: 'Deploy check',
        scopeName: 'Steward',
        kind: 'bot',
        updatedAtMs: 300,
        mirror: { state: 'waiting_approval', preview: 'Approve terraform apply?' }
      }
    ]
  ])

  // Expanded list orders waiting_approval > running > idle / terminal.
  const ordered = resolveLinkedSessions(
    task(10, { sessionIds: ['s-idle', 's-term', 's-run', 's-appr'] }),
    { sessionsById, locale: 'zh' }
  )
  expect(ordered.map((item) => item.id)).toEqual(['s-appr', 's-run', 's-idle', 's-term'])
  expect(ordered[2]!.stateText).toBe('空闲')
  expect(ordered[2]!.tone).toBe('idle')
  expect(ordered[3]!.stateText).toBe('终端')
  expect(ordered[3]!.heat).toBe('cool')

  // Closed/deleted session (missing from live sessionsById & resolveMirror) resolves as Closed & muted so users know not to click it.
  const withClosed = resolveLinkedSessions(
    task(15, {
      sessionIds: ['s-gone', 's-idle'],
      sessionRefs: { 's-gone': { title: '文生动画', scopeName: 'RD', kind: 'bot', lastState: 'idle' } }
    }),
    {
      sessionsById,
      resolveMirror: (id) => sessionsById.get(id)?.mirror,
      locale: 'zh'
    }
  )
  const closedItem = withClosed.find((item) => item.id === 's-gone')!
  expect(closedItem).toMatchObject({ isClosed: true, stateText: '已关闭', tone: 'muted' })

  // All idle/terminal -> cool muted single pill.
  const coolSummary = summarizeTaskSessions(
    task(11, { sessionIds: ['s-idle', 's-term'] }),
    { sessionsById, locale: 'zh' }
  )
  expect(coolSummary).toMatchObject({ count: 2, label: '2 个会话', heat: 'cool' })

  // Running -> calm running count pill (terminal does not inflate running count).
  const runningSummary = summarizeTaskSessions(
    task(12, { sessionIds: ['s-idle', 's-term', 's-run'] }),
    { sessionsById, locale: 'zh' }
  )
  expect(runningSummary).toMatchObject({ count: 3, label: '运行中 (1/3)', heat: 'running' })

  // Waiting approval -> hot warning amber single pill.
  const hotSummary = summarizeTaskSessions(
    task(13, { sessionIds: ['s-idle', 's-run', 's-appr'] }),
    { sessionsById, locale: 'zh' }
  )
  expect(hotSummary).toMatchObject({ count: 3, label: '待授权 · 3 个会话', heat: 'warning', pulse: true })

  // Launch error -> danger single pill.
  const errSummary = summarizeTaskSessions(
    task(14, { sessionIds: ['s-idle', 's-appr'], launchError: 'failed' }),
    { sessionsById, locale: 'zh' }
  )
  expect(errSummary).toMatchObject({ count: 2, label: '派发异常 · 2 个会话', heat: 'danger' })

  // 4-color × pulse/static alignment: waiting_input -> warning + pulse, dormant -> muted static
  const fourColorMap = new Map([
    ...sessionsById,
    [
      's-input',
      {
        id: 's-input',
        host: '',
        title: 'Need clarification',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 320,
        mirror: { state: 'waiting_input' as const }
      }
    ],
    [
      's-dormant',
      {
        id: 's-dormant',
        host: '',
        title: 'Hibernated chat',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 120,
        mirror: { state: 'idle' as const },
        dormant: true
      }
    ]
  ])
  const fourColorResolved = resolveLinkedSessions(
    task(16, { sessionIds: ['s-dormant', 's-input'] }),
    { sessionsById: fourColorMap, locale: 'zh' }
  )
  expect(fourColorResolved[0]).toMatchObject({ id: 's-input', tone: 'warning', pulse: true })
  expect(fourColorResolved[1]).toMatchObject({ id: 's-dormant', tone: 'muted', pulse: false })
})

it('propagates pending targets through hidden descendants once, even with a cyclic parent chain', () => {
  const root = task('root', { parent: 'leaf', sessionIds: ['idle'] })
  const child = task('child', { parent: 'root', sessionIds: ['busy', 'unknown'] })
  const leaf = task('leaf', { parent: 'child', sessionIds: ['input', 'input'] })
  const rows = [root, child, leaf, { ...leaf, host: 'another', sessionIds: ['other'] }]
  const options = {
    locale: 'en' as const,
    resolveMirror: (id: string) => {
      if (id === 'unknown') return undefined
      if (id === 'idle') return { state: 'idle' as const }
      if (id === 'busy') return { state: 'running' as const }
      return { state: 'waiting_input' as const }
    }
  }
  const { relations } = taskView(rows, 'missing', 'today')
  const index = descendantAttention(relations.byKey, options)
  expect(index.get(':root')?.map(item => item.id)).toEqual(['input'])
  expect(index.has(':leaf')).toBe(false)
  expect(summarizeTaskSessions(root, options, index.get(':root'))).toMatchObject({
    count: 2, pending: 1, directSessionId: 'input', directOwner: leaf
  })
})
