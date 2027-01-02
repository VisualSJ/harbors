import { lstat } from 'node:fs/promises'
import { accessibleDirectory, workerDirectory } from '@harbor/core'
import { hostKey, taskExecutionSessionId, type WorkerDispatch } from '@harbor/contracts'
import type { RpcDispatcherDeps } from './rpc-helpers.js'

// Registration can use a platform alias (e.g. /var on macOS). Never follow a
// replacement symlink at the checkout or accept a stale subdirectory grant.
export async function validWorkerDirectory(deps: RpcDispatcherDeps, workspaceId: string, cwd: string) {
  const project = deps.workspaceService.get(workspaceId)
  if (!project) return false
  try {
    if ((await lstat(project.path)).isSymbolicLink()) return false
    const directory = await accessibleDirectory(cwd)
    if (!directory || (cwd !== project.path && directory !== cwd)) return false
    return await workerDirectory(project.path, cwd) === directory &&
      deps.workspaceService.get(workspaceId)?.path === project.path
  } catch {
    return false
  }
}

// Only a delivered execution can claim project work. Never infer it from task bookmarks.
export function projectWork(deps: RpcDispatcherDeps, parent: string) {
  const tasks = deps.tasks
  const node = tasks?.getNodeId()
  const qualified = node ? hostKey(node, parent) : undefined
  const active = tasks?.list().filter(t => !t.archived && ['in_progress', 'paused', 'pending_review'].includes(t.status)) ?? []
  const owners = active.filter(t => {
    const id = taskExecutionSessionId(t)
    return id && (id === parent || id === qualified)
  })
  const task = owners.length === 1 ? owners[0] : undefined
  const taskId = task?.id
  const cycleRunId = task?.activeCycleRunId
  function matches(d?: WorkerDispatch) {
    return !!taskId && d?.taskId === taskId && (d.cycleRunId ?? undefined) === cycleRunId
  }
  function conflict(d?: WorkerDispatch) {
    if (owners.length > 1 || task?.pendingDelivery) return '任务执行归属待确认，请等待移交完成'
    if (task && (task.manualHold || task.stopPending || task.status !== 'in_progress' || tasks?.heldAbove?.(task))) return '任务已暂停或待验收，不能派发项目工作'
    if (!d) return
    if (d.finishedAtMs === null && (d.parentSessionId !== parent || (d.taskId && !matches(d)))) {
      return '项目会话仍有未结束的委派，请等待或新建会话'
    }
    if (d.taskId && !matches(d) && active.some(t => t.id === d.taskId)) {
      return '项目会话正由其他任务或周期占用，请等待或新建会话'
    }
  }
  return { taskId, cycleRunId, matches, conflict }
}

export function selectProjectWorker(
  deps: RpcDispatcherDeps, parent: string, botId: string, workspaceId: string, cwd: string,
  requested: string | undefined, userSelected: boolean
) {
  const { workers, sessionService } = deps
  const work = projectWork(deps, parent)
  if (!workers || (!requested && !work.taskId)) return
  const candidates = requested
    ? [sessionService.getSession(requested)]
    : [...sessionService.listSessions(workspaceId)].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  for (const s of candidates) {
    if (!s || s.workspaceId !== workspaceId || s.cwd !== cwd || s.sideOfSessionId || s.botId ||
        s.agentMode !== 'structured' || s.delegatedFrom ||
        (s.createdByBotId !== botId && !(userSelected && !s.createdByBotId && !s.createdBySessionId))) continue
    const last = workers.latest(s.sessionId)
    if (!requested && (!work.matches(last) || last?.status !== 'completed')) continue
    const reason = work.conflict(last)
    if (reason) {
      if (requested) throw Error(reason)
      continue
    }
    if (s.management !== 'active' || (s.activity && s.activity !== 'idle') ||
        (s.status !== 'idle' && !(s.status === 'dormant' && s.resumable)) ||
        s.pendingApprovalCount || last?.finishedAtMs === null || deps.queues?.get(s.sessionId).items.length ||
        !s.capabilities?.includes('send')) continue
    return s
  }
  if (requested) throw Error('指定的项目会话不可用，请核对项目、目录、权限及空闲状态，等待或新建会话')
}
