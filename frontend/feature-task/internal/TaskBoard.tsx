import type { RefObject } from 'react'
import type { BotRecord, TaskRecord, TaskStatus, WorkspaceInfo } from '@harbor/contracts'
import {
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ClockIcon,
  LayersIcon,
  TaskListIcon,
  useI18n
} from '../../design-system/index.js'
import { attentionFor, formatTaskDate, lanes, statusLabel } from './task-view.js'

export function TaskStatusBadge({
  task
}: {
  task: Pick<
    TaskRecord,
    'status' | 'phase' | 'attention' | 'checkpoint' | 'stage' | 'sending' | 'uncertain' | 'continuation' | 'signal'
  >
}) {
  const { locale } = useI18n()
  const label =
    task.checkpoint && task.attention === 'decision'
      ? task.stage + (locale === 'zh' ? ' · 待审核' : ' · Review')
      : statusLabel(task, locale)
  if (attentionFor(task)) {
    return (
      <span
        className="task-status task-status--attention"
        data-status="needs_me"
        data-attention={task.uncertain ? 'interrupted' : attentionFor(task)}
      >
        {label}
      </span>
    )
  }
  if (task.status === 'in_progress') {
    return (
      <span
        className="task-status task-status--phase"
        data-status="in_progress"
        data-phase={task.phase ?? 'tracking'}
      >
        {label}
      </span>
    )
  }
  return (
    <span className="task-status" data-status={task.status}>
      {label}
    </span>
  )
}

type BoardTask = import('../../state-tasks/index.js').HostedTask

export interface TaskBoardProps {
  visible: BoardTask[]
  board: boolean
  filter: string
  progress: Map<number, { done: number; total: number }>
  progressByHost?: Map<string, TaskBoardProps['progress']>
  bots: readonly Pick<BotRecord, 'botId' | 'name'>[]
  projects: readonly Pick<WorkspaceInfo, 'workspaceId' | 'name'>[]
  boardRoot?: RefObject<HTMLDivElement | null>
  hostName?: (id: string) => string
  onSelect: (id: number, host: string) => void
}

export function TaskBoard({
  visible,
  board,
  filter,
  progress,
  progressByHost,
  bots,
  projects,
  boardRoot,
  hostName,
  onSelect
}: TaskBoardProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const person = (t: BoardTask) =>
    bots.find((b) => b.botId === t.bot)?.name ||
    t.bot ||
    (t.status === 'todo' ? l('未分配', 'Unassigned') : l('我', 'Me'))

  const groups: [string, string, TaskStatus[], typeof ClockIcon][] = board
    ? [
        ['todo', l('待处理', 'To do'), lanes.todo, ClockIcon],
        ['in_progress', l('进行中', 'In progress'), lanes.in_progress, LayersIcon],
        ['needs_me', l('待我处理', 'Needs me'), lanes.needs_me, CircleAlertIcon],
        ['review', l('待验收', 'Review'), lanes.needs_me, TaskListIcon],
        ['closed', l('已结束', 'Closed'), lanes.closed, CheckIcon]
      ]
    : [
        [
          'list',
          l('任务列表', 'Task list'),
          ['todo', 'needs_me', 'in_progress', 'done', 'cancelled'],
          TaskListIcon
        ]
      ]

  function cardHint(t: BoardTask): { text: string; tone?: 'attention' | 'error' } | undefined {
    if (t.signal === 'approval') return { text: l('在原会话核对工具请求', 'Check the tool request in chat'), tone: 'attention' }
    if (t.signal === 'input') return { text: l('原会话需要补充输入', 'Reply in the original chat'), tone: 'attention' }
    if (t.signal === 'checkWorker') return { text: l('核对派发结果后继续', 'Check dispatch results'), tone: 'attention' }
    if (t.signal === 'blocked') return { text: l('本轮已结束，尚未交付', 'Turn ended without delivery'), tone: 'attention' }
    if (t.status === 'needs_me' && t.attention === 'decision' && t.pending) {
      return { text: t.pending, tone: 'attention' }
    }
    if (t.status === 'needs_me' && t.attention === 'failed') {
      if (t.uncertain) return { text: l('请核对上次进度后继续', 'Check progress before continuing'), tone: 'attention' }
      const err = t.attentionSummary ?? t.runs.at(-1)?.error
      if (err) return { text: err, tone: 'error' }
    }
    if (t.status === 'needs_me' && t.attention === 'review') {
      const summary = t.attentionSummary ?? t.delivery?.summary
      if (summary) return { text: summary }
    }
    if (
      t.status === 'in_progress' &&
      (t.phase === 'discussing' || t.phase === 'processing') &&
      t.discussion
    ) {
      return { text: t.discussion }
    }
    if (t.stage) return { text: t.stage }
    return undefined
  }

  return (
    <div ref={boardRoot} className="task-board" data-list={!board}>
      {groups.map(([laneKey, name, states, LaneIcon]) => {
        const items = visible.filter(t => {
          if (!board) return true
          const attention = attentionFor(t)
          if (attention) return laneKey === (attention === 'review' ? 'review' : 'needs_me')
          return states.includes(t.status)
        })
        if (!items.length && filter) return null
        return (
          <section key={laneKey} data-lane={laneKey} data-empty={!items.length}>
            <h3>
              <span>
                <LaneIcon size={18} strokeWidth={2.4} aria-hidden />
              </span>
              {name} <b>{items.length}</b>
            </h3>
            {!items.length && <div className="task-blank">{l('暂无任务', 'No tasks')}</div>}
            {items.map((t) => {
              const count = t.host ? progressByHost?.get(t.host)?.get(t.id) : progress.get(t.id)
              const hint = cardHint(t)
              return (
                <button
                  type="button"
                  className="task-card"
                  data-task-id={(t.host ?? '') + ':' + t.id}
                  data-attention={t.uncertain ? 'interrupted' : attentionFor(t)}
                  key={(t.host ?? '') + ':' + t.id}
                  onClick={() => onSelect(t.id, t.host ?? '')}
                >
                  <span className="task-number">#{t.id}</span>
                  <span className="task-copy">
                    <b title={t.title}>{t.title}</b>
                    <small className="task-meta">
                      <span>
                        {[
                          hostName?.(t.host ?? ''),
                          'P' + t.priority,
                          projects.find((p) => p.workspaceId === t.project)?.name,
                          ...t.tags,
                          t.schedule &&
                            (t.schedule.minutes ? '↻' : l('定时', 'Scheduled')) +
                              ' ' +
                              formatTaskDate(t.schedule.at),
                          t.due && l('截止', 'Due') + ' ' + formatTaskDate(t.due)
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {hint && (
                        <span
                          title={hint.text}
                          className={
                            hint.tone === 'error'
                              ? 'task-error-hint'
                              : hint.tone === 'attention'
                                ? 'task-question'
                                : ''
                          }
                        >
                          {hint.text}
                        </span>
                      )}
                    </small>
                    {count && (
                      <span className="task-progress">
                        {l('子任务', 'Subtasks')} {count.done}/{count.total}
                        <progress
                          aria-label={l('已完成子任务', 'Completed subtasks')}
                          value={count.done}
                          max={count.total}
                        />
                      </span>
                    )}
                  </span>
                  <span className="task-owner">
                    {t.bot && <BotIcon size={14} />}
                    {person(t)}
                  </span>
                  <TaskStatusBadge task={t} />
                  <ChevronRightIcon size={15} aria-hidden />
                </button>
              )
            })}
          </section>
        )
      })}
    </div>
  )
}
