import { expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import {
  checklistCounts,
  duplicateTaskFields,
  defaultRecurrenceForPreset,
  formatScheduleCompactBadge,
  formatScheduleNextRun,
  formatTaskHistoryAuthor,
  isActivePersonalRecurringCycle,
  isUpcomingScheduledTask,
  parseChecklist,
  serializeChecklist,
  taskMarkdown,
  taskLaunchSafetyOptions,
  taskView
} from '../../../../frontend/feature-task/internal/task-view.js'

const makeTask = (id: string, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  version: 1,
  status: 'todo',
  title: `Task ${id}`,
  description: '',
  acceptance: '',
  priority: 2,
  tags: [],
  parent: null,
  depends: [],
  planned: null,
  due: null,
  source: '',
  archived: false,
  created: 1700000000000,
  author: 'user',
  history: [],
  ...overrides
})

it('previews layout and alt text without rewriting example markup inside a fence', () => {
  const example = '<img src="/image" alt="Logo" />'
  const source = ['<div align="center">', example, '# Title', '</div>', '~~~html', example, '~~~']
  expect(taskMarkdown(source.join('\n')).split('\n')).toEqual([
    '',
    'Logo',
    '# Title',
    '',
    '~~~html',
    example,
    '~~~'
  ])
})

it('parses and serializes Markdown checklists while upgrading legacy plain-text lines seamlessly', () => {
  const legacy = 'All tests pass\n- [x] Zero hardcoded colors\n* [ ] Mobile parity'
  const parsed = parseChecklist(legacy)
  expect(parsed).toEqual([
    { checked: false, text: 'All tests pass' },
    { checked: true, text: 'Zero hardcoded colors' },
    { checked: false, text: 'Mobile parity' }
  ])
  expect(checklistCounts(legacy)).toEqual({ done: 1, total: 3 })
  expect(serializeChecklist(parsed)).toBe(
    '- [ ] All tests pass\n- [x] Zero hardcoded colors\n- [ ] Mobile parity'
  )
  expect(checklistCounts('')).toBeUndefined()
})

it('retains unscheduled todo tasks with preset dependencies or assignee bot in inbox until scheduled or linked', () => {
  const rows = [
    makeTask('1', { title: 'Plain todo' }),
    makeTask('2', { title: 'With dependency', depends: ['1'] }),
    makeTask('3', { title: 'With preselected bot', assigneeBotId: 'bot-a' }),
    makeTask('4', { title: 'Planned task', planned: '2026-12-19' }),
    makeTask('5', { title: 'Due task', due: Date.UTC(2026, 11, 20) }),
    makeTask('6', { title: 'Subtask', parent: '1' }),
    makeTask('7', { title: 'Linked session', sessionIds: ['sess-1'] }),
    makeTask('8', { title: 'Started', status: 'in_progress' })
  ]
  const { views } = taskView(rows, '', 'inbox', '2026-12-19')
  expect(views.inbox.map((t) => t.id)).toEqual(['1', '2', '3'])
})

it('offers only modes supported by the selected engine', () => {
  expect(taskLaunchSafetyOptions({ agentKind: 'codex', supportedSafetyModes: ['plan', 'auto'] }).map(option => option.value)).toEqual(['inherit', 'plan', 'auto'])
  expect(taskLaunchSafetyOptions({ agentKind: 'unknown-adapter' }).map(option => option.value)).toEqual(['inherit'])
  expect(taskLaunchSafetyOptions({ agentKind: 'unknown-adapter', nativeLaunchModes: [{ value: 'special', name: 'Special' }, { value: 'disabled', name: 'Unavailable', disabled: true }] }).map(option => option.value)).toEqual(['inherit', '@native:special'])
  expect(taskLaunchSafetyOptions({ agentKind: 'antigravity', supportedSafetyModes: ['bypass'] }).at(-1)?.en).toBe('Turbo')
})

