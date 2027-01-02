import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { lstat, stat } from 'node:fs/promises'
import { accessibleDirectory, workerDirectory } from '@harbor/core'
import { hostKey, taskExecutionSessionId, type TaskRecord, type WorkerDispatch } from '@harbor/contracts'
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

const git = promisify(execFile)

// Compare the live checkout, not the branch cached at project registration.
export async function checkoutKey(cwd: string) {
  const run = async (...args: string[]) =>
    (await git('git', ['-C', cwd, ...args], { timeout: 2000 })).stdout.trimEnd()
  try {
    const dir = await stat(cwd)
    let identity: string
    try {
      const tree = await run('rev-parse', '--absolute-git-dir')
      const branch = await run('symbolic-ref', '-q', 'HEAD').catch(() => run('rev-parse', '--verify', 'HEAD'))
      identity = JSON.stringify([tree, branch])
    } catch (error) {
      if (!String(error).includes('not a git repository')) return
      identity = 'plain'
    }
    return createHash('sha256').update(JSON.stringify([dir.dev, dir.ino, identity])).digest('hex')
  } catch { return }
}

function blocked(t: TaskRecord) {
  return t.archived || t.pendingDelivery || t.manualHold || t.stopPending || t.wakeUncertain ||
    t.executionOffline || t.pauseFence || t.cancelFence || t.launchError || t.activeLaunchId ||
    t.dispatchRequestedAtMs !== undefined || t.waitingForHost || (t.stopRequest && t.stopRequest.id !== t.stopAck)
}

// 09: replace this temporary owner lookup with @harbor/core effectiveTaskOwner from 10.
function effectiveTaskOwner(rows: readonly TaskRecord[], task: TaskRecord): string | undefined {
  const seen = new Set<string>()
  let current = task
  while ((current as TaskRecord & { inlineParent?: boolean }).inlineParent) {
    if (seen.has(current.id) || current.launchSessionId || current.activeCycleRunId || blocked(current)) return
    seen.add(current.id)
    const next = rows.find(t => t.id === current.parent)
    if (!next || next.status !== 'in_progress' || blocked(next) ||
        (current.assigneeBotId && current.assigneeBotId !== next.assigneeBotId)) return
    current = next
  }
  return taskExecutionSessionId(current)
}

export function projectWork(deps: RpcDispatcherDeps, parent: string, requested?: unknown) {
  const tasks = deps.tasks
  const node = tasks?.getNodeId()
  const qualified = node ? hostKey(node, parent) : undefined
  const rows = tasks?.list() ?? []
  const local = (id?: string) => !!id && (id === parent || id === qualified)
  const owners = rows.filter(t => !t.archived && ['in_progress', 'paused', 'pending_review'].includes(t.status)
    && local(taskExecutionSessionId(t)))
  const root = owners.length === 1 ? owners[0] : undefined
  const task = requested === undefined ? root : rows.find(t => t.id === requested)
  const taskId = task?.id
  const cycleRunId = task?.activeCycleRunId
  function matches(d?: WorkerDispatch) {
    return !!taskId && d?.taskId === taskId && (d.cycleRunId ?? undefined) === cycleRunId
  }
  function rank(d?: WorkerDispatch) {
    if (matches(d)) return 0
    if (!task || !d?.taskId || task.id === d.taskId) return Infinity
    const old = rows.find(t => t.id === d.taskId)
    if (!old || old.status !== 'done' || blocked(old) || old.schedule?.recurrence || old.schedule?.minutes) return Infinity
    if (task.depends.includes(old.id)) return 1
    return task.parent && task.parent === old.parent ? 2 : Infinity
  }
  function conflict(d?: WorkerDispatch) {
    if (requested !== undefined && (!root || !task || !local(effectiveTaskOwner(rows, task)))) {
      return '任务不在当前负责会话范围内，禁止冒用或抢占其他任务占用的会话'
    }
    if (owners.length > 1 || root?.pendingDelivery) return '任务执行归属待确认，请等待移交完成'
    if ([root, task].some(t => t && (blocked(t) || t.status !== 'in_progress' || tasks?.heldAbove?.(t)))) {
      return '任务已暂停、待确认或待验收，不能派发项目工作'
    }
    if (!d) return
    if (d.finishedAtMs === null && (d.parentSessionId !== parent || (d.taskId && !matches(d)))) {
      return '项目会话仍有未结束的委派，请等待或新建会话'
    }
    if (d.taskId && !matches(d)) {
      const old = rows.find(t => t.id === d.taskId)
      if (!old || old.status !== 'done' || blocked(old) || old.id === taskId ||
          d.status !== 'completed' || deps.workers?.archiveBlocker(d.workerSessionId)) {
        return '项目会话正由其他任务或周期占用，或回执未确认，请等待或新建会话'
      }
    }
  }
  return { taskId, cycleRunId, matches, rank, conflict }
}

export function takenOver(deps: RpcDispatcherDeps, d: WorkerDispatch) {
  return d.endSeq != null && deps.agentSupervisor.listAgentEvents(d.workerSessionId, d.endSeq)
    .some(e => e.event.type === 'turn.started')
}

export function selectProjectWorker(
  deps: RpcDispatcherDeps, parent: string, botId: string, workspaceId: string, cwd: string,
  requested: string | undefined, userSelected: boolean, taskId: unknown, key?: string
) {
  const { workers, sessionService } = deps
  const work = projectWork(deps, parent, taskId)
  if (!workers || (!requested && !work.taskId)) return
  const candidates = requested
    ? [sessionService.getSession(requested)]
    : [...sessionService.listSessions(workspaceId)].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  let best
  let priority = Infinity
  for (const s of candidates) {
    if (!s || s.workspaceId !== workspaceId || s.cwd !== cwd || s.sideOfSessionId || s.botId ||
        s.agentMode !== 'structured' || s.delegatedFrom ||
        (s.createdByBotId !== botId && !(userSelected && !s.createdByBotId && !s.createdBySessionId))) continue
    const last = workers.latest(s.sessionId)
    const rank = work.rank(last)
    if (!requested && (rank >= priority || last?.status !== 'completed')) continue
    const reason = work.conflict(last)
    if (reason) {
      if (requested) throw Error(reason)
      continue
    }
    if (last && (last.independentReview || !key || last.checkoutKey !== key || takenOver(deps, last))) continue
    if (s.management !== 'active' || (s.activity && s.activity !== 'idle') ||
        (s.status !== 'idle' && !(s.status === 'dormant' && s.resumable)) ||
        s.pendingApprovalCount || last?.finishedAtMs === null || deps.queues?.get(s.sessionId).items.length ||
        !s.capabilities?.includes('send')) continue
    if (requested || rank === 0) return s
    best = s
    priority = rank
  }
  if (requested) throw Error('指定的项目会话不可用，请核对项目、目录、权限及空闲状态，等待或新建会话')
  return best
}
