import { liveView } from '../plugin-api/index.js'
import { tasks } from '../state-tasks/index.js'
import { lazy } from 'react'
import { TaskProposal } from './internal/TaskProposal.js'
import { TaskEntry, TaskSearch } from './internal/TaskEntry.js'

export const taskPlugin = {
  id: 'harbor.tasks',
  label: 'nav.tasks',
  panels: [],
  page: {
    search: TaskSearch,
    async interruptedTask(session: string) {
      const result = await tasks.context({ session, action: 'read' })
      if (!result.ok) throw Error(result.error.message)
      return result.value.task?.id
    },
    Accessory: liveView('task', 'ConversationGoal', TaskProposal),
    Entry: liveView('task', 'TaskEntry', TaskEntry),
    View: liveView('task', 'TaskCenter', lazy(async () => ({ default: (await import('./internal/TaskCenter.js')).TaskCenter })))
  }
} as const
