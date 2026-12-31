import { expect, it, onTestFinished } from 'vitest'
import { createTaskService } from '../../../../core/task/index.js'

function setup() {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => tasks.close())
  return tasks
}

it('rejects a blank title without leaving a partial task, then accepts a corrected title once', () => {
  const tasks = setup()
  for (const title of ['   ', ' \t ']) {
    expect(() => tasks.command({ action: 'create', fields: { title } })).toThrow('请填写任务标题')
  }
  expect(tasks.list()).toEqual([])
  const created = tasks.command({ action: 'create', fields: { title: '核对清单' } })
  expect(created.id).toMatch(/\S/)
  expect(tasks.list()).toEqual([
    expect.objectContaining({ id: created.id, title: '核对清单', status: 'todo' })
  ])
})

it('a stale completion cannot overwrite an active task or append history', () => {
  const tasks = setup()
  const { id, version } = tasks.command({ action: 'create', fields: { title: '并发修改' } })
  const active = tasks.command({ action: 'start', id, version })
  expect(active.status).toBe('in_progress')
  expect(active.version).toBeGreaterThan(version)
  const before = structuredClone(tasks.list())
  expect(() => tasks.command({ action: 'complete', id, version })).toThrow('任务已更新')
  expect(tasks.list()).toEqual(before)
  expect(tasks.command({ action: 'complete', id, version: active.version }).status).toBe('done')
})
