import { expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import {
  checklistCounts,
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
