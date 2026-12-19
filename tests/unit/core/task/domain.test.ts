import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { add, blockers, formatTaskPrompt, log, requireTask, validateGraph } from '../../../../core/task/internal/domain.js'
import { createTaskRepository, taskDocument } from '../../../../core/task/internal/record.js'
import type { TaskRecord } from '@harbor/contracts'

it('validates task lookup, DAG dependencies, hierarchy cycles and blockers', () => {
  const rows: TaskRecord[] = []
  const first = add(rows, '1', { title: 'Design' }, 'user')
  const second = add(rows, '2', { title: 'Build', depends: ['1'] }, 'user')
  const parent = add(rows, '3', { title: 'Release', depends: ['1', '2'] }, 'user')
  const childTodo = add(rows, '4', { title: 'Checklist', parent: '3' }, 'user')
  const childCancelled = add(rows, '5', { title: 'Optional', parent: '3' }, 'user')
  childCancelled.status = 'cancelled'
  log(first, 'note')

  expect(requireTask(rows, '1').id).toBe('1')
  expect(() => requireTask(rows, '99')).toThrow('任务不存在')
  expect(() => validateGraph(rows)).not.toThrow()
  expect(blockers(rows, parent).map((t) => t.id)).toEqual(['1', '2', '4'])

  first.status = 'done'
  second.status = 'done'
  childTodo.status = 'done'
  expect(blockers(rows, parent)).toEqual([])

  expect(() => validateGraph([{ ...first, parent: '99' }])).toThrow('父任务不存在')
  expect(() => validateGraph([{ ...first, depends: ['99'] }])).toThrow('依赖任务不存在')
  expect(() =>
    validateGraph([
      { ...first, depends: ['2'] },
      { ...second, depends: ['1'] }
    ])
  ).toThrow('任务层级或依赖存在循环')
})

it('normalizes legacy records and persists task documents in SQLite', () => {
  const base = add([], 1, { title: 'Review' }, 'user')
  expect(() => taskDocument({ ...base, status: 'broken' as TaskRecord['status'] })).toThrow(
    'Unknown task status'
  )

  for (const legacy of [
    'in_progress',
    'needs_me',
    'queued',
    'running',
    'tracking',
    'waiting',
    'review',
    'failed'
  ]) {
    expect(taskDocument({ ...base, status: legacy as TaskRecord['status'] }).status).toBe(
      'in_progress'
    )
  }
  expect(taskDocument({ ...base, status: 'done' }).status).toBe('done')
  expect(taskDocument({ ...base, status: 'cancelled' }).status).toBe('cancelled')

  const sparse = taskDocument({
    id: 7,
    title: 'Sparse',
    version: 3,
    created: 100,
    author: 'bot:helper',
    status: 'todo',
    schedule: { at: 500, minutes: 60 },
    history: [
      { time: 1, action: 'create', note: '', author: 'user' },
      { time: 2, action: 'session', note: 'legacy', author: 'bot:helper' }
    ]
  } as unknown as TaskRecord)
  expect(sparse).toMatchObject({
    id: '7',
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
    author: 'user',
    schedule: { at: 500, minutes: 60 },
    history: [{ time: 1, action: 'create', note: '', author: 'user' }]
  })
  expect(taskDocument({ ...base, author: 'system' }).author).toBe('system')
  expect(taskDocument({ ...base, author: 'schedule #2' }).author).toBe('schedule #2')
  expect(
    taskDocument({ ...base, assigneeBotId: 'bot_1', sessionId: 'sess_1' })
  ).toMatchObject({ assigneeBotId: 'bot_1', sessionId: 'sess_1', sessionIds: ['sess_1'] })
  expect(
    taskDocument({
      ...base,
      sessionIds: [' sess_a ', '', 'sess_b', 'sess_a'],
      sessionId: 'sess_b'
    })
  ).toMatchObject({ sessionId: 'sess_a', sessionIds: ['sess_a', 'sess_b'] })
  expect(add([], 10, { title: 'Prelinked', sessionIds: ['s1', 's1', 's2'] }, 'user')).toMatchObject({
    sessionId: 's1',
    sessionIds: ['s1', 's2']
  })
  expect(formatTaskPrompt({ title: 'Title only', description: '  ', acceptance: '' })).toBe('Title only')
  expect(formatTaskPrompt({ title: 'Full', description: 'Desc', acceptance: 'Check' })).toBe('Full\n\nDesc\n\nCheck')

  const db = new DatabaseSync(':memory:')
  try {
    const emptyRepo = createTaskRepository(db)
    expect(emptyRepo.sequence).toBe(0)
    emptyRepo.save(base)
    const repo = createTaskRepository(db)
    expect(repo.list().map((t) => t.title)).toEqual(['Review'])
    repo.save({ ...base, id: '2', title: 'Saved' })
    expect(repo.list().map((t) => t.title)).toEqual(['Review', 'Saved'])
    repo.remove('1')
    expect(repo.list().map((t) => t.id)).toEqual(['2'])
  } finally {
    db.close()
  }
})
