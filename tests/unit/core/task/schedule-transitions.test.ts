import { expect, it, onTestFinished } from 'vitest'
import { createTaskService } from '../../../../core/task/index.js'

it('replaces a recurring schedule with a one-shot trigger', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const at = Date.now() + 60000
  const task = tasks.command({
    action: 'create',
    fields: { title: 'cycle' },
    recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '08:00', timeZone: 'Asia/Shanghai' }
  })
  const saved = tasks.command({ action: 'schedule', id: task.id, at })
  expect(saved.schedule).toEqual({ at })
  tasks.tick(at)
  tasks.tick(at + 86400000)
  expect(tasks.list()[0]?.schedule).toBeUndefined()
  expect(tasks.list()[0]?.runs).toHaveLength(1)
})
it('preserves pause while changing tiers and retains the rule when editing only the next time', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const at = Date.now() + 60_000
  const { id } = tasks.command({ action: 'create', fields: { title: 'pause' }, at, minutes: 60 })
  tasks.command({ action: 'pause', id })
  expect(tasks.command({ action: 'edit', id, at: at + 1 }).schedule?.minutes).toBe(60)
  expect(tasks.command({ action: 'schedule', id, at }).schedule).toEqual({ at, paused: true })
  tasks.tick(at)
  expect(tasks.list()[0]?.activeCycleRunId).toBeUndefined()
})

it('prevents restoring a child under a newly recurring parent', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const parent = tasks.command({ action: 'create', fields: { title: 'parent' } })
  const child = tasks.command({ action: 'create', fields: { title: 'child', parent: parent.id } })
  tasks.command({ action: 'archive', id: child.id })
  tasks.command({ action: 'schedule', id: parent.id, at: Date.now() + 60000, minutes: 60 })
  expect(() => tasks.command({ action: 'restore', id: child.id })).toThrow('循环任务')
})
it('restores the ability to confirm a missed run after undo', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const at = Date.now() - 1200000
  const { id } = tasks.command({
    action: 'create',
    fields: { title: 'undo', assigneeBotId: 'bot' },
    at,
    minutes: 60
  })
  tasks.tick()
  expect(tasks.list()[0]?.missedScheduleAtMs).toBe(at)
  tasks.command({ action: 'complete', id })
  expect(tasks.command({ action: 'reopen', id }).missedScheduleAtMs).toBe(at)
  expect(tasks.command({ action: 'confirmMissedRun', id }).status).toBe('in_progress')
})
it('rejects a manual trigger during an active cycle', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const { id } = tasks.command({
    action: 'create',
    fields: { title: 'run', assigneeBotId: 'bot' },
    at: Date.now() - 1000,
    minutes: 60
  })
  tasks.tick()
  expect(tasks.list()[0]?.runs?.[0]?.status).toBe('running')
  expect(() => tasks.command({ action: 'runNow', id })).toThrow('当前期次')
  expect(tasks.list()[0]?.runs?.filter((r) => r.status === 'running')).toHaveLength(1)
})
it('does not confuse a new interval anchor with a prior slot', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const now = Date.now()
  const { id } = tasks.command({ action: 'create', fields: { title: 'change' }, at: now - 1000, minutes: 60 })
  tasks.tick(now)
  tasks.command({ action: 'complete', id })
  tasks.command({ action: 'schedule', id, at: now + 60000, minutes: 30 })
  tasks.tick(now + 60001)
  expect(tasks.list()[0]?.runs).toHaveLength(2)
})

it('restores a pending launch but never redispatches a linked session on undo', () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  const { id } = tasks.command({
    action: 'create',
    fields: { title: 'undo', assigneeBotId: 'bot' },
    at: Date.now() + 60000,
    minutes: 60
  })
  const run = tasks.command({ action: 'runNow', id, runNowSafetyMode: 'plan' })
  tasks.command({ action: 'complete', id })
  const restored = tasks.command({ action: 'reopen', id })
  expect(tasks.readyForBot()[0]).toMatchObject({
    activeLaunchId: run.activeLaunchId,
    pendingLaunchOverride: { safetyMode: 'plan' }
  })
  expect(
    tasks.linkSession(id, restored.version, 'session', undefined, 'bot', run.activeLaunchId)
  ).toBeDefined()
  tasks.command({ action: 'complete', id })
  tasks.command({ action: 'reopen', id })
  expect(tasks.readyForBot()).toHaveLength(0)
})
