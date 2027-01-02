import { SidebarFooterItem, useNavigationGroup, useNavigationScroll } from '../../design-system/index.js'
import { TaskCompletionButton } from './TaskCompletionButton.js'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { isRecurringSchedule, type TaskSessionMirror } from '@harbor/contracts'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BoardIcon,
  CalendarIcon,
  TreeDisclosure,
  ClockIcon,
  FlagIcon,
  HostLabel,
  type HostBadgeMeta,
  UnlinkIcon,
  PauseIcon,
  RepeatIcon,
  SessionTreeRow,
  StatusDot,
  useI18n
} from '../../design-system/index.js'
import type { PageSelection, PeerHost } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
import type { useTaskFlags } from './task-flags.js'
import { taskKey, type taskRelations } from './task-planning.js'
import {
  canEditTask,
  descendantAttention,
  formatScheduleCompactBadge,
  formatShortDay,
  formatShortDue,
  isActivePersonalRecurringCycle,
  isUpcomingScheduledTask,
  newestTaskFirst,
  recentlyUpdatedTaskFirst,
  resolveLinkedSessions,
  sessionTargets,
  summarizeTaskSessions,
  taskSessionIds,
  type TaskLinkedSessionOption
} from './task-view.js'

export function taskPath(rows: readonly HostedTask[], task: HostedTask) {
  const path = [task]
  const seen = new Set([task.id])
  let id = task.parent
  while (id && !seen.has(id)) {
    const parent = rows.find((row) => row.id === id && (row.host ?? '') === (task.host ?? ''))
    if (!parent) break
    seen.add(id)
    path.unshift(parent)
    id = parent.parent
  }
  return path
}

export type TaskSortMode = 'smart' | 'priority' | 'due' | 'created'

function targetDeadlineMs(task: Pick<HostedTask, 'due' | 'planned'>): number {
  let plannedMs = Number.POSITIVE_INFINITY
  if (task.planned) {
    const [y, m, d] = task.planned.split('-').map(Number)
    if (y && m && d) {
      plannedMs = new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
    }
  }
  const dueMs = task.due != null ? task.due : Number.POSITIVE_INFINITY
  return Math.min(dueMs, plannedMs)
}

function compareDeadlineMs(a: HostedTask, b: HostedTask): number {
  const ta = targetDeadlineMs(a)
  const tb = targetDeadlineMs(b)
  if (ta === tb) return 0
  return ta < tb ? -1 : 1
}

function sortUpcomingScheduled(rows: readonly HostedTask[]): HostedTask[] {
  const bucketOf = (t: HostedTask) => {
    if (t.missedScheduleAtMs !== undefined || Boolean(t.launchError)) return 0
    if (t.schedule?.paused) return 2
    return 1
  }
  return [...rows].sort((a, b) => {
    const ba = bucketOf(a)
    const bb = bucketOf(b)
    if (ba !== bb) return ba - bb
    const atA = a.schedule?.at ?? Number.POSITIVE_INFINITY
    const atB = b.schedule?.at ?? Number.POSITIVE_INFINITY
    if (atA !== atB) return atA - atB
    return newestTaskFirst(a, b)
  })
}

