import { liveView } from '../plugin-api/index.js'
import { lazy } from 'react'
import { TaskEntry, TaskSearch } from './internal/TaskEntry.js'

const feature = {
  kind: 'custom',
  root: 'task',
  order: 0,
  children: ['task', 'structured', 'pty'],
  search: TaskSearch,
  Entry: liveView('task', 'TaskEntry', TaskEntry),
  View: liveView('task', 'TaskCenter', lazy(async () => ({ default: (await import('./internal/TaskCenter.js')).TaskCenter })))
} as const

export const taskPlugin = {
  id: 'harbor.tasks',
  label: 'nav.tasks',
  panels: [],
  feature,
  // Existing standalone page consumers use this same declaration.
  page: feature
} as const
