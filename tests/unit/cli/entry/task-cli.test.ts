import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TaskRecord } from '@harbor/contracts'
import {
  filterTaskList,
  formatTaskListLine,
  formatTaskStatus,
  runTask
} from '../../../../cli/entry/internal/task.js'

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
  created: 1,
  author: 'user',
  history: [],
  ...overrides
})

describe('CLI personal task list filtering and status formatting', () => {
  let prevBotEnv: string | undefined
  let prevWorkerEnv: string | undefined

  beforeEach(() => {
    prevBotEnv = process.env.HARBOR_BOT_ID
    prevWorkerEnv = process.env.HARBOR_WORKER_OWNER
    delete process.env.HARBOR_BOT_ID
    delete process.env.HARBOR_WORKER_OWNER
  })

  afterEach(() => {
    if (prevBotEnv === undefined) delete process.env.HARBOR_BOT_ID
    else process.env.HARBOR_BOT_ID = prevBotEnv
    if (prevWorkerEnv === undefined) delete process.env.HARBOR_WORKER_OWNER
    else process.env.HARBOR_WORKER_OWNER = prevWorkerEnv
  })

  it('formats 4 personal task states clearly', () => {
    expect(formatTaskStatus({ status: 'todo' })).toBe('todo')
    expect(formatTaskStatus({ status: 'in_progress' })).toBe('in_progress')
    expect(formatTaskStatus({ status: 'done' })).toBe('done')
    expect(formatTaskStatus({ status: 'cancelled' })).toBe('cancelled')

    expect(
      formatTaskListLine(
        makeTask('12', { priority: 1, status: 'in_progress', title: 'Redesign board' })
      )
    ).toBe('#12  P1  in_progress  Redesign board')
  })

  it('filters tasks by --status and --all', () => {
    const rows = [
      makeTask('1', { status: 'todo' }),
      makeTask('2', { status: 'in_progress' }),
      makeTask('3', { status: 'done' }),
      makeTask('4', { status: 'cancelled' }),
      makeTask('5', { status: 'done', archived: true })
    ]

    expect(filterTaskList(rows, {}).map((t) => t.id)).toEqual(['1', '2', '3', '4'])
    expect(filterTaskList(rows, { all: true }).map((t) => t.id)).toEqual(['1', '2', '3', '4', '5'])
    expect(filterTaskList(rows, { status: 'in_progress' }).map((t) => t.id)).toEqual(['2'])
    expect(filterTaskList(rows, { status: 'done', all: true }).map((t) => t.id)).toEqual(['3', '5'])
    expect(filterTaskList(rows, { status: 'todo' }).map((t) => t.id)).toEqual(['1'])
  })

  it('rejects invalid --status, missing --confirm on delete, and Bot/Worker callers before opening RPC', async () => {
    const badStatus = await runTask({
      subcommand: 'list',
      positionals: [],
      flags: { status: 'waiting' }
    })
    expect(badStatus.exitCode).toBe(2)
    expect('error' in badStatus ? badStatus.error?.message : '').toContain('--status')

    const unconfirmedDelete = await runTask({
      subcommand: 'delete',
      positionals: ['1'],
      flags: {}
    })
    expect(unconfirmedDelete.exitCode).toBe(2)
    expect('error' in unconfirmedDelete ? unconfirmedDelete.error?.message : '').toContain('--confirm')

    for (const subcommand of ['link', 'unlink'] as const) {
      const missingSession = await runTask({
        subcommand,
        positionals: ['1'],
        flags: {}
      })
      expect(missingSession.exitCode).toBe(2)
      expect('error' in missingSession ? missingSession.error?.message : '').toContain('--session')
    }

    const prevBot = process.env.HARBOR_BOT_ID
    process.env.HARBOR_BOT_ID = 'bot_1'
    try {
      const fromBot = await runTask({ subcommand: 'list', positionals: [], flags: {} })
      expect(fromBot.exitCode).toBe(2)
      expect('error' in fromBot ? fromBot.error?.message : '').toContain('Bots and Workers')
    } finally {
      if (prevBot === undefined) delete process.env.HARBOR_BOT_ID
      else process.env.HARBOR_BOT_ID = prevBot
    }
  })

  it('validates natural-calendar recurrence flags on task schedule before opening RPC', async () => {
    const missingEvery = await runTask({
      subcommand: 'schedule',
      positionals: ['rule-1'],
      flags: { time: '09:00' }
    })
    expect(missingEvery.exitCode).toBe(2)
    expect('error' in missingEvery ? missingEvery.error?.message : '').toContain('--every')

    const badEvery = await runTask({
      subcommand: 'schedule',
      positionals: ['rule-1'],
      flags: { every: 'biweekly' }
    })
    expect(badEvery.exitCode).toBe(2)
    expect('error' in badEvery ? badEvery.error?.message : '').toContain('--every')

    const badOnMiss = await runTask({
      subcommand: 'schedule',
      positionals: ['rule-1'],
      flags: { every: 'daily', 'on-miss': 'blast' }
    })
    expect(badOnMiss.exitCode).toBe(2)
    expect('error' in badOnMiss ? badOnMiss.error?.message : '').toContain('--on-miss')

    const badTime = await runTask({
      subcommand: 'schedule',
      positionals: ['rule-1'],
      flags: { every: 'weekdays', time: '25:99' }
    })
    expect(badTime.exitCode).toBe(2)
    expect('error' in badTime ? badTime.error?.message : '').toContain('--time')

    const badCreateSafety = await runTask({
      subcommand: 'create',
      positionals: [],
      flags: { title: 'Test', safety: 'yolo' }
    })
    expect(badCreateSafety.exitCode).toBe(2)
    expect('error' in badCreateSafety ? badCreateSafety.error?.message : '').toContain('--safety')

    const badEditSafety = await runTask({
      subcommand: 'edit',
      positionals: ['t1'],
      flags: { safety: 'unknown' }
    })
    expect(badEditSafety.exitCode).toBe(2)
    expect('error' in badEditSafety ? badEditSafety.error?.message : '').toContain('--safety')
  })
})
