import { describe, expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import { filterTaskList, formatTaskListLine, formatTaskStatus, runTask } from '../../../../cli/entry/internal/task.js'

const makeTask = (id: number, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id,
  version: 1,
  status: 'todo',
  title: `Task ${id}`,
  description: '',
  acceptance: '',
  workerProjects: ['p1'],
  bot: 'bot1',
  priority: 2,
  tags: [],
  parent: null,
  depends: [],
  due: null,
  source: '',
  archived: false,
  created: 1,
  author: 'user',
  runs: [],
  history: [],
  ...overrides
})

describe('CLI task list filtering and status formatting', () => {
  it('formats 5-status + phase/attention substates clearly', () => {
    expect(formatTaskStatus({ status: 'todo' })).toBe('todo')
    expect(formatTaskStatus({ status: 'done' })).toBe('done')
    expect(formatTaskStatus({ status: 'cancelled' })).toBe('cancelled')
    expect(formatTaskStatus({ status: 'in_progress', phase: 'queued' })).toBe('in_progress(queued)')
    expect(formatTaskStatus({ status: 'in_progress', phase: 'running' })).toBe('in_progress(running)')
    expect(formatTaskStatus({ status: 'in_progress', phase: 'tracking' })).toBe('in_progress(tracking)')
    expect(formatTaskStatus({ status: 'in_progress', phase: 'discussing' })).toBe(
      'in_progress(discussing)'
    )
    expect(formatTaskStatus({ status: 'needs_me', attention: 'approval' })).toBe(
      'needs_me(approval)'
    )
    expect(formatTaskStatus({ status: 'needs_me', attention: 'decision' })).toBe(
      'needs_me(decision)'
    )
    expect(formatTaskStatus({ status: 'needs_me', attention: 'review' })).toBe('needs_me(review)')
    expect(formatTaskStatus({ status: 'needs_me', attention: 'failed' })).toBe('needs_me(failed)')

    expect(
      formatTaskListLine(
        makeTask(12, { priority: 1, status: 'needs_me', attention: 'review', title: 'Redesign' })
      )
    ).toBe('#12  P1  needs_me(review)  Redesign')
  })

  it('filters tasks by --status and --attention', () => {
    const rows = [
      makeTask(1, { status: 'todo' }),
      makeTask(2, { status: 'in_progress', phase: 'running' }),
      makeTask(3, { status: 'needs_me', attention: 'approval' }),
      makeTask(4, { status: 'needs_me', attention: 'decision' }),
      makeTask(5, { status: 'needs_me', attention: 'review' }),
      makeTask(6, { status: 'needs_me', attention: 'failed' }),
      makeTask(7, { status: 'done' }),
      makeTask(8, { status: 'needs_me', attention: 'review', archived: true })
    ]

    expect(filterTaskList(rows, { status: 'needs_me' }).map((t) => t.id)).toEqual([3, 4, 5, 6])
    expect(filterTaskList(rows, { attention: 'review' }).map((t) => t.id)).toEqual([5])
    expect(filterTaskList(rows, { status: 'needs_me', attention: 'decision' }).map((t) => t.id)).toEqual([
      4
    ])
    expect(filterTaskList(rows, { attention: 'review', all: true }).map((t) => t.id)).toEqual([5, 8])
    expect(filterTaskList(rows, { status: 'in_progress' }).map((t) => t.id)).toEqual([2])
    expect(filterTaskList(rows, { status: 'todo' }).map((t) => t.id)).toEqual([1])
  })

  it('rejects invalid --status and --attention flags before opening RPC', async () => {
    const badStatus = await runTask({
      subcommand: 'list',
      positionals: [],
      flags: { status: 'waiting' }
    })
    expect(badStatus.exitCode).toBe(2)
    expect('error' in badStatus ? badStatus.error?.message : '').toContain('--status')

    const badAttention = await runTask({
      subcommand: 'list',
      positionals: [],
      flags: { attention: 'unknown' }
    })
    expect(badAttention.exitCode).toBe(2)
    expect('error' in badAttention ? badAttention.error?.message : '').toContain('--attention')
  })
})
