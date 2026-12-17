import { expect, it } from 'vitest'
import { add, requireTask, validateGraph } from '../../../../core/task/internal/domain.js'
import { taskDocument } from '../../../../core/task/internal/record.js'

it('rejects missing tasks, orphan edges and corrupt persisted status', () => {
  const task = add([], 1, { title: 'Review' }, 'user')
  expect(() => requireTask([task], 2)).toThrow('任务不存在')
  expect(() => validateGraph([{ ...task, parent: 2 }])).toThrow('父任务不存在')
  expect(() => validateGraph([{ ...task, depends: [2] }])).toThrow('依赖任务不存在')
  expect(() => taskDocument({ ...task, status: 'broken' as typeof task.status })).toThrow('Unknown task status')
})
