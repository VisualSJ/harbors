import { liveView } from '../plugin-api/index.js'
import { lazy } from 'react'
import { TaskEntry } from './internal/TaskEntry.js'

export const taskPlugin = {
  id: 'harbor.tasks',
  label: 'nav.tasks',
  panels: [],
  page: {
    Entry: liveView('task', 'TaskEntry', TaskEntry),
    View: liveView('task', 'TaskCenter', lazy(async () => ({ default: (await import('./internal/TaskCenter.js')).TaskCenter })))
  }
} as const
