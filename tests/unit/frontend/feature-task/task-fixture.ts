import type { TaskRecord } from '@harbor/contracts'

export const taskRecord = (id: string | number, overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  id: String(id),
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
