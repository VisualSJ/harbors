import { useState, type ReactNode } from 'react'
import { isRecurringSchedule, type TaskRecord, type TaskSessionMirror, type TaskStatus } from '@harbor/contracts'
import {
  Button,
  CalendarIcon,
  ClockIcon,
  DropdownMenu,
  MoreIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  FlagIcon,
  HostLabel,
  PauseIcon,
  PlayIcon,
  RepeatIcon,
  StarIcon,
  StatusDot,
  TaskIcon,
  Tooltip,
  useI18n,
  type HostBadgeMeta
} from '../../design-system/index.js'
import { PlannedDatePopover } from './TaskDatePopover.js'
import { localDay, taskKey, taskTree, type taskRelations } from './task-planning.js'
import {
  canEditTask,
  checklistCounts,
  descendantAttention,
  targetLabel,
  formatMissedTime,
  formatScheduleCompactBadge,
  formatShortDay,
  formatShortDue,
  lanes,
  statusLabel,
  summarizeTaskSessions,
  taskSessionIds,
  upcomingDayOf,
  type TaskLinkedSessionOption
} from './task-view.js'

export function TaskStatusBadge({ task }: { task: Pick<TaskRecord, 'status'> }) {
  const { locale } = useI18n()
  return (
    <span className="task-status" data-status={task.status}>
      {statusLabel(task, locale)}
    </span>
  )
}

function SubtaskPieRing({ done, total, label }: { done: number; total: number; label: string }) {
  const r = 5.2
  const c = 2 * Math.PI * r
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0
  return (
    <Tooltip content={label}>
      <span className="task-pie" aria-label={label}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <circle cx="7" cy="7" r={r} fill="none" stroke="currentColor" strokeOpacity="0.26" strokeWidth="1.7" />
          {ratio > 0 && (
            <circle
              cx="7"
              cy="7"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeDasharray={`${ratio * c} ${c}`}
              transform="rotate(-90 7 7)"
              strokeLinecap="round"
            />
          )}
        </svg>
        <span>
          {done}/{total}
        </span>
      </span>
    </Tooltip>
  )
}

type BoardTask = import('../../state-tasks/index.js').HostedTask

export interface TaskBoardProps {
  busy?: boolean
  today?: string
  onPlan?: (row: BoardTask, planned: string | null) => void
  onPriority?: (row: BoardTask, priority: number) => void
  onBacklog?: (row: BoardTask) => void
  onArchive?: (row: BoardTask) => void
  onCancelTask?: (row: BoardTask) => void
  onDuplicate?: (row: BoardTask) => void
  onAddSubtask?: (row: BoardTask) => void
  canPlan?: (row: BoardTask) => boolean
  visible: BoardTask[]
  tree?: boolean
  relations?: ReturnType<typeof taskRelations>
  attention?: ReturnType<typeof descendantAttention>
  board: boolean
  filter: string
  progress: Map<string, { done: number; total: number }>
  progressByHost?: Map<string, TaskBoardProps['progress']>
  hostName?: (id: string) => string
  hostBadge?: (id: string) => HostBadgeMeta
  botName?: (botId: string) => string | undefined
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  resolveMirror?: (row: BoardTask) => TaskSessionMirror | undefined
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
  onOpenSession?: (sessionId: string, owner: BoardTask, source: BoardTask) => void
  onStart?: (row: BoardTask) => void
  onComplete?: (row: BoardTask) => void
  onReopen?: (row: BoardTask) => void
  onConfirmMissedRun?: (row: BoardTask) => void
  onSelect: (id: string, host: string) => void
}

