import {
  isRecurringSchedule,
  taskOperation,
  type PermissionTier,
  type TaskCommand,
  type TaskRecord,
  type TaskSessionMirror
} from '@harbor/contracts'
import {
  ArrowUpIcon,
  Banner,
  Button,
  CalendarIcon,
  CheckIcon,
  CloseIcon,
  Disclosure,
  FlagIcon,
  LinkIcon,
  PlayIcon,
  PlusIcon,
  Select,
  StarIcon,
  Tooltip,
  useI18n
} from '../../design-system/index.js'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import { TaskStatusBadge } from './TaskBoard.js'
import { DueDatePopover, PlannedDatePopover } from './TaskDatePopover.js'
import type { InlineCreateInitial, TaskAssigneeChoice } from './TaskInlineCard.js'
import { TaskLinkedSessionsList, TaskSessionLinkPopover } from './TaskSessionLinks.js'
import { localDay } from './task-planning.js'
import {
  canEditTask,
  dependenciesOf,
  formatMissedTime,
  formatShortDay,
  formatShortDue,
  formatTaskDate,
  formatTaskHistoryAuthor,
  parseChecklist,
  resolveLinkedSessions,
  safetyModeShortLabel,
  serializeChecklist,
  statusLabel,
  taskLaunchSafetyOptions,
  taskMarkdown,
  taskNeedsReauthorization,
  taskReauthMessage,
  taskSessionIds,
  type TaskLinkedSessionOption
} from './task-view.js'

export interface TaskDetailProps {
  task: TaskRecord & { host?: string }
  rows: readonly TaskRecord[]
  progress: Map<string, { done: number; total: number }>
  assignees?: readonly TaskAssigneeChoice[]
  sessions?: readonly TaskLinkedSessionOption[]
  sessionsById?: ReadonlyMap<string, TaskLinkedSessionOption>
  botName?: (botId: string) => string | undefined
  mirror?: TaskSessionMirror
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
  onOpenSession?: (sessionId: string) => void
  onSendToSession?: (sessionId: string) => void
  busy: boolean
  error: string
  note: string
  onNoteChange: (value: string) => void
  onViewTask: (id: string) => void
  readOnly?: boolean
  onEditTask?: (draft: InlineCreateInitial) => void
  onClose?: () => void
  onCommand: (action: TaskCommand['action'], extra?: Partial<TaskCommand>) => void
}