it('duplicates native mode without copying schedule, runs, or execution state and classifies upcoming vs active personal cycles', () => {
  const nativeLaunchMode = { agent: 'custom', value: 'fast' }
  const fields = duplicateTaskFields(makeTask('a', {
    status: 'done',
    assigneeBotId: 'bot',
    sessionIds: ['session'],
    nativeLaunchMode,
    schedule: { at: 123456, recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00' } },
    activeCycleRunId: 'slot-1',
    launchError: 'boom',
    runs: [{ runId: 'slot-1', triggeredAtMs: 100, status: 'done' }]
  }))
  expect(fields).toMatchObject({ assigneeBotId: 'bot', nativeLaunchMode })
  expect(fields).not.toHaveProperty('sessionIds')
  expect(fields).not.toHaveProperty('status')
  expect(fields).not.toHaveProperty('schedule')
  expect(fields).not.toHaveProperty('runs')
  expect(fields).not.toHaveProperty('activeCycleRunId')
  expect(fields).not.toHaveProperty('launchError')

  for (const preset of ['daily', 'weekdays', 'weekly', 'monthly', 'after_7d']) {
    const rule = defaultRecurrenceForPreset(preset, true)!
    expect(rule.launchSafetyMode).toBeUndefined()
    expect(rule.nativeLaunchMode).toBeUndefined()
    const change = (previous: typeof rule) => defaultRecurrenceForPreset(preset, true, '10:00', '2026-12-21', previous)
    expect(change({ ...rule, nativeLaunchMode })?.nativeLaunchMode).toEqual(nativeLaunchMode)
    expect(change({ ...rule, launchSafetyMode: 'plan' })?.launchSafetyMode).toBe('plan')
  }

  // Unified classification: waiting scheduled tasks -> upcoming; active personal recurring cycle -> todo
  const waitingRec = makeTask('r1', {
    status: 'todo',
    schedule: { at: Date.UTC(2026, 6, 1, 1, 0), recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:00', timeZone: 'Asia/Shanghai' } }
  })
  expect(isUpcomingScheduledTask(waitingRec)).toBe(true)
  expect(isActivePersonalRecurringCycle(waitingRec)).toBe(false)
  expect(formatScheduleCompactBadge(waitingRec.schedule!, '2026-07-01', 'zh')).toBe('每天 09:00')
  expect(formatScheduleNextRun(waitingRec.schedule!, 'zh').label).toBeTruthy()

  const activePersonal = makeTask('r2', {
    status: 'todo',
    activeCycleRunId: 'slot-2026-07-01T09-00',
    schedule: { at: Date.UTC(2026, 6, 2, 1, 0), recurrence: { mode: 'calendar', frequency: 'weekdays', timeOfDay: '09:00' } }
  })
  expect(isActivePersonalRecurringCycle(activePersonal)).toBe(true)
  expect(isUpcomingScheduledTask(activePersonal)).toBe(false)
})

it('formats session:<id> history authors from live sessions, snapshots, bot fallback, or graceful generic label', () => {
  const task = makeTask('t1', {
    assigneeBotId: 'bot_1',
    sessionIds: ['sess_live', 'sess_snap', 'sess_unknown'],
    sessionRefs: {
      sess_snap: { scopeName: 'Frontend', title: 'Refactor panel', kind: 'project', lastState: 'idle' }
    }
  })
  const sessionsById = new Map([
    [
      'sess_live',
      {
        id: 'sess_live',
        host: '',
        title: 'Debug auth',
        scopeName: 'Steward',
        kind: 'bot' as const,
        updatedAtMs: 1,
        mirror: { state: 'running' as const }
      }
    ]
  ])

  expect(formatTaskHistoryAuthor('user', task, { locale: 'zh' })).toEqual({ label: '我', isSession: false })
  expect(formatTaskHistoryAuthor('system', task, { locale: 'en' })).toEqual({ label: 'System', isSession: false })
  expect(
    formatTaskHistoryAuthor('session:sess_live', task, { sessionsById, locale: 'zh' })
  ).toEqual({ label: '会话 · Steward · Debug auth', isSession: true, sessionId: 'sess_live' })
  expect(
    formatTaskHistoryAuthor('session:sess_snap', task, { sessionsById, locale: 'zh' })
  ).toEqual({ label: '会话 · Frontend · Refactor panel', isSession: true, sessionId: 'sess_snap' })
  expect(
    formatTaskHistoryAuthor('session:sess_unknown', task, { sessionsById, locale: 'zh' })
  ).toEqual({ label: '会话', isSession: true, sessionId: 'sess_unknown' })
  expect(
    formatTaskHistoryAuthor('session:sess_unknown', task, { sessionsById, locale: 'en' })
  ).toEqual({ label: 'Session', isSession: true, sessionId: 'sess_unknown' })
})
