import type { ReactNode } from 'react'
import type { BotRecord, TaskRecord, TaskStatus, WorkspaceInfo } from '@harbor/contracts'
import {
  HostLabel,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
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
        data-signal={task.signal}
        data-working={task.signal === 'working' || (!task.signal && task.phase === 'running' && !task.sending && !task.uncertain)}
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
  hostName,
  onSelect
}: TaskBoardProps) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const person = (t: BoardTask) =>
    bots.find((b) => b.botId === t.bot)?.name ||
    t.bot ||
    (t.status === 'todo' || t.status === 'cancelled' ? l('未分配', 'Unassigned') : l('我', 'Me'))

  const groups: [string, string, TaskStatus[], typeof ClockIcon][] = board
    ? [
        ['todo', l('待处理', 'To do'), lanes.todo, ClockIcon],
        ['in_progress', l('进行中', 'In progress'), lanes.in_progress, LayersIcon],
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
    <div className="task-board" data-list={!board}>
      {groups.map(([laneKey, name, states, LaneIcon]) => {
        const items = visible.filter(t => states.includes(t.status))
        if (laneKey === 'in_progress') {
          items.sort((a, b) => Number(!!attentionFor(b)) - Number(!!attentionFor(a)))
        } else if (!board) {
          items.sort((a, b) => Number(b.signal === 'blocked') - Number(a.signal === 'blocked'))
        }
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
                <TaskRow key={(t.host ?? '') + ':' + t.id} task={t} onSelect={onSelect}
                  owner={<>{t.bot && <BotIcon size={14} />}<span title={person(t)}>{person(t)}</span></>}>
                  <small className="task-meta">
                    {hostName && <HostLabel name={hostName(t.host ?? '')} />}
                    <span>
                      {[
                        'P' + t.priority,
                        t.workerProjects?.map(id => projects.find(p => p.workspaceId === id)?.name ?? id).join('、'),
                        ...t.tags,
                        t.schedule &&
                          (t.schedule.minutes ? '↻' : l('定时', 'Scheduled')) +
                            ' ' +
                            formatTaskDate(t.schedule.at, locale),
                        t.due && l('截止', 'Due') + ' ' + formatTaskDate(t.due, locale)
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {board && count && <span className="task-count">{l('子任务', 'Subtasks')} {count.done}/{count.total}</span>}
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
                  {!board && count && (
                    <span className="task-progress">
                      {l('子任务', 'Subtasks')} {count.done}/{count.total}
                      <progress
                        aria-label={l('已完成子任务', 'Completed subtasks')}
                        value={count.done}
                        max={count.total}
                      />
                    </span>
                  )}
                </TaskRow>
              )
            })}
          </section>
        )
      })}
    </div>
  )
}

export function TaskRow({ task, onSelect, children, owner }: {
  task: BoardTask
  onSelect: TaskBoardProps['onSelect']
  children: ReactNode
  owner?: ReactNode
}) {
  return (
    <button type="button" className="task-card"
      data-task-id={(task.host ?? '') + ':' + task.id}
      data-attention={task.uncertain ? 'interrupted' : attentionFor(task)}
      onClick={() => onSelect(task.id, task.host ?? '')}>
      <span className="task-number">#{task.id}</span>
      <span className="task-copy">
        <b title={task.title}>{task.title}</b>
        {children}
      </span>
      {owner && <span className="task-owner">{owner}</span>}
      <TaskStatusBadge task={task} />
      <ChevronRightIcon size={15} aria-hidden />
    </button>
  )
}