export function TaskBoard({
  visible,
  busy,
  today = localDay(),
  onPlan,
  onPriority,
  onBacklog,
  onArchive,
  onCancelTask,
  onDuplicate,
  onAddSubtask,
  canPlan,
  tree,
  relations,
  attention: inherited,
  board,
  filter,
  progress,
  progressByHost,
  hostName,
  hostBadge,
  botName,
  sessionsById,
  resolveMirror,
  resolveSessionMirror,
  onOpenSession,
  onStart,
  onComplete,
  onReopen,
  onConfirmMissedRun,
  onSelect
}: TaskBoardProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  function toggle(key: string) {
    const next = new Set(collapsed)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setCollapsed(next)
  }

  const attention = inherited ?? descendantAttention(relations?.byKey ?? new Map(visible.map(row => [taskKey(row), row])), {
    sessionsById, resolveMirror: resolveSessionMirror, botName, locale
  })
  const lane = (states: TaskStatus[]) => visible.filter((t) => states.includes(t.status))
  type Group = [string, string, BoardTask[]]

  function groups(): Group[] {
    if (board) {
      return [
        ['todo', l('待开始', 'To do'), lane(lanes.todo)],
        ['in_progress', l('进行中', 'In progress'), lane(lanes.in_progress)],
        ['closed', l('已结束', 'Closed'), lane(lanes.closed)]
      ]
    }
    if (tree) {
      return [['list', '', [...visible]]]
    }
    if (filter === 'today') {
      const inProg = lane(lanes.in_progress)
      const todos = lane(lanes.todo)
      const out: Group[] = []
      if (inProg.length) out.push(['in_progress', l('进行中', 'In progress'), inProg])
      if (todos.length) out.push(['todo', l('今日待办', 'Today'), todos])
      return out.length ? out : [['list', '', [...visible]]]
    }
    if (filter === 'upcoming') {
      const byDay = new Map<string, BoardTask[]>()
      for (const item of visible) {
        const day = upcomingDayOf(item, today) ?? l('稍后', 'Later')
        const bucket = byDay.get(day) ?? []
        bucket.push(item)
        byDay.set(day, bucket)
      }
      return Array.from(byDay.entries()).map(([day, items]) => [
        `day-${day}`,
        /^\d{4}-\d{2}-\d{2}$/.test(day) ? formatShortDay(day, today, locale) : day,
        items
      ])
    }
    if (!filter || filter === 'anytime') {
      const inProg = lane(lanes.in_progress)
      const todos = lane(lanes.todo)
      const closed = lane(lanes.closed)
      const out: Group[] = []
      if (inProg.length) out.push(['in_progress', l('进行中', 'In progress'), inProg])
      if (todos.length) out.push(['todo', l('待办', 'To do'), todos])
      if (closed.length) out.push(['closed', l('已结束', 'Closed'), closed])
      return out.length ? out : [['list', '', [...visible]]]
    }
    return [['list', '', [...visible]]]
  }

  function cardHint(t: BoardTask): { text: string } | undefined {
    if (t.status === 'todo') {
      const waiting = relations?.waiting.get(taskKey(t))
      if (waiting?.size) {
        const labels = [...waiting].map((id) => {
          const dep = relations?.byKey.get(taskKey(t, id))
          return dep?.title && !/^\d+$/.test(id) ? dep.title : '#' + id
        })
        return { text: l('等待 ', 'Waiting for ') + labels.join(', ') }
      }
    }
    return undefined
  }

  return (
    <div className="task-board" data-list={!board}>
      {groups().map(([laneKey, name, items]) => {
        const entries = tree ? taskTree(items, collapsed) : items.map((row) => ({ row, depth: 0, expandable: false }))
        if (!items.length && !board) return null
        return (
          <section key={laneKey} data-lane={laneKey} data-empty={!items.length || undefined}>
            {name && (
              <h3 className="task-section-heading">
                <span>{name}</span>
                {board && <b>{items.length}</b>}
              </h3>
            )}
            {!items.length && <div className="task-blank">{l('暂无任务', 'No tasks')}</div>}
            {entries.map(({ row: t, depth, expandable }) => {
              const key = taskKey(t)
              const count = t.host ? progressByHost?.get(t.host)?.get(t.id) : progress.get(t.id)
              const checklist = checklistCounts(t.acceptance)
              const hint = cardHint(t)
              const summary = summarizeTaskSessions(t, {
                sessionsById,
                resolveMirror: resolveSessionMirror ?? (resolveMirror ? () => resolveMirror(t) : undefined),
                botName,
                locale
              }, attention.get(key))
              const pillLabel = summary?.pending
                ? summary.label + ' · ' + summary.pending + l(' 待处理', ' pending')
                : summary?.label
              const isBlocked = Boolean(relations?.waiting.get(key)?.size)
              const isClosed = t.status === 'done' || t.status === 'cancelled'
              const isRecurring = isRecurringSchedule(t.schedule)
              const writable = (canPlan?.(t) ?? true) && canEditTask(t)
              const canToggleCheck = isClosed ? Boolean(onReopen && writable) : Boolean(onComplete && writable && !isBlocked)
              const canQuickStart = Boolean(
                onStart &&
                  writable &&
                  t.status === 'todo' &&
                  !isBlocked &&
                  !t.launchError &&
                  t.missedScheduleAtMs === undefined
              )
              const willLaunchBot = Boolean(t.assigneeBotId && taskSessionIds(t).length === 0)
              const dueInfo = t.due != null ? formatShortDue(t.due, today, locale) : undefined
              const scheduleBadge =
                !isClosed && t.schedule ? formatScheduleCompactBadge(t.schedule, today, locale) : undefined
              const showTodayStar = filter !== 'today' && t.planned === today && !isClosed

              const rowNode = (
                <div
                  key={key}
                  className="task-row"
                  onClick={(event) => {
                    const target = event.target as HTMLElement
                    if (event.currentTarget.contains(target) && !target.closest('button')) onSelect(t.id, t.host ?? '')
                  }}
                  data-status={t.status}
                  data-blocked={(!isClosed && isBlocked) || undefined}
                >
                  <Tooltip
                    content={
                      !isClosed && isBlocked
                        ? hint?.text ?? l('等待前置任务完成', 'Waiting on prerequisites')
                        : isClosed
                          ? l('重新打开', 'Reopen')
                          : isRecurring
                            ? l('完成本期', 'Complete this cycle')
                            : l('标记完成', 'Mark done')
                    }
                  >
                    <button
                      type="button"
                      className="task-checkbox"
                      data-checked={isClosed || undefined}
                      data-blocked={(!isClosed && isBlocked) || undefined}
                      disabled={!!busy || !canToggleCheck}
                      aria-label={
                        (isClosed
                          ? l('重新打开', 'Reopen')
                          : isRecurring
                            ? l('完成本期', 'Complete this cycle')
                            : l('标记完成', 'Mark done')) +
                        ' ' +
                        t.title
                      }
                      onClick={(e) => {
                        e.stopPropagation()
                        if (isClosed) onReopen?.(t)
                        else onComplete?.(t)
                      }}
                    >
                      {isClosed && <CheckIcon size={11} strokeWidth={3} />}
                    </button>
                  </Tooltip>

                  <button
                    type="button"
                    className="task-card"
                    data-task-id={key}
                    onClick={() => onSelect(t.id, t.host ?? '')}
                  >
                    <span className="task-copy">
                      <span className="task-row__headline">
                        {showTodayStar && (
                          <StarIcon size={12} fill="currentColor" className="task-icon--today" aria-hidden />
                        )}
                        <b className="task-row__title" title={t.title}>
                          {t.title}
                        </b>
                        {t.tags.map((tag) => (
                          <span key={tag} className="task-tag-pill">
                            {tag}
                          </span>
                        ))}
                        {t.description.trim().length > 0 && (
                          <FileTextIcon size={12} className="task-micro-icon" aria-hidden />
                        )}
                        {checklist && (
                          <span className="task-micro-checklist">
                            <TaskIcon size={11} aria-hidden />
                            {checklist.done}/{checklist.total}
                          </span>
                        )}
                        {hostBadge ? (
                          (() => {
                            const hb = hostBadge(t.host ?? '')
                            return (
                              <HostLabel
                                name={hb.name}
                                title={hb.name}
                                tone={hb.tone}
                                offline={hb.offline}
                              />
                            )
                          })()
                        ) : hostName ? (
                          <HostLabel name={hostName(t.host ?? '')} />
                        ) : null}
                      </span>
                      {(hint || (t.missedScheduleAtMs !== undefined && !isClosed) || (board && summary?.preview)) && (
                        <small className="task-next" title={hint?.text ?? summary?.preview}>
                          {hint
                            ? hint.text
                            : t.missedScheduleAtMs !== undefined && !isClosed
                              ? formatMissedTime(t.missedScheduleAtMs, locale)
                              : summary?.preview}
                        </small>
                      )}
                    </span>
                  </button>

                  {(onPlan || count || summary || dueInfo || scheduleBadge || canQuickStart || (t.missedScheduleAtMs !== undefined && !isClosed && onConfirmMissedRun)) && (
                    <span className="task-row__trail">
                      {scheduleBadge && (
                        <span
                          className="task-tree__sched"
                          data-paused={t.schedule?.paused || undefined}
                          data-recurring={isRecurring || undefined}
                        >
                          {t.schedule?.paused ? (
                            <PauseIcon size={10} aria-hidden />
                          ) : isRecurring ? (
                            <RepeatIcon size={10} aria-hidden />
                          ) : (
                            <ClockIcon size={10} aria-hidden />
                          )}
                          <span>{t.schedule?.paused ? l('已暂停', 'Paused') : scheduleBadge}</span>
                        </span>
                      )}
                      {canQuickStart && onStart && (
                        <Tooltip
                          content={
                            willLaunchBot
                              ? l('启动并发送完整任务信息给 Bot', 'Launch Bot with full task details')
                              : l('开始推进', 'Start working')
                          }
                        >
                          <button
                            type="button"
                            className={willLaunchBot ? 'task-row__start task-row__start--bot' : 'task-row__start'}
                            disabled={busy}
                            aria-label={
                              (willLaunchBot ? l('启动 Bot', 'Launch Bot') : l('开始推进', 'Start')) + ' ' + t.title
                            }
                            onClick={(e) => {
                              e.stopPropagation()
                              onStart(t)
                            }}
                          >
                            <PlayIcon size={11} aria-hidden />
                            {willLaunchBot && <span>{l('启动', 'Start')}</span>}
                          </button>
                        </Tooltip>
                      )}
                      {t.missedScheduleAtMs !== undefined && !isClosed && writable && onConfirmMissedRun && (
                        <Tooltip
                          content={
                            isBlocked
                              ? hint?.text ?? l('等待前置依赖完成后可运行', 'Waiting on prerequisites')
                              : l('立即补跑该期定时任务', 'Run missed schedule now')
                          }
                        >
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy || isBlocked}
                            onClick={(e) => {
                              e.stopPropagation()
                              onConfirmMissedRun(t)
                            }}
                          >
                            {l('立即运行', 'Run now')}
                          </Button>
                        </Tooltip>
                      )}
                      {count && (
                        <SubtaskPieRing
                          done={count.done}
                          total={count.total}
                          label={`${l('子任务', 'Subtasks')} ${count.done}/${count.total}`}
                        />
                      )}
                      {summary &&
                        (summary.directSessionId && onOpenSession ? (
                          <Tooltip content={summary.preview ?? l('跳转到关联对话', 'Open conversation')}>
                            <button
                              type="button"
                              className="task-bot-pill"
                              data-heat={summary.heat}
                              aria-label={l('跳转到关联对话', 'Open conversation') + ' · ' + pillLabel}
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenSession(summary.directSessionId!, summary.directOwner ?? t, t)
                              }}
                            >
                              <StatusDot tone={summary.tone} pulse={summary.pulse} />
                              <span>{pillLabel}</span>
                            </button>
                          </Tooltip>
                        ) : summary.choices && onOpenSession ? (
                          <DropdownMenu
                            items={summary.choices.map(item => ({
                              id: item.id,
                              label: targetLabel(item),
                              onSelect: () => onOpenSession(item.id, item.owner, t)
                            }))}
                            trigger={
                              <button type="button" className="task-bot-pill" data-heat={summary.heat}
                                aria-label={l('选择会话', 'Choose session') + ' · ' + pillLabel}>
                                <StatusDot tone={summary.tone} pulse={summary.pulse} />
                                <span>{pillLabel}</span>
                              </button>
                            }
                          />
                        ) : (
                          <span className="task-bot-pill" data-heat={summary.heat}>
                            <StatusDot tone={summary.tone} pulse={summary.pulse} />
                            <span>{pillLabel}</span>
                          </span>
                        ))}
                      {dueInfo && !isClosed && (
                        <span className="task-due-flag" data-urgent={dueInfo.urgent || undefined}>
                          <FlagIcon size={12} fill={dueInfo.urgent ? 'currentColor' : 'none'} aria-hidden />
                          <span>{dueInfo.label}</span>
                        </span>
                      )}
                      {((writable && onPlan) || (onDuplicate && (canPlan?.(t) ?? true))) && (
                        <span className="task-row__quick-actions">
                          {writable && onPlan && (
                            <PlannedDatePopover value={t.planned} today={today}
                              onSelect={day => onPlan(t, day)}
                              trigger={<button type="button" className="task-attr-chip" aria-label={l('排期', 'Schedule') + ' ' + t.title}>
                                <CalendarIcon size={14} />
                              </button>} />
                          )}
                          {onDuplicate && (canPlan?.(t) ?? true) && (
                            <DropdownMenu items={[
                              ...(canQuickStart && onStart ? [{
                                id: 'start',
                                label: willLaunchBot ? l('启动 Bot', 'Launch Bot') : l('开始推进', 'Start working'),
                                onSelect: () => onStart(t)
                              }] : []),
                              ...(writable && t.status === 'in_progress' && onBacklog ? [{
                                id: 'backlog',
                                label: l('退回待开始', 'Return to to-do'),
                                onSelect: () => onBacklog(t)
                              }] : []),
                              ...(writable && onPriority ? [{
                                id: 'priority',
                                label: t.priority <= 1 ? l('设为普通优先级', 'Normal priority') : l('标为重要 (P1)', 'Mark important (P1)'),
                                onSelect: () => onPriority(t, t.priority <= 1 ? 2 : 1)
                              }] : []),
                              ...(writable && !isRecurring && onAddSubtask ? [
                                { id: 'child', label: l('添加子任务', 'Add subtask'), onSelect: () => onAddSubtask(t) }
                              ] : []),
                              { id: 'copy', label: l('复制为新任务', 'Duplicate'), onSelect: () => onDuplicate(t) },
                              ...(writable && onArchive ? [{
                                id: 'archive',
                                label: l('归档', 'Archive'),
                                onSelect: () => onArchive(t)
                              }] : []),
                              ...(writable && !isClosed && onCancelTask ? [{
                                id: 'cancel',
                                danger: true,
                                label: l('取消任务', 'Cancel task'),
                                onSelect: () => onCancelTask(t)
                              }] : [])
                            ]} trigger={<button type="button" className="task-attr-chip" aria-label={l('更多操作', 'More actions') + ' ' + t.title}>
                              <MoreIcon size={15} />
                            </button>} />
                          )}
                        </span>
                      )}
                    </span>
                  )}
                </div>
              )

              if (!tree) return rowNode
              return (
                <div key={key} className="task-branch" style={{ paddingInlineStart: Math.min(depth, 5) * 16 }}>
                  {expandable ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={!collapsed.has(key)}
                      aria-label={(collapsed.has(key) ? l('展开', 'Expand') : l('收起', 'Collapse')) + ' ' + t.title}
                      onClick={() => toggle(key)}
                    >
                      {collapsed.has(key) ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
                    </Button>
                  ) : (
                    <span />
                  )}
                  {rowNode}
                </div>
              )
            })}
          </section>
        )
      })}
    </div>
  )
}

export function TaskRow({
  task,
  onSelect,
  children,
  owner
}: {
  task: BoardTask
  onSelect: TaskBoardProps['onSelect']
  children?: ReactNode
  owner?: ReactNode
}) {
  return (
    <div className="task-row" data-status={task.status}>
      <button
        type="button"
        className="task-card"
        data-task-id={(task.host ?? '') + ':' + task.id}
        onClick={() => onSelect(task.id, task.host ?? '')}
      >
        <span className="task-copy">
          <span className="task-row__headline">
            <b className="task-row__title" title={task.title}>
              {task.title}
            </b>
            {owner && <span className="task-tag-pill">{owner}</span>}
          </span>
          {children}
        </span>
        <TaskStatusBadge task={task} />
      </button>
    </div>
  )
}
