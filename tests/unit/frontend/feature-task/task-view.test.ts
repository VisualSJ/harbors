import { expect, it } from 'vitest'
import { taskRecord as makeTask } from './task-fixture.js'
import {
  checklistCounts,
  duplicateTaskFields,
  scheduleRecurrence,
  formatScheduleCompactBadge,
  formatScheduleNextRun,
  formatTaskHistoryAuthor,
  isActivePersonalRecurringCycle,
  isUpcomingScheduledTask,
  parseChecklist,
  resolveLinkedSessions,
  serializeChecklist,
  taskMarkdown,
  taskView
} from '../../../../frontend/feature-task/internal/task-view.js'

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
  const { views, visible } = taskView(rows, '', 'inbox', '2026-12-19')
  expect(views.inbox.map((t) => t.id)).toEqual(['1', '2', '3'])
  expect(visible.map((t) => t.id)).toEqual(['3', '2', '1'])
})

it('omits legacy permissions from copies and schedule changes', () => {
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
  expect(fields.assigneeBotId).toBe('bot')
  expect(fields).not.toHaveProperty('nativeLaunchMode')
  expect(fields).not.toHaveProperty('launchSafetyMode')
  expect(fields).not.toHaveProperty('sessionIds')
  expect(fields).not.toHaveProperty('status')
  expect(fields).not.toHaveProperty('schedule')
  expect(fields).not.toHaveProperty('runs')
  expect(fields).not.toHaveProperty('activeCycleRunId')
  expect(fields).not.toHaveProperty('launchError')

  for (const pattern of ['daily', 'weekdays', 'weekly', 'monthly', 'after_completion'] as const) {
    const draft = {
      pattern, interval: 2, afterDays: 7, daysOfWeek: [5, 1, 1], dayOfMonth: 21,
      timeOfDay: '10:00', timeZone: 'UTC', missedPolicy: 'remind_only' as const
    }
    for (const legacy of [{ nativeLaunchMode }, { launchSafetyMode: 'plan' }]) {
      const rule = scheduleRecurrence({ ...draft, ...legacy })
      expect(rule.launchSafetyMode).toBeUndefined()
      expect(rule.nativeLaunchMode).toBeUndefined()
      expect(rule).toMatchObject({ timeOfDay: '10:00', timeZone: 'UTC', missedPolicy: 'remind_only' })
      if (pattern === 'weekly') expect(rule.daysOfWeek).toEqual([1, 5])
      if (pattern === 'after_completion') expect(rule.afterDays).toBe(7)
    }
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

it('counts uppercase checks across CRLF lines without counting empty boxes', () => {
  expect(checklistCounts('• [X] shipped\r\n\r\n- [x]   \r\n[ ] pending')).toEqual({ done: 1, total: 2 })
  expect(checklistCounts('[X]   \n- [ ]')).toBeUndefined()
})

it('keeps an online peer bookmark available while its catalog is missing, even with stale snapshots', () => {
  const host = 'a'.repeat(64)
  const id = `@${host}/sess-9`
  const task = makeTask(1, {
    sessionIds: [id],
    sessionMirrors: { [id]: { state: 'waiting_approval' } }
  })
  const options = {
    hosts: [{ id: host, name: 'Mini' }],
    sessionsById: new Map(),
    resolveMirror: () => undefined,
    locale: 'zh' as const
  }
  expect(resolveLinkedSessions(task, options)[0]).toMatchObject({
    stateText: 'Mini（会话未就绪）', isClosed: false, isRemoteOffline: false,
    tone: 'muted', pulse: false, attentionRank: 4
  })
  expect(resolveLinkedSessions(task, {
    ...options, resolveMirror: () => ({ state: 'running' })
  })[0]).toMatchObject({ stateText: '运行中', pulse: true })
})

it('ignores cached activity for offline peers and never infers connectivity from a matching name', () => {
  const host = 'a'.repeat(64)
  const id = `@${host}/sess-9`
  const task = makeTask(1, { sessionIds: [id], sessionRefs: { [id]: { hostId: host, hostName: 'Mini' } } })
  const cached = {
    id, host, title: 'Debug', scopeName: 'API', kind: 'project' as const, updatedAtMs: 1,
    mirror: { state: 'running' as const }
  }
  for (const peer of [{ id: host, name: 'Mini', offline: true }, { id: 'b'.repeat(64), name: 'Mini' }]) {
    expect(resolveLinkedSessions(task, {
      hosts: [peer], sessionsById: new Map([[id, cached]]),
      resolveMirror: () => cached.mirror, locale: 'en'
    })[0]).toMatchObject({
      stateText: 'Mini (offline)', isRemoteOffline: true, isClosed: false,
      tone: 'muted', pulse: false, attentionRank: 4
    })
  }
})
