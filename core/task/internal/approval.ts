import type { DatabaseSync } from 'node:sqlite'
import {
  managedTaskDecision, TaskCommandSchema, TaskApprovalChangesSchema,
  type TaskApproval, type TaskApprovalChanges, type TaskCommand, type TaskRecord
} from '@harbor/contracts'
import { createApprovalStore } from './approval-store.js'

function reviewedCommand(original: TaskCommand, changes?: TaskApprovalChanges) {
  const command = TaskCommandSchema.parse(original)
  if (!changes) return command
  const edits = TaskApprovalChangesSchema.parse(changes)
  for (const key of ['title', 'description', 'acceptance'] as const) {
    if (edits[key] === undefined) continue
    if (command.fields?.[key] === undefined) throw Error('不能添加原申请以外的字段')
    command.fields[key] = edits[key]
  }
  if (edits.timeOfDay !== undefined) {
    if (!command.recurrence?.timeOfDay) throw Error('原申请没有循环时间')
    command.recurrence.timeOfDay = edits.timeOfDay
  }
  return command
}

export function createTaskApprovals(db: DatabaseSync, now: () => number, node: () => string,
  resolve: (session: string, command: TaskCommand) => TaskRecord | undefined,
  execute: (item: TaskApproval, finish: (task: TaskRecord) => void) => void
) {
  const store = createApprovalStore<TaskApproval>(db, 'task', node, now)
  function request(session: string, id: string, raw: TaskCommand) {
    const command = TaskCommandSchema.parse(raw)
    if (managedTaskDecision(command) !== 'confirm') throw Error('该操作不支持申请确认')
    return store.request(session, id, command, () => {
      const target = resolve(session, command)
      const time = now()
      return {
        requestId: id, sessionId: session, command, status: 'pending', createdAt: time,
        targetBotId: target?.assigneeBotId ?? undefined, targetDue: target?.due ?? undefined,
        paused: target?.schedule?.paused, expiresAt: time + 15 * 60000,
        targetTitle: target?.title, taskId: target?.id, version: target?.version
      }
    })
  }
  function decide(id: string, allow: boolean, reviewer: string, changes?: TaskApprovalChanges) {
    return store.decide(id, reviewer, allow, (item, finish) => {
      const command = reviewedCommand(item.command, changes)
      if (managedTaskDecision(command) !== 'confirm') throw Error('权限规则已变化，请重新申请')
      const target = resolve(item.sessionId, command)
      if (target?.id !== item.taskId || target?.version !== item.version) throw Error('任务已变化，请重新确认')
      execute({ ...item, command }, task => finish({
        command, taskId: task.id, version: task.version, paused: task.schedule?.paused,
        nextRunAt: task.schedule?.paused ? undefined : task.schedule?.at
      }))
    })
  }
  return { get: store.get, list: store.list, request, decide }
}