export function TaskDetail({
  task,
  rows,
  progress,
  assignees = [],
  sessions = [],
  sessionsById,
  botName,
  mirror,
  resolveSessionMirror,
  onOpenSession,
  onSendToSession,
  busy,
  error,
  note,
  onNoteChange,
  onViewTask,
  readOnly,
  onEditTask,
  onClose,
  onCommand
}: TaskDetailProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const today = localDay()

  const children = rows.filter((t) => t.parent === task.id)
  const isRule = isRecurringSchedule(task.schedule)
  const canEdit = !readOnly && canEditTask(task)
  const changeField = (fields: TaskCommand['fields']) => onCommand('edit', { fields })

  const dependencies = dependenciesOf(rows, task)
  const blockedByTasks = dependencies.length > 0
  const childCount = progress.get(task.id)
  const checklist = parseChecklist(task.acceptance)
  const dueInfo = task.due != null ? formatShortDue(task.due, today, locale) : undefined
  const candidates = rows.filter((t) => t.id !== task.id && !isRecurringSchedule(t.schedule))
  const linkedIds = taskSessionIds(task)
  const resolvedSessions = resolveLinkedSessions(task, {
    sessionsById,
    resolveMirror: resolveSessionMirror ?? (mirror ? () => mirror : undefined),
    botName,
    locale
  })

  const events: Record<string, string> = {
    backlog: l('退回待开始', 'returned to to-do'),
    reopen: l('重新打开了任务', 'reopened the task'),
    take: l('开始推进', 'started working'),
    start: l('开始推进', 'started working'),
    complete: l('标记完成', 'marked complete'),
    create: l('创建了任务', 'created the task'),
    edit: l('修改了任务', 'edited the task'),
    comment: l('添加了备注', 'added a note'),
    link: l('关联了会话', 'linked a session'),
    unlink: l('解除了会话关联', 'unlinked a session'),
    archive: l('归档了任务', 'archived the task'),
    restore: l('恢复了任务', 'restored the task'),
    cancel: l('取消了任务', 'cancelled the task'),
    schedule: l('设置了定时', 'scheduled the task'),
    unschedule: l('取消了定时', 'removed the schedule'),
    trigger: l('按计划触发', 'triggered on schedule'),
    pause: l('暂停了周期规则', 'paused the schedule'),
    resume: l('恢复了周期规则', 'resumed the schedule'),
    run_now: l('手动试跑了一期', 'triggered a manual run'),
    confirm_missed_run: l('确认启动了错过周期的运行', 'confirmed missed run'),
    cycle_fix: l('自动解除了离线循环依赖', 'resolved offline dependency cycle'),
    grant_invalidated: l('使原执行授权失效', 'invalidated the execution grant'),
    grant_revoked: l('撤销了执行授权', 'revoked the execution grant')
  }

  const activity = task.history
    .flatMap((event, index) => {
      const h = taskOperation(event)
      return h ? [{ h, index }] : []
    })
    .reverse()
    .map(({ h, index }) => {
      const authorInfo = formatTaskHistoryAuthor(h.author, task, { sessionsById, botName, locale })
      return (
        <div className="task-event" key={index}>
          <div>
            <strong
              className={authorInfo.isSession ? 'task-author-pill' : undefined}
              data-author-kind={authorInfo.isSession ? 'session' : undefined}
            >
              {authorInfo.label}
            </strong>{' '}
            {events[h.action] ?? l('更新了任务', 'updated the task')}
          </div>
          <small>{formatTaskDate(h.time, locale)}</small>
          {h.note && <p>{h.note}</p>}
        </div>
      )
    })

  return (
    <article key={task.id} className="task-detail" inert={readOnly}>
      <header className="task-detail__header">
        <div className="task-detail__title-row">
          <h2>{task.title}</h2>
          {onClose && (
            <Tooltip content={l('关闭详情', 'Close details')}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={l('关闭详情', 'Close details')}
                onClick={onClose}
              >
                <CloseIcon size={15} />
              </Button>
            </Tooltip>
          )}
        </div>
        <div className="task-bar task-primary-actions">
          <TaskStatusBadge task={task} />
          {canEdit && !isRule && (task.status === 'done' || task.status === 'cancelled') && (
            <Button size="sm" disabled={busy} onClick={() => onCommand('reopen')}>
              {l('重新打开', 'Reopen')}
            </Button>
          )}
          {canEdit && !isRule && task.status === 'todo' && !task.launchError && task.missedScheduleAtMs === undefined && (
            <Tooltip
              content={
                task.assigneeBotId && linkedIds.length === 0
                  ? l('启动并发送完整任务信息给 Bot', 'Launch Bot with full task details')
                  : l('开始推进任务', 'Start working on this task')
              }
            >
              <Button
                size="sm"
                variant="primary"
                disabled={busy || blockedByTasks}
                onClick={() => onCommand('start')}
              >
                <PlayIcon size={12} aria-hidden />
                {task.assigneeBotId && linkedIds.length === 0
                  ? l('启动 Bot', 'Launch Bot')
                  : l('开始推进', 'Start')}
              </Button>
            </Tooltip>
          )}
          {canEdit && !isRule && (task.status === 'todo' || task.status === 'in_progress') && (
            <Button
              size="sm"
              variant={task.status === 'in_progress' ? 'primary' : 'secondary'}
              disabled={busy || blockedByTasks}
              onClick={() => onCommand('complete')}
            >
              <CheckIcon size={14} aria-hidden />
              {l('标记完成', 'Mark done')}
            </Button>
          )}
          {canEdit && !isRule && task.status === 'in_progress' && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onCommand('backlog')}>
              {l('退回待开始', 'Return to to-do')}
            </Button>
          )}
        </div>
      </header>

      <div className="task-writing">
        {blockedByTasks && !task.archived && !['cancelled', 'done'].includes(task.status) && (
          <section className="task-blockers">
            <strong>{l('等待子任务或前置任务完成', 'Waiting for subtasks or dependencies')}</strong>
            {dependencies.map((d) => (
              <Button key={d.id} variant="ghost" size="sm" onClick={() => onViewTask(d.id)}>
                #{d.id} {d.title} · {d.archived ? l('已归档', 'Archived') : statusLabel(d, locale)}
              </Button>
            ))}
          </section>
        )}

        {task.schedule && taskNeedsReauthorization(task) && (
          <Banner variant="warning" data-testid="task-reauth-banner">
            {taskReauthMessage(task, locale)}{' '}
            {canEdit && (
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                data-testid="task-reauth-btn"
                onClick={() => onCommand('resume')}
              >
                {l('重新授权', 'Re-authorize')}
              </Button>
            )}
          </Banner>
        )}

        {task.missedScheduleAtMs !== undefined && task.status === 'todo' && (
          <Banner variant="warning">
            {formatMissedTime(task.missedScheduleAtMs, locale)}{' '}
            {canEdit && (
              <Button
                size="sm"
                variant="primary"
                disabled={busy || blockedByTasks}
                onClick={() => onCommand('confirmMissedRun')}
              >
                {l('立即运行', 'Run now')}
              </Button>
            )}
          </Banner>
        )}

        {task.launchError && task.status === 'todo' && (
          <Banner variant="danger">
            {task.launchError}
            {canEdit && (
              <Button size="sm" disabled={busy || blockedByTasks} onClick={() => onCommand('reopen')}>
                {l('已核对，重新派发', 'Verified, dispatch again')}
              </Button>
            )}
          </Banner>
        )}
        {error && <Banner variant="danger">{error}</Banner>}

        <TaskLinkedSessionsList
          items={resolvedSessions}
          sessions={sessions}
          linkedIds={linkedIds}
          editable={canEdit && !isRule}
          busy={busy}
          onOpenSession={onOpenSession}
          onSendToSession={onSendToSession}
          onLink={(sessionId) => onCommand('link', { sessionId })}
          onUnlink={(sessionId) => onCommand('unlink', { sessionId })}
        />

        <section className="task-detail__props">
          {!isRule && (
            <div className="task-detail__prop-row">
              <span>{l('计划日期', 'Planned')}</span>
              <PlannedDatePopover
                value={task.planned}
                today={today}
                disabled={!canEdit || busy}
                trigger={
                  <button
                    type="button"
                    className="task-attr-chip"
                    disabled={!canEdit || busy}
                    data-active={!!task.planned || undefined}
                    data-today={task.planned === today || undefined}
                  >
                    {task.planned === today ? <StarIcon size={13} fill="currentColor" /> : <CalendarIcon size={13} />}
                    <span>{task.planned ? formatShortDay(task.planned, today, locale) : l('未安排', 'Unplanned')}</span>
                  </button>
                }
                onSelect={(planned) => changeField({ planned })}
              />
            </div>
          )}

          <div className="task-detail__prop-row">
            <span>{l('截止时间', 'Deadline')}</span>
            <DueDatePopover
              value={task.due}
              today={today}
              disabled={!canEdit || busy}
              trigger={
                <button
                  type="button"
                  className="task-attr-chip"
                  disabled={!canEdit || busy}
                  data-active={task.due != null || undefined}
                  data-urgent={dueInfo?.urgent || undefined}
                >
                  <FlagIcon size={13} />
                  <span>{dueInfo ? dueInfo.label : l('无截止', 'None')}</span>
                </button>
              }
              onSelect={(due) => changeField({ due })}
            />
          </div>

          {canEdit && !isRule && linkedIds.length === 0 && (
            <div className="task-detail__prop-row">
              <span>{l('关联会话', 'Sessions')}</span>
              <TaskSessionLinkPopover
                sessions={sessions}
                linkedIds={linkedIds}
                disabled={busy}
                onToggle={(sessionId, next) => onCommand(next ? 'link' : 'unlink', { sessionId })}
                trigger={
                  <button type="button" className="task-attr-chip" disabled={busy}>
                    <LinkIcon size={13} />
                    <span>{l('关联已有会话', 'Link existing session')}</span>
                  </button>
                }
              />
            </div>
          )}

          {(assignees.length > 0 || !!task.assigneeBotId) && (
            <div className="task-detail__prop-row">
              <span>{l('指派给', 'Assignee')}</span>
              {canEdit && linkedIds.length === 0 ? (
                <Select
                  ariaLabel={l('指派给', 'Assignee')}
                  value={task.assigneeBotId || '-'}
                  disabled={busy}
                  options={[
                    { value: '-', label: l('我自己（个人待办）', 'Myself (Personal)') },
                    ...assignees.map((a) => ({ value: a.id, label: 'Bot · ' + a.name })),
                    ...(task.assigneeBotId && !assignees.some((a) => a.id === task.assigneeBotId)
                      ? [{ value: task.assigneeBotId, label: 'Bot · ' + (botName?.(task.assigneeBotId) ?? task.assigneeBotId) }]
                      : [])
                  ]}
                  onValueChange={(v) => changeField({ assigneeBotId: v === '-' ? null : v })}
                />
              ) : (
                <strong>
                  {task.assigneeBotId ? 'Bot · ' + (botName?.(task.assigneeBotId) ?? task.assigneeBotId) : l('我自己', 'Myself')}
                </strong>
              )}
            </div>
          )}

          {!isRule && !!task.assigneeBotId && (
            <div className="task-detail__prop-row">
              <span>{l('启动权限', 'Launch permission')}</span>
              {canEdit && linkedIds.length === 0 ? (
                <Select
                  ariaLabel={l('启动权限', 'Launch permission')}
                  value={task.nativeLaunchMode ? `@native:${task.nativeLaunchMode.value}` : task.launchSafetyMode ?? 'inherit'}
                  disabled={busy}
                  options={taskLaunchSafetyOptions(assignees.find(a => a.id === task.assigneeBotId)).map((opt) => ({
                    value: opt.value,
                    label: l(opt.zh, opt.en)
                  }))}
                  onValueChange={(v) => {
                    const agent = assignees.find(a => a.id === task.assigneeBotId)?.agentKind
                    changeField(v.startsWith('@native:') && agent
                      ? { launchSafetyMode: null, nativeLaunchMode: { agent, value: v.slice(8) } }
                      : { launchSafetyMode: v === 'inherit' ? null : (v as PermissionTier), nativeLaunchMode: null })
                  }}
                />
              ) : (
                <strong>{task.nativeLaunchMode ? taskLaunchSafetyOptions(assignees.find(a => a.id === task.assigneeBotId)).find(option => option.value === `@native:${task.nativeLaunchMode!.value}`)?.en ?? task.nativeLaunchMode.value : safetyModeShortLabel(task.launchSafetyMode, locale)}</strong>
              )}
            </div>
          )}

          {!isRule && candidates.length > 0 && canEdit && (
            <div className="task-detail__prop-row">
              <span>{l('父任务', 'Parent')}</span>
              <Select
                ariaLabel={l('父任务', 'Parent')}
                value={String(task.parent ?? '-')}
                disabled={busy}
                options={[
                  { value: '-', label: l('无', 'None') },
                  ...candidates.map((t) => ({ value: String(t.id), label: t.title }))
                ]}
                onValueChange={(v) => changeField({ parent: v === '-' ? null : v })}
              />
            </div>
          )}
        </section>

        {task.description && (
          <section className="task-description">
            <h3>{l('备注', 'Notes')}</h3>
            <MarkdownContent content={taskMarkdown(task.description)} loadImages={false} />
          </section>
        )}

        {checklist.length > 0 && (
          <section className="task-criteria">
            <h3>{l('完成要点', 'Checklist')}</h3>
            <div className="task-checklist">
              {checklist.map((item, i) => (
                <div className="task-checklist__row" key={i} data-checked={item.checked || undefined}>
                  <button
                    type="button"
                    className="task-checklist__box"
                    data-checked={item.checked || undefined}
                    disabled={!canEdit || busy}
                    aria-label={(item.checked ? l('取消勾选 ', 'Uncheck ') : l('勾选 ', 'Check ')) + item.text}
                    onClick={() => {
                      const next = checklist.map((it, idx) => (idx === i ? { ...it, checked: !it.checked } : it))
                      changeField({ acceptance: serializeChecklist(next) })
                    }}
                  >
                    {item.checked && <CheckIcon size={10} strokeWidth={3} />}
                  </button>
                  <span className="task-checklist__text">{item.text}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        <div className="task-links">
          {task.parent && (
            <Button variant="ghost" size="sm" onClick={() => onViewTask(task.parent!)}>
              {l('父任务', 'Parent')} #{task.parent}
            </Button>
          )}
          {rows
            .filter((row) => row.depends.includes(task.id))
            .map((row) => (
              <Button key={'downstream-' + row.id} variant="ghost" size="sm" onClick={() => onViewTask(row.id)}>
                {l('下游', 'Required by')} #{row.id} {row.title} · {statusLabel(row, locale)}
              </Button>
            ))}
          {task.depends.map((id) => {
            const dependency = rows.find((t) => t.id === id)
            return (
              <Button
                variant="ghost"
                size="sm"
                key={id}
                disabled={!dependency}
                onClick={() => onViewTask(id)}
              >
                {l('依赖', 'Requires')} #{id} {dependency && dependency.title + ' · ' + statusLabel(dependency, locale)}
              </Button>
            )
          })}
          {childCount && (
            <span className="task-progress">
              {l('子任务', 'Subtasks')} {childCount.done}/{childCount.total}
            </span>
          )}
          {children.map((t) => (
            <Button variant="ghost" size="sm" key={t.id} onClick={() => onViewTask(t.id)}>
              ↳ {t.title} · {statusLabel(t, locale)}
            </Button>
          ))}
          {canEdit && !isRule && onEditTask && (
            <Button variant="ghost" size="sm" onClick={() => onEditTask({ parent: task.id })}>
              <PlusIcon size={14} />
              {l('添加子任务', 'Add subtask')}
            </Button>
          )}
        </div>

        {canEdit && !isRule && candidates.length > 0 && (
          <Disclosure summary={<>{l('前置依赖设置', 'Prerequisites')} · {task.depends.length}</>}>
            <div className="task-deps-list">
              {candidates.map((c) => {
                const checked = task.depends.includes(c.id)
                return (
                  <label key={c.id} className="task-deps-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(e) =>
                        changeField({
                          depends: e.target.checked
                            ? [...task.depends, c.id]
                            : task.depends.filter((id) => id !== c.id)
                        })
                      }
                    />
                    <span>{c.title}</span>
                  </label>
                )
              })}
            </div>
          </Disclosure>
        )}

        {!!activity.length && (
          <section className="task-history">
            <h3>{l('动态与备注', 'Activity and notes')}</h3>
            {activity.slice(0, 5)}
            {activity.length > 5 && (
              <Disclosure summary={<>{l('更早的记录', 'Earlier activity')} · {activity.length - 5}</>}>
                {activity.slice(5)}
              </Disclosure>
            )}
          </section>
        )}
      </div>

      {!task.archived && (
        <div className="task-comment">
          <textarea
            rows={1}
            aria-label={l('备注', 'Note')}
            placeholder={l('记录个人备注…', 'Add a personal note…')}
            value={note}
            onChange={(e) => onNoteChange(e.target.value)}
          />
          <Tooltip content={l('添加备注', 'Add note')}>
            <Button
              size="sm"
              variant={note.trim() ? 'primary' : 'ghost'}
              disabled={busy || !note.trim()}
              aria-label={l('添加备注', 'Add note')}
              onClick={() => onCommand('comment', { note })}
            >
              <ArrowUpIcon size={15} />
            </Button>
          </Tooltip>
        </div>
      )}
    </article>
  )
}