export function sortOpenRootTasks(
  roots: readonly HostedTask[],
  today: string,
  options: {
    readonly hosts?: readonly PeerHost[]
    readonly sessionsById: ReadonlyMap<string, TaskLinkedSessionOption>
    readonly resolveMirror?: (id: string) => TaskSessionMirror | undefined
    readonly botName?: (botId: string) => string | undefined
    readonly locale: 'zh' | 'en'
    readonly attention: ReturnType<typeof descendantAttention>
    readonly sortMode?: TaskSortMode
  }
): {
  readonly review: HostedTask[]
  readonly paused: HostedTask[]
  readonly inProgress: HostedTask[]
  readonly upcoming: HostedTask[]
  readonly todo: HostedTask[]
} {
  const mode = options.sortMode ?? 'smart'
  const heldRoots = (compare: (a: HostedTask, b: HostedTask) => number) => ({
    review: roots.filter(t => t.status === 'pending_review').sort(compare),
    paused: roots.filter(t => t.status === 'paused').sort(compare)
  })
  const rawInProgress = roots.filter((t) => t.status === 'in_progress')
  const rawUpcoming = roots.filter((t) => isUpcomingScheduledTask(t))
  const rawTodo = roots.filter((t) => t.status === 'todo' && !isUpcomingScheduledTask(t))
  const upcoming = sortUpcomingScheduled(rawUpcoming)

  if (mode === 'created') {
    return {
      ...heldRoots(newestTaskFirst),
      inProgress: [...rawInProgress].sort(newestTaskFirst),
      upcoming,
      todo: [...rawTodo].sort(newestTaskFirst)
    }
  }

  if (mode === 'priority') {
    const byPriority = (a: HostedTask, b: HostedTask) =>
      a.priority - b.priority || compareDeadlineMs(a, b) || newestTaskFirst(a, b)
    return {
      ...heldRoots(byPriority),
      inProgress: [...rawInProgress].sort(byPriority),
      upcoming,
      todo: [...rawTodo].sort(byPriority)
    }
  }

  if (mode === 'due') {
    const byDue = (a: HostedTask, b: HostedTask) =>
      compareDeadlineMs(a, b) || a.priority - b.priority || newestTaskFirst(a, b)
    return {
      ...heldRoots(byDue),
      inProgress: [...rawInProgress].sort(byDue),
      upcoming,
      todo: [...rawTodo].sort(byDue)
    }
  }

  const rankOf = (row: HostedTask) => {
    const targets = sessionTargets(row, options, options.attention.get(taskKey(row)))
    return targets[0]?.attentionRank ?? 4
  }
  const inProgress = [...rawInProgress].sort(
    (a, b) => rankOf(a) - rankOf(b) || a.priority - b.priority || newestTaskFirst(a, b)
  )

  const urgencyBucket = (t: HostedTask) => {
    if (t.missedScheduleAtMs !== undefined || Boolean(t.launchError)) return 0
    if (t.due != null && formatShortDue(t.due, today, options.locale).urgent) return 1
    if (t.planned && t.planned <= today) return 2
    if (t.priority <= 1) return 3
    if (t.planned && t.planned > today) return 4
    return 5
  }
  const todo = [...rawTodo].sort((a, b) => {
    const ua = urgencyBucket(a)
    const ub = urgencyBucket(b)
    if (ua !== ub) return ua - ub
    if (ua === 4 && a.planned && b.planned && a.planned !== b.planned) {
      return a.planned.localeCompare(b.planned)
    }
    return a.priority - b.priority || newestTaskFirst(a, b)
  })

  return { ...heldRoots(recentlyUpdatedTaskFirst), inProgress, upcoming, todo }
}

export interface TaskTreeProps {
  readonly allRows: readonly HostedTask[]
  readonly flags: ReturnType<typeof useTaskFlags>
  readonly promoted: ReadonlyMap<string, HostedTask>
  readonly reviewRoots?: readonly HostedTask[]
  readonly pausedRoots?: readonly HostedTask[]
  readonly inProgressRoots: readonly HostedTask[]
  readonly upcomingRoots: readonly HostedTask[]
  readonly todoRoots: readonly HostedTask[]
  readonly today: string
  readonly archiveActive?: boolean
  readonly creatingDraftTitle?: string
  readonly busy?: boolean
  readonly relations: ReturnType<typeof taskRelations>
  readonly progress: ReadonlyMap<string, { done: number; total: number }>
  readonly progressByHost?: ReadonlyMap<string, ReadonlyMap<string, { done: number; total: number }>>
  readonly attention: ReturnType<typeof descendantAttention>
  readonly error?: string
  readonly emptyText: string
  readonly selection?: PageSelection
  readonly hosts?: readonly PeerHost[]
  readonly hostBadge?: (id: string, fallbackName?: string) => HostBadgeMeta
  readonly isConnected?: boolean
  readonly sessionsById: ReadonlyMap<string, TaskLinkedSessionOption>
  readonly botName?: (botId: string) => string | undefined
  readonly resolveMirror?: (id: string) => TaskSessionMirror | undefined
  readonly canChange: (task: HostedTask) => boolean
  readonly onFocusDraft?: () => void
  readonly onOpen: (task: HostedTask, sessionId?: string) => void
  readonly onComplete: (task: HostedTask) => void
  readonly onReopen: (task: HostedTask) => void
  readonly onOpenArchiveView?: () => void
}

