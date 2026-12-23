import { useLayoutEffect, useState, type ReactNode } from 'react'
import { isRecurringSchedule, resourceHost, type TaskSessionMirror } from '@harbor/contracts'
import {
  BotIcon,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FlagIcon,
  PlusIcon,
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
  formatRecurrenceSummary,
  formatShortDay,
  formatShortDue,
  newestTaskFirst,
  resolveLinkedSessions,
  sessionTargets,
  summarizeTaskSessions,
  taskNeedsReauthorization,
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
): { readonly inProgress: HostedTask[]; readonly todo: HostedTask[] } {
  const mode = options.sortMode ?? 'smart'
  const rawInProgress = roots.filter((t) => t.status === 'in_progress')
  const rawTodo = roots.filter((t) => t.status === 'todo')

  if (mode === 'created') {
    return {
      inProgress: [...rawInProgress].sort(newestTaskFirst),
      todo: [...rawTodo].sort(newestTaskFirst)
    }
  }

  if (mode === 'priority') {
    const byPriority = (a: HostedTask, b: HostedTask) =>
      a.priority - b.priority || compareDeadlineMs(a, b) || newestTaskFirst(a, b)
    return {
      inProgress: [...rawInProgress].sort(byPriority),
      todo: [...rawTodo].sort(byPriority)
    }
  }

  if (mode === 'due') {
    const byDue = (a: HostedTask, b: HostedTask) =>
      compareDeadlineMs(a, b) || a.priority - b.priority || newestTaskFirst(a, b)
    return {
      inProgress: [...rawInProgress].sort(byDue),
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
    if (t.missedScheduleAtMs !== undefined) return 0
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

  return { inProgress, todo }
}

export interface TaskTreeProps {
  readonly allRows: readonly HostedTask[]
  readonly inProgressRoots: readonly HostedTask[]
  readonly todoRoots: readonly HostedTask[]
  readonly closedRoots: readonly HostedTask[]
  readonly archivedRoots: readonly HostedTask[]
  readonly rules: readonly HostedTask[]
  readonly today: string
  readonly searching: boolean
  readonly showRecurring: boolean
  readonly showArchived?: boolean
  readonly activeRuleId?: string
  readonly creatingDraftTitle?: string
  readonly creatingRule?: boolean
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
  readonly onSelectRule?: (rule: HostedTask) => void
  readonly onOpenRecurring?: () => void
  readonly onCreateRule?: () => void
}

export function TaskTree({
  allRows,
  inProgressRoots,
  todoRoots,
  closedRoots,
  archivedRoots,
  rules,
  today,
  searching,
  showRecurring,
  showArchived = false,
  activeRuleId,
  creatingDraftTitle,
  creatingRule,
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
  onReopen,
  onSelectRule,
  onOpenRecurring,
  onCreateRule
}: TaskTreeProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const [recurringOpen, setRecurringOpen] = useState(false)
  const [completedOpen, setCompletedOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [completedLimit, setCompletedLimit] = useState(FOLDED_PAGE_STEP)
  const [archivedLimit, setArchivedLimit] = useState(FOLDED_PAGE_STEP)

  const selectedTask =
    selection && creatingDraftTitle === undefined && !creatingRule
      ? allRows.find((r) => r.id === selection.id && (r.host ?? '') === selection.host)
      : undefined
  const selectedPath = selectedTask ? taskPath(allRows, selectedTask) : []
  const selectedRoot = selectedPath[0]

  // Auto-open bottom collapsible section if user navigated to an item inside it (e.g. via search, request, or Back).
  useLayoutEffect(() => {
    if (showRecurring || creatingRule) setRecurringOpen(true)
  }, [showRecurring, creatingRule])

  useLayoutEffect(() => {
    if (showArchived) setArchivedOpen(true)
  }, [showArchived])

  useLayoutEffect(() => {
    if (!selectedRoot) return
    if (selectedRoot.archived) setArchivedOpen(true)
    else if (selectedRoot.status === 'done' || selectedRoot.status === 'cancelled') setCompletedOpen(true)
  }, [selectedRoot?.id, selectedRoot?.archived, selectedRoot?.status])

  const childrenByParent = new Map<string, HostedTask[]>()
  for (const row of allRows) {
    if (!row.parent || isRecurringSchedule(row.schedule)) continue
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
        !creatingRule &&
        !showRecurring &&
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

  function renderTaskNode(row: HostedTask, ancestors: Set<string>, includeArchivedChildren = false): ReactNode {
    const key = taskKey(row)
    if (ancestors.has(key)) return null
    const nextAncestors = new Set(ancestors).add(key)
    const nested = (childrenByParent.get(key) ?? []).filter((c) => includeArchivedChildren || !c.archived)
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
    const writable = canChange(row) && canEditTask(row) && !isRecurringSchedule(row.schedule)
    const canToggleCheck = (row.status === 'done' || row.status === 'cancelled') ? writable : writable && !isBlocked
    const isSelected =
      creatingDraftTitle === undefined &&
      !creatingRule &&
      !showRecurring &&
      selection?.id === row.id &&
      (selection?.host ?? '') === (row.host ?? '') &&
      !selection?.sessionId

    const count = row.host ? progressByHost?.get(row.host)?.get(row.id) : progress.get(row.id)
    const dueInfo = row.due != null ? formatShortDue(row.due, today, locale) : undefined
    const plannedLabel =
      !isClosed && row.status === 'todo' && row.planned
        ? formatShortDay(row.planned <= today ? today : row.planned, today, locale)
        : undefined
    const isChecked = row.status === 'done' || row.status === 'cancelled'

    return (
      <div key={key} className="task-tree__node" data-status={row.status}>
        <div
          className="task-tree__item"
          data-active={isSelected || undefined}
          data-status={row.status}
        >
          <Tooltip
            content={
              !isChecked && isBlocked
                ? l('等待前置任务完成', 'Waiting on prerequisites')
                : isChecked
                  ? l('重新打开', 'Reopen')
                  : l('标记完成', 'Mark done')
            }
          >
            <button
              type="button"
              className="task-checkbox"
              data-checked={isChecked || undefined}
              data-blocked={(!isChecked && isBlocked) || undefined}
              disabled={Boolean(busy) || !canToggleCheck}
              aria-label={(isChecked ? l('重新打开', 'Reopen') : l('标记完成', 'Mark done')) + ' ' + row.title}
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
              {!isClosed && row.missedScheduleAtMs !== undefined && <StatusDot tone="warning" />}
              {dueInfo?.urgent && !isClosed ? (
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
            {nested.map((child) => renderTaskNode(child, nextAncestors, includeArchivedChildren))}
          </div>
        )}
      </div>
    )
  }

  const hasOpenTasks = inProgressRoots.length > 0 || todoRoots.length > 0
  const hasAnyContent =
    hasOpenTasks ||
    rules.length > 0 ||
    closedRoots.length > 0 ||
    archivedRoots.length > 0 ||
    creatingDraftTitle !== undefined ||
    Boolean(creatingRule)

  const showRecurringGroup = rules.length > 0 || showRecurring || Boolean(creatingRule)
  const showArchivedGroup = archivedRoots.length > 0 && (showArchived || Boolean(selectedRoot?.archived))
  const isRecurringExpanded = searching || recurringOpen
  const isCompletedExpanded = searching || completedOpen
  const isArchivedExpanded = searching || archivedOpen

  return (
    <nav className="task-tree" aria-label={l('任务与会话清单', 'Tasks and sessions')}>
      {error && <p role="alert">{error}</p>}

      {(creatingDraftTitle !== undefined || creatingRule) && (
        <button type="button" className="task-tree__draft" aria-current="true" onClick={onFocusDraft}>
          <span className="task-checkbox task-checkbox--draft" aria-hidden />
          <span className="task-tree__draft-title">
            {creatingRule
              ? l('新建循环规则…', 'New recurring rule…')
              : creatingDraftTitle?.trim() || l('新建待办…', 'New To-Do…')}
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
              <div className="task-tree__group-title">
                <span>{l('进行中', 'In progress')}</span>
                <small>{inProgressRoots.length}</small>
              </div>
              {inProgressRoots.map((row) => renderTaskNode(row, new Set()))}
            </div>
          )}

          {todoRoots.length > 0 && (
            <div className="task-tree__group" data-group="todo">
              <div className="task-tree__group-title">
                <span>{l('待办', 'To do')}</span>
                <small>{todoRoots.length}</small>
              </div>
              {todoRoots.map((row) => renderTaskNode(row, new Set()))}
            </div>
          )}

          {(showRecurringGroup || closedRoots.length > 0 || showArchivedGroup) && (
            <div className="task-tree__folds">
              {showRecurringGroup && (
                <div className="task-tree__fold-section" data-fold="recurring">
                  <div className="task-tree__fold-head">
                    <button
                      type="button"
                      className="task-tree__fold-toggle"
                      aria-expanded={isRecurringExpanded}
                      onClick={() => {
                        const next = !isRecurringExpanded
                        setRecurringOpen(next)
                        if (next) onOpenRecurring?.()
                      }}
                    >
                      {isRecurringExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                      <span>{l('循环任务', 'Recurring')}</span>
                      {rules.length > 0 && <small>{rules.length}</small>}
                    </button>
                    {onCreateRule && (
                      <Tooltip content={l('新建循环规则', 'New recurring rule')}>
                        <button
                          type="button"
                          className="task-tree__fold-action"
                          aria-label={l('新建循环规则', 'New recurring rule')}
                          onClick={() => {
                            setRecurringOpen(true)
                            onCreateRule()
                          }}
                        >
                          <PlusIcon size={13} aria-hidden />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  {isRecurringExpanded && (
                    <div className="task-tree__fold-body">
                      {rules.length === 0 ? (
                        <small className="task-tree__fold-empty">{l('暂无循环规则', 'No recurring rules')}</small>
                      ) : (
                        rules.map((rule) => {
                          const needsReauth = taskNeedsReauthorization(rule)
                          const isRuleActive = showRecurring && !creatingRule && (activeRuleId ? activeRuleId === rule.id : true)
                          return (
                            <button
                              type="button"
                              key={taskKey(rule)}
                              className="task-tree__rule"
                              aria-current={isRuleActive && activeRuleId === rule.id ? 'page' : undefined}
                              onClick={() => onSelectRule?.(rule)}
                            >
                              <RepeatIcon size={13} className="recurring-inline-card__icon" aria-hidden />
                              <span className="task-tree__rule-copy">
                                <span className="task-tree__title">{rule.title}</span>
                                <small className="task-tree__rule-sub">
                                  {formatRecurrenceSummary(rule.schedule, locale)}
                                  {rule.schedule?.paused ? ` · ${l('已暂停', 'Paused')}` : ''}
                                </small>
                              </span>
                              {needsReauth && <StatusDot tone="warning" pulse />}
                            </button>
                          )
                        })
                      )}
                    </div>
                  )}
                </div>
              )}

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
                        renderTaskNode(row, new Set(), true)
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
