import { lazy } from 'react'
import { TaskEntry } from './internal/TaskEntry.js'
import { ConversationGoal } from './internal/ConversationGoal.js'

export const taskPlugin = {
  id: 'harbor.tasks',
  label: 'nav.tasks',
  panels: [],
  page: {
    Entry: TaskEntry,
    View: lazy(async () => ({ default: (await import('./internal/TaskCenter.js')).TaskCenter })),
    Accessory: ConversationGoal
  }
} as const