export function TaskTree({
  allRows,
  flags,
  promoted,
  inProgressRoots,
  pausedRoots = [],
  reviewRoots = [],
  upcomingRoots,
  todoRoots,
  today,
  archiveActive = false,
  creatingDraftTitle,
  busy,
  relations,
  progress,
  progressByHost,
  attention,
  error,
  emptyText,
  selection,
  hosts,
  hostBadge,
  isConnected = true,
  sessionsById,
  botName,
  resolveMirror,
  canChange,
  onFocusDraft,
  onOpen,
  onComplete,
  onReopen,
  onOpenArchiveView
}: TaskTreeProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const treeRef = useNavigationScroll('tasks')
  const keyboardTarget = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!keyboardTarget.current) return
    const names = treeRef.current?.querySelectorAll<HTMLElement>('[data-task-id]')
    const name = Array.from(names ?? []).find(node => node.dataset.taskId === keyboardTarget.current)
    const button = name?.parentElement?.querySelector<HTMLElement>('.task-tree__flag')
    const fallback = treeRef.current?.querySelector<HTMLElement>('.task-tree__group-toggle')
    const target = button ?? fallback
    target?.focus()
    keyboardTarget.current = null
  }, [flags.order, treeRef])
  const [flaggedOpen, setFlaggedOpen] = useNavigationGroup('task.Flagged')
  const flaggedKeys = new Set(flags.order)
  const rootKeys = [...promoted.keys()]
  const dragging = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [pausedOpen, setPausedOpen] = useNavigationGroup('task.Paused')
  const [reviewOpen, setReviewOpen] = useNavigationGroup('task.PendingReview')
  const [inProgressOpen, setInProgressOpen] = useNavigationGroup('task.InProgress')
  const [upcomingOpen, setUpcomingOpen] = useNavigationGroup('task.Upcoming')
  const [todoOpen, setTodoOpen] = useNavigationGroup('task.Todo')
  const [closedSubtaskOverrides, setClosedSubtaskOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map()
  )

  const selectedTask =
    selection && creatingDraftTitle === undefined && !archiveActive
      ? allRows.find((r) => r.id === selection.id && (r.host ?? '') === selection.host)
      : undefined
  const selectedTaskKey = selectedTask ? taskKey(selectedTask) : undefined
  const selectedPath = selectedTask ? taskPath(allRows, selectedTask) : []
  const selectedRoot = selectedPath.find(t => promoted.has(taskKey(t))) ?? selectedPath[0]
  const selectedFlagged = !!selectedRoot && promoted.has(taskKey(selectedRoot))

  useEffect(() => {
    setClosedSubtaskOverrides((prev) => {
      if (prev.size === 0) return prev
      const next = new Map<string, boolean>()
      for (const [k, val] of prev) {
        if (val) next.set(k, true)
      }
      return next.size === prev.size ? prev : next
    })
  }, [selectedTaskKey])

  // Auto-open any collapsed open section when selection navigates to a task inside it
  useLayoutEffect(() => {
    if (!selectedRoot || selectedRoot.archived || selectedRoot.status === 'done' || selectedRoot.status === 'cancelled') {
      return
    }
    if (selectedFlagged) {
      setFlaggedOpen(true)
    } else if (selectedRoot.status === 'in_progress') {
      setInProgressOpen(true)
    } else if (selectedRoot.status === 'paused') {
      setPausedOpen(true)
    } else if (selectedRoot.status === 'pending_review') {
      setReviewOpen(true)
    } else if (isUpcomingScheduledTask(selectedRoot)) {
      setUpcomingOpen(true)
    } else {
      setTodoOpen(true)
    }
  }, [
    selectedFlagged,
    selectedRoot?.host,
    selectedRoot?.id,
    selectedRoot?.archived,
    selectedRoot?.status,
    selectedRoot?.schedule,
    selectedRoot?.activeCycleRunId
  ])

  const childrenByParent = new Map<string, HostedTask[]>()
  for (const row of allRows) {
    if (!row.parent || promoted.has(taskKey(row))) continue
    const parentKey = taskKey(row, row.parent)
    const group = childrenByParent.get(parentKey) ?? []
    group.push(row)
    childrenByParent.set(parentKey, group)
  }

  function subtreeIntersects(start: HostedTask, keys: ReadonlySet<string>): boolean {
    const visited = new Set<string>()
    const stack: HostedTask[] = [start]
    while (stack.length > 0) {
      const cur = stack.pop()!
      const curKey = taskKey(cur)
      if (visited.has(curKey)) continue
      visited.add(curKey)
      if (keys.has(curKey)) return true
      for (const child of childrenByParent.get(curKey) ?? []) {
        if (!child.archived) stack.push(child)
      }
    }
    return false
  }

  function resolveActiveLinkedSessionId(owner: HostedTask): string | undefined {
    if (
      creatingDraftTitle !== undefined ||
      archiveActive ||
      selection?.id !== owner.id ||
      (selection?.host ?? '') !== (owner.host ?? '') ||
      !selection?.sessionId
    ) {
      return undefined
    }
    const linkedIds = new Set(taskSessionIds(owner))
    const seen = new Set<string>()
    let cur: string | undefined = selection.sessionId
    while (cur && !seen.has(cur)) {
      if (linkedIds.has(cur)) return cur
      seen.add(cur)
      cur = sessionsById.get(cur)?.parentSessionId
    }
    return undefined
  }

  function renderSessionLinks(owner: HostedTask, activeLinkedSessionId?: string) {
    if (owner.archived || owner.status === 'done' || owner.status === 'cancelled') {
      return { nodes: [] as ReactNode[], hasActiveSessionRow: false }
    }
    const resolved = resolveLinkedSessions(owner, { hosts, sessionsById, resolveMirror, botName, locale }).filter(
      (item) => {
        const isActive = activeLinkedSessionId === item.id
        if (isActive) return true
        return !item.isExited
      }
    )
    let hasActiveSessionRow = false
    const nodes = resolved.map((item) => {
      const isActive = activeLinkedSessionId === item.id
      if (isActive) hasActiveSessionRow = true

      const badge = hostBadge?.(item.hostId, owner.sessionRefs?.[item.id]?.hostName)
      const name = badge?.name
      const offline = !isConnected || item.isRemoteOffline
      const connection = offline ? l('离线', 'Offline') : l('在线', 'Online')
      const hostTitle = name && l(`${name}（${connection}）`, `${name} (${connection})`)
      const displayLabel = item.title || item.scopeName
      const fullTooltip = item.isClosed
        ? [
            item.scopeName,
            item.title,
            l('该会话已关闭，可在右侧任务详情解除关联', 'Session closed — unlink in task details')
          ]
            .filter(Boolean)
            .join(' · ')
        : [item.scopeName, item.title, item.stateText].filter(Boolean).join(' · ')

      const tooltip = hostTitle && hostTitle !== item.stateText ? `${fullTooltip} · ${hostTitle}` : fullTooltip
      return (
        <SessionTreeRow
          key={item.id}
          kind={item.kind} tone={item.tone} pulse={item.pulse} statusTitle={item.stateText}
          className="task-tree__session hb-tree-row"
          data-heat={item.heat}
          data-exited={item.isExited ? 'true' : undefined}
          data-closed={item.isClosed ? 'true' : undefined}
          disabled={item.isClosed || undefined}
          title={tooltip}
          aria-label={tooltip}
          leadingIcon={badge && name ? (
            <span className="task-tree__host" data-offline={offline || undefined} title={hostTitle} aria-hidden="true">
              <HostLabel name={Array.from(name.trim())[0] || '?'} title={hostTitle} tone={badge.tone} />
              {offline && <UnlinkIcon className="task-tree__disconnect" size={11} strokeWidth={3} />}
            </span>
          ) : undefined}
          aria-current={isActive ? 'page' : undefined}
          onClick={() => {
            if (!item.isClosed) onOpen(owner, item.id)
          }}
        >
          <span className="task-tree__session-title">{displayLabel}</span>
        </SessionTreeRow>
      )
    })
    return { nodes, hasActiveSessionRow }
  }

  function renderTaskNode(
    row: HostedTask,
    ancestors: Set<string>,
    options: { readonly includeArchivedChildren?: boolean; readonly inUpcoming?: boolean } = {}
  ): ReactNode {
    const key = taskKey(row)
    if (ancestors.has(key)) return null
    const nextAncestors = new Set(ancestors).add(key)
    const nested = (childrenByParent.get(key) ?? []).filter(
      (c) => options.includeArchivedChildren || !c.archived
    )
    const isClosed = row.status === 'done' || row.status === 'cancelled' || row.archived
    const openNested = isClosed
      ? nested
      : nested.filter((c) => c.status !== 'done' && c.status !== 'cancelled')
    const closedNested = isClosed
      ? []
      : nested.filter((c) => c.status === 'done' || c.status === 'cancelled')
    const activeLinkedSessionId = resolveActiveLinkedSessionId(row)
    const { nodes: sessionNodes, hasActiveSessionRow } = renderSessionLinks(row, activeLinkedSessionId)
    const hasBranch = sessionNodes.length > 0 || openNested.length > 0 || closedNested.length > 0

    const autoExpandClosed =
      closedNested.length > 0 &&
      Boolean(selectedTaskKey && closedNested.some((c) => subtreeIntersects(c, new Set([selectedTaskKey]))))
    const isClosedSubtasksOpen = closedSubtaskOverrides.get(key) ?? autoExpandClosed

    const summary = summarizeTaskSessions(
      row,
      { hosts, sessionsById, resolveMirror, botName, locale },
      attention.get(key)
    )
    const hasLiveSession = !isClosed && Boolean(summary && (summary.heat !== 'cool' || summary.pulse))

    const waiting = relations.waiting.get(key)
    const isBlocked = Boolean(waiting?.size)
    const isRecurring = isRecurringSchedule(row.schedule)
    const isActivePersonalCycle = isActivePersonalRecurringCycle(row)
    const isPaused = row.status === 'paused' || Boolean(row.schedule?.paused && !isClosed)
    const writable = canChange(row) && canEditTask(row)
    const isSelected =
      !archiveActive &&
      creatingDraftTitle === undefined &&
      selection?.id === row.id &&
      (selection?.host ?? '') === (row.host ?? '') &&
      (!selection?.sessionId || !hasActiveSessionRow)

    const count = row.host ? progressByHost?.get(row.host)?.get(row.id) : progress.get(row.id)
    const dueInfo = row.due != null ? formatShortDue(row.due, today, locale) : undefined
    const plannedLabel =
      !isClosed && !options.inUpcoming && row.status === 'todo' && row.planned
        ? formatShortDay(row.planned <= today ? today : row.planned, today, locale)
        : undefined
    const flagged = flaggedKeys.has(key)
    const promotedRoot = promoted.has(key)
    const reorderable = promotedRoot && rootKeys.length > 1
    const parent = promotedRoot && row.parent ? relations.byKey.get(taskKey(row, row.parent)) : undefined
    const flagLabel = flagged ? l('取消标记', 'Unflag') : l('标记', 'Flag')
    const isChecked = row.status === 'done' || row.status === 'cancelled'
    const scheduleBadge =
      !isClosed && row.schedule ? formatScheduleCompactBadge(row.schedule, today, locale) : undefined

    return (
      <div key={key} className="task-tree__node" data-status={row.status}>
        <div
          className="task-tree__item hb-tree-row"
          data-active={isSelected || undefined}
          data-status={row.status}
          data-paused={isPaused || undefined}
          data-drop={dropTarget === key || undefined}
          draggable={reorderable || undefined}
          onDragLeave={() => { if (dropTarget === key) setDropTarget(null) }}
          onDragStart={e => {
            if (!reorderable) return
            dragging.current = key
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('application/x-harbors-task-flag', key)
          }}
          onDragOver={e => {
            if (!reorderable || !dragging.current) return
            e.preventDefault()
            setDropTarget(key)
          }}
          onDragEnd={() => { dragging.current = null; setDropTarget(null) }}
          onDrop={e => {
            if (!reorderable || !dragging.current) return
            e.preventDefault()
            flags.move(dragging.current, key)
            dragging.current = null
            setDropTarget(null)
          }}
        >
          <TaskCompletionButton task={row} blocked={isBlocked} disabled={Boolean(busy) || !writable}
            onToggle={() => isChecked ? onReopen(row) : onComplete(row)} />

          <v-button
            type="button"
            className="task-tree__name"
            data-task-id={key}
            aria-current={isSelected ? 'page' : undefined}
            onClick={() => onOpen(row)}
          >
            <span className="task-tree__title" title={row.title}>
              {row.title}
              {parent && <small className="task-tree__parent" title={parent.title}> · {parent.title}</small>}
            </span>
            <span className="task-tree__badges">
              {!isClosed && row.priority <= 1 && (
                <small className="task-tree__p1" aria-label={l('重要', 'Important')}>!</small>
              )}
              {!isClosed && row.launchError && <StatusDot tone="error" />}
              {!isClosed && row.missedScheduleAtMs !== undefined && !row.launchError && (
                <StatusDot tone="warning" />
              )}
              {row.status === 'pending_review' ? (
                <small className="task-tree__sched">{l('待验收', 'Pending review')}</small>
              ) : isPaused ? (
                <small className="task-tree__sched" data-paused="true">
                  <PauseIcon size={10} aria-hidden />
                  <span>{l('已暂停', 'Paused')}</span>
                </small>
              ) : options.inUpcoming && scheduleBadge ? (
                <small
                  className="task-tree__sched"
                  data-recurring={isRecurring || undefined}
                  title={scheduleBadge}
                >
                  {isRecurring ? <RepeatIcon size={10} aria-hidden /> : <ClockIcon size={10} aria-hidden />}
                  <span>{scheduleBadge}</span>
                </small>
              ) : isActivePersonalCycle ? (
                <small
                  className="task-tree__sched"
                  data-recurring="true"
                  title={scheduleBadge ?? l('循环任务当期待办，打勾后进入下一期', 'Active recurring cycle')}
                >
                  <RepeatIcon size={10} aria-hidden />
                </small>
              ) : !isClosed && isRecurring && row.status === 'in_progress' ? (
                <small
                  className="task-tree__sched"
                  data-recurring="true"
                  title={scheduleBadge}
                >
                  <RepeatIcon size={10} aria-hidden />
                </small>
              ) : null}
              {!options.inUpcoming && dueInfo?.urgent && !isClosed ? (
                <CalendarIcon size={11} className="task-icon--urgent" aria-label={dueInfo.label} />
              ) : plannedLabel ? (
                <small
                  className="task-tree__date"
                  data-today={(row.planned != null && row.planned <= today) || undefined}
                >
                  {plannedLabel}
                </small>
              ) : null}
              {count && (
                <small className="task-tree__count">
                  {count.done}/{count.total}
                </small>
              )}
              {!hasBranch && hasLiveSession && summary && (
                <StatusDot tone={summary.tone} pulse={summary.pulse} />
              )}
            </span>
          </v-button>
          {!isClosed && (
            <v-button
              type="button"
              className="task-tree__flag"
              aria-label={flagLabel + ' ' + row.title}
              aria-pressed={flagged}
              title={reorderable ? flagLabel + l(' · 拖动或 Alt + ↑/↓ 排序', ' · Drag or Alt + ↑/↓ to reorder') : flagLabel}
              onClick={e => {
                if (e.detail === 0) keyboardTarget.current = key
                if (!flagged) setFlaggedOpen(true)
                flags.toggle(key)
              }}
              onKeyDown={e => {
                if (!reorderable || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return
                e.preventDefault()
                const target = rootKeys[rootKeys.indexOf(key) + (e.key === 'ArrowUp' ? -1 : 1)]
                if (target) flags.move(key, target)
              }}
            >
              <FlagIcon size={13} fill={flagged ? 'currentColor' : 'none'} aria-hidden />
            </v-button>
          )}
          {reorderable && ([-1, 1] as const).map(step => {
            const target = rootKeys[rootKeys.indexOf(key) + step]
            if (!target) return null
            return (
              <v-button key={step} className="task-tree__move"
                aria-label={(step < 0 ? l('上移', 'Move up') : l('下移', 'Move down')) + ' ' + row.title}
                onClick={() => flags.move(key, target)}>
                {step < 0 ? <ArrowUpIcon size={14} /> : <ArrowDownIcon size={14} />}
              </v-button>
            )
          })}
        </div>

        {hasBranch && (
          <div className="task-tree__children">
            {sessionNodes}
            {openNested.map((child) => renderTaskNode(child, nextAncestors, options))}
            {closedNested.length > 0 && (
              <div className="task-tree__closed-subtasks" data-parent-id={key}>
                <TreeDisclosure
                  open={isClosedSubtasksOpen}
                  triggerClassName="task-tree__closed-subtasks-toggle hb-tree-row"
                  bodyClassName="task-tree__closed-subtasks-list"
                  onOpenChange={open => setClosedSubtaskOverrides(prev => new Map(prev).set(key, open))}
                  summary={<span>
                    {closedNested.every((c) => c.status === 'done')
                      ? l(`已完成 ${closedNested.length} 项`, `${closedNested.length} completed`)
                      : l(`已结束 ${closedNested.length} 项`, `${closedNested.length} closed`)}
                  </span>}
                >
                  {() => closedNested.map((child) => renderTaskNode(child, nextAncestors, options))}
                </TreeDisclosure>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const hasOpenTasks = promoted.size > 0 || pausedRoots.length > 0 || reviewRoots.length > 0 || inProgressRoots.length > 0 || upcomingRoots.length > 0 || todoRoots.length > 0

  return (
    <>
      <nav ref={treeRef} className="task-tree hb-tree" aria-label={l('任务与会话清单', 'Tasks and sessions')}>
        {error && <p role="alert">{error}</p>}

        {creatingDraftTitle !== undefined && (
          <v-button type="button" className="task-tree__draft hb-tree-row" aria-current="true" onClick={onFocusDraft}>
            <span className="task-checkbox task-checkbox--draft" aria-hidden />
            <span className="task-tree__draft-title">
              {creatingDraftTitle?.trim() || l('新建待办…', 'New To-Do…')}
            </span>
            <small className="task-tree__draft-badge">{l('编辑中', 'Draft')}</small>
          </v-button>
        )}

        {!hasOpenTasks && creatingDraftTitle === undefined ? (
          emptyText && <p className="task-tree__empty">{emptyText}</p>
        ) : (
          <>
            {[
              { id: 'flagged', title: l('已标记', 'Flagged'), roots: [...promoted.values()],
                open: flaggedOpen, change: setFlaggedOpen },
              { id: 'in_progress', title: l('进行中', 'In progress'), roots: inProgressRoots,
                open: inProgressOpen, change: setInProgressOpen },
              { id: 'pending_review', title: l('待验收', 'Pending review'), roots: reviewRoots,
                open: reviewOpen, change: setReviewOpen },
              { id: 'paused', title: l('已暂停', 'Paused'), roots: pausedRoots,
                open: pausedOpen, change: setPausedOpen },
              { id: 'upcoming', title: l('即将执行', 'Scheduled'), roots: upcomingRoots,
                open: upcomingOpen, change: setUpcomingOpen },
              { id: 'todo', title: l('待办', 'To do'), roots: todoRoots,
                open: todoOpen, change: setTodoOpen }
            ].map(({ id, title, roots, open, change }) => roots.length > 0 && (
              <div key={id} className="task-tree__group" data-group={id}>
                <TreeDisclosure open={open} onOpenChange={change}
                  triggerClassName="task-tree__group-title task-tree__group-toggle hb-tree-row"
                  bodyClassName="task-tree__roots"
                  summary={<><span>{title}</span><small>{roots.length}</small></>}
                >
                  {() => roots.map(row => renderTaskNode(row, new Set(), { inUpcoming: id === 'upcoming' || (id === 'flagged' && isUpcomingScheduledTask(row)) }))}
                </TreeDisclosure>
              </div>
            ))}
          </>
        )}
      </nav>
      {onOpenArchiveView && <SidebarFooterItem
        label={l('全部任务', 'All tasks')} icon={<BoardIcon size={16} aria-hidden />}
        buttonData={{ 'data-archive-entry': 'true' }}
        active={archiveActive} onSelect={onOpenArchiveView} />}
    </>
  )
}
