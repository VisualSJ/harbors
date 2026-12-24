import { useLayoutEffect, useState, type ReactNode } from 'react'
import { isRecurringSchedule, resourceHost, type TaskSessionMirror } from '@harbor/contracts'
import {
  BotIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  FlagIcon,
  PauseIcon,
  RepeatIcon,
  StatusDot,
  StatusIcon,
  TerminalIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import type { PageSelection } from '../../plugin-api/index.js'
import type { HostedTask } from '../../state-tasks/index.js'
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
  resolveLinkedSessions,
  sessionTargets,
  summarizeTaskSessions,
  type TaskLinkedSessionOption
} from './task-view.js'

const FOLDED_PAGE_STEP = 10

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

function sessionKindIcon(kind: TaskLinkedSessionOption['kind']) {
  if (kind === 'bot') return <BotIcon size={13} aria-hidden />
  if (kind === 'terminal') return <TerminalIcon size={13} aria-hidden />
  return <ChatIcon size={13} aria-hidden />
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
    readonly sessionsById: ReadonlyMap<string, TaskLinkedSessionOption>
    readonly resolveMirror?: (id: string) => TaskSessionMirror | undefined
    readonly botName?: (botId: string) => string | undefined
    readonly locale: 'zh' | 'en'
    readonly attention: ReturnType<typeof descendantAttention>
    readonly sortMode?: TaskSortMode
  }
): {
  readonly inProgress: HostedTask[]
  readonly upcoming: HostedTask[]
  readonly todo: HostedTask[]
} {
  const mode = options.sortMode ?? 'smart'
  const rawInProgress = roots.filter((t) => t.status === 'in_progress')
  const rawUpcoming = roots.filter((t) => isUpcomingScheduledTask(t))
  const rawTodo = roots.filter((t) => t.status === 'todo' && !isUpcomingScheduledTask(t))
  const upcoming = sortUpcomingScheduled(rawUpcoming)

  if (mode === 'created') {
    return {
      inProgress: [...rawInProgress].sort(newestTaskFirst),
      upcoming,
      todo: [...rawTodo].sort(newestTaskFirst)
    }
  }

  if (mode === 'priority') {
    const byPriority = (a: HostedTask, b: HostedTask) =>
      a.priority - b.priority || compareDeadlineMs(a, b) || newestTaskFirst(a, b)
    return {
      inProgress: [...rawInProgress].sort(byPriority),
      upcoming,
      todo: [...rawTodo].sort(byPriority)
    }
  }

  if (mode === 'due') {
    const byDue = (a: HostedTask, b: HostedTask) =>
      compareDeadlineMs(a, b) || a.priority - b.priority || newestTaskFirst(a, b)
    return {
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

  return { inProgress, upcoming, todo }
}

export interface TaskTreeProps {
  readonly allRows: readonly HostedTask[]
  readonly inProgressRoots: readonly HostedTask[]
  readonly upcomingRoots: readonly HostedTask[]
  readonly todoRoots: readonly HostedTask[]
  readonly closedRoots: readonly HostedTask[]
  readonly archivedRoots: readonly HostedTask[]
  readonly today: string
  readonly searching: boolean
  readonly showArchived?: boolean
  readonly creatingDraftTitle?: string
  readonly busy?: boolean
  readonly relations: ReturnType<typeof taskRelations>
  readonly progress: ReadonlyMap<string, { done: number; total: number }>
  readonly progressByHost?: ReadonlyMap<string, ReadonlyMap<string, { done: number; total: number }>>
  readonly attention: ReturnType<typeof descendantAttention>
  readonly error?: string
  readonly emptyText: string
  readonly selection?: PageSelection
  readonly sessionsById: ReadonlyMap<string, TaskLinkedSessionOption>
  readonly botName?: (botId: string) => string | undefined
  readonly resolveMirror?: (id: string) => TaskSessionMirror | undefined
  readonly canChange: (task: HostedTask) => boolean
  readonly onFocusDraft?: () => void
  readonly onOpen: (task: HostedTask, sessionId?: string) => void
  readonly onComplete: (task: HostedTask) => void
  readonly onReopen: (task: HostedTask) => void
}

export function TaskTree({
  allRows,
  inProgressRoots,
  upcomingRoots,
  todoRoots,
  closedRoots,
  archivedRoots,
  today,
  searching,
  showArchived = false,
  creatingDraftTitle,
  busy,
  relations,
  progress,
  progressByHost,
  attention,
  error,
  emptyText,
  selection,
  sessionsById,
  botName,
  resolveMirror,
  canChange,
  onFocusDraft,
  onOpen,
  onComplete,
  onReopen
}: TaskTreeProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const [inProgressOpen, setInProgressOpen] = useState(true)
  const [upcomingOpen, setUpcomingOpen] = useState(true)
  const [todoOpen, setTodoOpen] = useState(true)
  const [completedOpen, setCompletedOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [completedLimit, setCompletedLimit] = useState(FOLDED_PAGE_STEP)
  const [archivedLimit, setArchivedLimit] = useState(FOLDED_PAGE_STEP)

  const selectedTask =
    selection && creatingDraftTitle === undefined
      ? allRows.find((r) => r.id === selection.id && (r.host ?? '') === selection.host)
      : undefined
  const selectedPath = selectedTask ? taskPath(allRows, selectedTask) : []
  const selectedRoot = selectedPath[0]

  useLayoutEffect(() => {
    if (showArchived) setArchivedOpen(true)
  }, [showArchived])

  // Auto-open any collapsed section when selection navigates to a task inside it
  useLayoutEffect(() => {
    if (!selectedRoot) return
    if (selectedRoot.archived) {
      setArchivedOpen(true)
    } else if (selectedRoot.status === 'done' || selectedRoot.status === 'cancelled') {
      setCompletedOpen(true)
    } else if (selectedRoot.status === 'in_progress') {
      setInProgressOpen(true)
    } else if (isUpcomingScheduledTask(selectedRoot)) {
      setUpcomingOpen(true)
    } else {
      setTodoOpen(true)
    }
  }, [
    selectedRoot?.id,
    selectedRoot?.archived,
    selectedRoot?.status,
    selectedRoot?.schedule,
    selectedRoot?.activeCycleRunId
  ])

  const childrenByParent = new Map<string, HostedTask[]>()
  for (const row of allRows) {
    if (!row.parent) continue
    const parentKey = taskKey(row, row.parent)
    const group = childrenByParent.get(parentKey) ?? []
    group.push(row)
    childrenByParent.set(parentKey, group)
  }

  function renderSessionLinks(owner: HostedTask) {
    const resolved = resolveLinkedSessions(owner, { sessionsById, resolveMirror, botName, locale })
    const titleCounts = new Map<string, number>()
    for (const item of resolved) {
      const key = item.title.trim().toLowerCase()
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1)
    }

    return resolved.map((item) => {
      const isActive =
        creatingDraftTitle === undefined &&
        selection?.id === owner.id &&
        (selection?.host ?? '') === (owner.host ?? '') &&
        selection?.sessionId === item.id

      const hasDuplicateTitle = (titleCounts.get(item.title.trim().toLowerCase()) ?? 0) > 1
      const isRemote = Boolean(resourceHost(item.id) || item.isRemoteOffline)
      const displayLabel =
        (hasDuplicateTitle || isRemote) && item.scopeName && item.scopeName !== item.title
          ? `${item.title} · ${item.scopeName}`
          : item.title || item.scopeName

      const fullTooltip = item.isClosed
        ? [
            item.scopeName,
            item.title,
            l('该会话已关闭，可在右侧任务详情解除关联', 'Session closed — unlink in task details')
          ]
            .filter(Boolean)
            .join(' · ')
        : [item.scopeName, item.title, item.stateText].filter(Boolean).join(' · ')
      const isExited = (item.isClosed || item.mirror.state === 'exited') && !item.isLaunchFailed

      return (
        <button
          type="button"
          key={item.id}
          className="task-tree__session"
          data-heat={item.heat}
          data-exited={isExited || undefined}
          data-closed={item.isClosed || undefined}
          disabled={item.isClosed || undefined}
          title={fullTooltip}
          aria-current={isActive ? 'page' : undefined}
          onClick={() => {
            if (!item.isClosed) onOpen(owner, item.id)
          }}
        >
          <StatusIcon tone={item.tone} pulse={item.pulse} title={item.stateText}>
            {sessionKindIcon(item.kind)}
          </StatusIcon>
          <span className="task-tree__session-title">{displayLabel}</span>
          <small className="task-tree__session-state" data-heat={item.heat}>
            {item.stateText}
          </small>
        </button>
      )
    })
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
    const sessionNodes = renderSessionLinks(row)
    const hasBranch = sessionNodes.length > 0 || nested.length > 0

    const summary = summarizeTaskSessions(
      row,
      { sessionsById, resolveMirror, botName, locale },
      attention.get(key)
    )
    const isClosed = row.status === 'done' || row.status === 'cancelled' || row.archived
    const hasLiveSession = !isClosed && Boolean(summary && (summary.heat !== 'cool' || summary.pulse))

    const waiting = relations.waiting.get(key)
    const isBlocked = Boolean(waiting?.size)
    const isRecurring = isRecurringSchedule(row.schedule)
    const isActivePersonalCycle = isActivePersonalRecurringCycle(row)
    const isPaused = Boolean(row.schedule?.paused && !isClosed)
    const writable = canChange(row) && canEditTask(row)
    const canToggleCheck = row.status === 'done' || row.status === 'cancelled' ? writable : writable && !isBlocked
    const isSelected =
      creatingDraftTitle === undefined &&
      selection?.id === row.id &&
      (selection?.host ?? '') === (row.host ?? '') &&
      !selection?.sessionId

    const count = row.host ? progressByHost?.get(row.host)?.get(row.id) : progress.get(row.id)
    const dueInfo = row.due != null ? formatShortDue(row.due, today, locale) : undefined
    const plannedLabel =
      !isClosed && !options.inUpcoming && row.status === 'todo' && row.planned
        ? formatShortDay(row.planned <= today ? today : row.planned, today, locale)
        : undefined
    const isChecked = row.status === 'done' || row.status === 'cancelled'
    const scheduleBadge =
      !isClosed && row.schedule ? formatScheduleCompactBadge(row.schedule, today, locale) : undefined

    const checkTooltip = !isChecked && isBlocked
      ? l('等待前置任务完成', 'Waiting on prerequisites')
      : isChecked
        ? l('重新打开', 'Reopen')
        : isRecurring
          ? l('完成本期', 'Complete this cycle')
          : l('标记完成', 'Mark done')

    return (
      <div key={key} className="task-tree__node" data-status={row.status}>
        <div
          className="task-tree__item"
          data-active={isSelected || undefined}
          data-status={row.status}
          data-paused={isPaused || undefined}
        >
          <Tooltip content={checkTooltip}>
            <button
              type="button"
              className="task-checkbox"
              data-checked={isChecked || undefined}
              data-blocked={(!isChecked && isBlocked) || undefined}
              disabled={Boolean(busy) || !canToggleCheck}
              aria-label={checkTooltip + ' ' + row.title}
              onClick={(e) => {
                e.stopPropagation()
                if (isChecked) onReopen(row)
                else onComplete(row)
              }}
            >
              {isChecked && <CheckIcon size={11} strokeWidth={3} />}
            </button>
          </Tooltip>

          <button
            type="button"
            className="task-tree__name"
            data-task-id={key}
            aria-current={isSelected ? 'page' : undefined}
            onClick={() => onOpen(row)}
          >
            <span className="task-tree__title" title={row.title}>
              {row.title}
            </span>
            <span className="task-tree__badges">
              {!isClosed && row.priority <= 1 && (
                <small className="task-tree__p1" aria-label={l('重要', 'Important')}>!</small>
              )}
              {!isClosed && row.launchError && <StatusDot tone="error" />}
              {!isClosed && row.missedScheduleAtMs !== undefined && !row.launchError && (
                <StatusDot tone="warning" />
              )}
              {isPaused ? (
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
                <FlagIcon size={11} fill="currentColor" className="task-icon--urgent" aria-hidden />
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
          </button>
        </div>

        {hasBranch && (
          <div className="task-tree__children">
            {sessionNodes}
            {nested.map((child) => renderTaskNode(child, nextAncestors, options))}
          </div>
        )}
      </div>
    )
  }

  const hasOpenTasks = inProgressRoots.length > 0 || upcomingRoots.length > 0 || todoRoots.length > 0
  const hasAnyContent =
    hasOpenTasks ||
    closedRoots.length > 0 ||
    archivedRoots.length > 0 ||
    creatingDraftTitle !== undefined

  const showArchivedGroup = archivedRoots.length > 0 && (showArchived || Boolean(selectedRoot?.archived))
  const isInProgressExpanded = searching || inProgressOpen
  const isUpcomingExpanded = searching || upcomingOpen
  const isTodoExpanded = searching || todoOpen
  const isCompletedExpanded = searching || completedOpen
  const isArchivedExpanded = searching || archivedOpen

  return (
    <nav className="task-tree" aria-label={l('任务与会话清单', 'Tasks and sessions')}>
      {error && <p role="alert">{error}</p>}

      {creatingDraftTitle !== undefined && (
        <button type="button" className="task-tree__draft" aria-current="true" onClick={onFocusDraft}>
          <span className="task-checkbox task-checkbox--draft" aria-hidden />
          <span className="task-tree__draft-title">
            {creatingDraftTitle?.trim() || l('新建待办…', 'New To-Do…')}
          </span>
          <small className="task-tree__draft-badge">{l('编辑中', 'Draft')}</small>
        </button>
      )}

      {!hasAnyContent ? (
        <p className="task-tree__empty">{emptyText}</p>
      ) : (
        <>
          {inProgressRoots.length > 0 && (
            <div className="task-tree__group" data-group="in_progress">
              <button
                type="button"
                className="task-tree__group-title task-tree__group-toggle"
                aria-expanded={isInProgressExpanded}
                onClick={() => setInProgressOpen((v) => !v)}
              >
                {isInProgressExpanded ? <ChevronDownIcon size={12} aria-hidden /> : <ChevronRightIcon size={12} aria-hidden />}
                <span>{l('进行中', 'In progress')}</span>
                <small>{inProgressRoots.length}</small>
              </button>
              {isInProgressExpanded && inProgressRoots.map((row) => renderTaskNode(row, new Set()))}
            </div>
          )}

          {upcomingRoots.length > 0 && (
            <div className="task-tree__group" data-group="upcoming">
              <button
                type="button"
                className="task-tree__group-title task-tree__group-toggle"
                aria-expanded={isUpcomingExpanded}
                onClick={() => setUpcomingOpen((v) => !v)}
              >
                {isUpcomingExpanded ? <ChevronDownIcon size={12} aria-hidden /> : <ChevronRightIcon size={12} aria-hidden />}
                <span>{l('即将执行', 'Scheduled')}</span>
                <small>{upcomingRoots.length}</small>
              </button>
              {isUpcomingExpanded &&
                upcomingRoots.map((row) => renderTaskNode(row, new Set(), { inUpcoming: true }))}
            </div>
          )}

          {todoRoots.length > 0 && (
            <div className="task-tree__group" data-group="todo">
              <button
                type="button"
                className="task-tree__group-title task-tree__group-toggle"
                aria-expanded={isTodoExpanded}
                onClick={() => setTodoOpen((v) => !v)}
              >
                {isTodoExpanded ? <ChevronDownIcon size={12} aria-hidden /> : <ChevronRightIcon size={12} aria-hidden />}
                <span>{l('待办', 'To do')}</span>
                <small>{todoRoots.length}</small>
              </button>
              {isTodoExpanded && todoRoots.map((row) => renderTaskNode(row, new Set()))}
            </div>
          )}

          {(closedRoots.length > 0 || showArchivedGroup) && (
            <div className="task-tree__folds">
              {closedRoots.length > 0 && (
                <div className="task-tree__fold-section" data-fold="completed">
                  <div className="task-tree__fold-head">
                    <button
                      type="button"
                      className="task-tree__fold-toggle task-tree__fold-toggle--quiet"
                      aria-expanded={isCompletedExpanded}
                      onClick={() => setCompletedOpen(!isCompletedExpanded)}
                    >
                      {isCompletedExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                      <span>{l('已完成', 'Completed')}</span>
                    </button>
                  </div>
                  {isCompletedExpanded && (
                    <div className="task-tree__fold-body">
                      {closedRoots.slice(0, searching ? closedRoots.length : completedLimit).map((row) =>
                        renderTaskNode(row, new Set())
                      )}
                      {!searching && closedRoots.length > completedLimit && (
                        <button
                          type="button"
                          className="task-tree__more-btn"
                          onClick={() => setCompletedLimit((n) => n + FOLDED_PAGE_STEP)}
                        >
                          {l('展开更多', 'Show more')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {showArchivedGroup && (
                <div className="task-tree__fold-section" data-fold="archived">
                  <div className="task-tree__fold-head">
                    <button
                      type="button"
                      className="task-tree__fold-toggle task-tree__fold-toggle--quiet"
                      aria-expanded={isArchivedExpanded}
                      onClick={() => setArchivedOpen(!isArchivedExpanded)}
                    >
                      {isArchivedExpanded ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                      <span>{l('已归档', 'Archived')}</span>
                    </button>
                  </div>
                  {isArchivedExpanded && (
                    <div className="task-tree__fold-body">
                      {archivedRoots.slice(0, searching ? archivedRoots.length : archivedLimit).map((row) =>
                        renderTaskNode(row, new Set(), { includeArchivedChildren: true })
                      )}
                      {!searching && archivedRoots.length > archivedLimit && (
                        <button
                          type="button"
                          className="task-tree__more-btn"
                          onClick={() => setArchivedLimit((n) => n + FOLDED_PAGE_STEP)}
                        >
                          {l('展开更多', 'Show more')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </nav>
  )
}
