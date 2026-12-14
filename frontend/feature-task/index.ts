import { liveView } from '../plugin-api/index.js'
import { createElement, lazy } from 'react'
import type { Props } from './internal/TaskCenter.js'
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

export const recurringPlugin = {
  id: 'harbor.recurring',
  label: 'nav.recurring',
  panels: [],
  page: {
    Entry: (props: { active: boolean; onSelect: () => void }) =>
      createElement(TaskEntry, { ...props, recurring: true }),
    View: (props: Props) => createElement(taskPlugin.page.View, { ...props, recurring: true })
  }
} as const
