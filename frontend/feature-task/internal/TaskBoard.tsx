import { useState, type ReactNode } from 'react'
import type { BotRecord, TaskRecord, TaskStatus, WorkspaceInfo } from '@harbor/contracts'
import {
  HostLabel, Button, ChevronDownIcon, CircleAlertIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  LayersIcon,
  TaskListIcon,
  useI18n
} from '../../design-system/index.js'
import { taskKey, taskTree, type taskRelations } from './task-planning.js'
import { PlanDay } from './TaskPlanningControls.js'
import { canEditTask, recurringRuleId, attentionFor, formatTaskDate, lanes, statusLabel } from './task-view.js'

export function TaskStatusBadge({
  task
}: {
  task: Pick<
    TaskRecord,
    'status' | 'phase' | 'attention' | 'sending' | 'uncertain' | 'signal'
  >
}) {
  const { locale } = useI18n()
  const label = statusLabel(task, locale)
  const attention = attentionFor(task)
  if (attention) {
    return (
      <span
        className="task-status task-status--attention"
        data-status="needs_me"
        data-attention={attention}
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
  busy?: boolean
  canPlan?: (row: BoardTask) => boolean
  onPlan?: (row: BoardTask, day: string | null) => Promise<boolean>
  visible: BoardTask[]
  tree?: boolean
  relations?: ReturnType<typeof taskRelations>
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
  visible, busy, canPlan, onPlan,
  tree, relations,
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
  const [collapsed, setCollapsed] = useState(new Set<string>())
  function toggle(key: string) {
    const next = new Set(collapsed)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setCollapsed(next)
  }
  const person = (t: BoardTask) =>
    bots.find((b) => b.botId === t.bot)?.name ||
    t.bot ||
    (t.status === 'todo' || t.status === 'cancelled' ? l('未分配', 'Unassigned') : l('我', 'Me'))

  const lane = (states: TaskStatus[]) => visible.filter(t => states.includes(t.status))
  type Group = [string, string, BoardTask[], typeof ClockIcon]
  function groups(): Group[] {
    const closed: Group = ['closed', l('已结束', 'Closed'), lane(lanes.closed), CheckIcon]
    if (board) return [
      ['todo', l('待处理', 'To do'), lane(lanes.todo), ClockIcon],
      ['in_progress', l('进行中', 'In progress'), lane(lanes.in_progress), LayersIcon],
      closed
    ]
    if (tree || (filter && filter !== 'today'))
      return [['list', l('任务列表', 'Task list'), [...visible], TaskListIcon]]
    const attention: Group = ['attention', l('待我处理', 'Needs me'), visible.filter(t => attentionFor(t)), CircleAlertIcon]
    const open = visible.filter(t => !attentionFor(t) && t.status !== 'done' && t.status !== 'cancelled')
    if (filter === 'today') return [
      attention,
      ['mine', l('我来安排', 'My work'), open.filter(t => !t.bot), TaskListIcon],
      ['bots', l('交给 Bot', 'With bots'), open.filter(t => t.bot), BotIcon]
    ]
    return [attention, ['open', l('未完成', 'Open'), open, TaskListIcon], closed]
  }

  function cardHint(t: BoardTask): { text: string; tone?: 'attention' | 'error' } | undefined {
    if (t.signal === 'approval') return { text: l('在原会话核对工具请求', 'Check the tool request in chat'), tone: 'attention' }
    if (t.signal === 'input') return { text: l('原会话需要补充输入', 'Reply in the original chat'), tone: 'attention' }
    if (t.checkpoint && attentionFor(t) === 'decision') return { text: l('审核阶段成果', 'Review stage') + ' · ' + (t.stage || t.pending || t.title), tone: 'attention' }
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
    if (t.status === 'todo') {
      const waiting = relations?.waiting.get(taskKey(t))
      if (waiting?.size) return { text: l('等待 ', 'Waiting for ') + [...waiting].map(id => '#' + id).join(', ') }
    }
    if (t.phase === 'queued') return { text: l('排队等待执行', 'Queued') }
    if (t.status === 'in_progress' && t.stage) return { text: t.stage }
    if (t.signal === 'worker') return { text: l('Worker 正在执行', 'Worker in progress') }
    if (t.phase === 'tracking') return { text: l('持续跟踪', 'Tracking') }
    if (t.phase === 'running') return { text: l('正在执行', 'Running') }
    return undefined
  }

  return (
    <div className="task-board" data-list={!board}>
      {groups().map(([laneKey, name, items, LaneIcon]) => {
        if (laneKey === 'in_progress') {
          items.sort((a, b) => Number(!!attentionFor(b)) - Number(!!attentionFor(a)))
        } else if (!board) {
          items.sort((a, b) => Number(attentionFor(b) === 'blocked') - Number(attentionFor(a) === 'blocked'))
        }
        const entries = tree ? taskTree(items, collapsed) : items.map(row => ({ row, depth: 0, expandable: false }))
        if (!items.length && (!board || filter)) return null
        return (
          <section key={laneKey} data-lane={laneKey} data-empty={!items.length}>
            <h3>
              <span>
                <LaneIcon size={18} strokeWidth={2.4} aria-hidden />
              </span>
              {name} <b>{items.length}</b>
            </h3>
            {!items.length && <div className="task-blank">{l('暂无任务', 'No tasks')}</div>}
            {entries.map(({ row: t, depth, expandable }) => {
              const key = taskKey(t)
              const parent = t.parent && relations?.byKey.get(taskKey(t, t.parent))
              const count = t.host ? progressByHost?.get(t.host)?.get(t.id) : progress.get(t.id)
              const hint = cardHint(t)
              const editable = !board && onPlan && canPlan?.(t) && canEditTask(t) &&
                !recurringRuleId(t) && t.status !== 'cancelled'
              const row = (
                <TaskRow key={key} task={t} onSelect={onSelect}
                  owner={<>{t.bot && <BotIcon size={14} />}<span title={person(t)}>{person(t)}</span></>}>
                  {hint && <small className="task-next" data-tone={hint.tone} title={hint.text}>{hint.text}</small>}
                  <small className="task-meta">
                    {hostName && <HostLabel name={hostName(t.host ?? '')} />}
                    <span>
                      {[
                        parent && !depth && '#' + parent.id + ' ' + parent.title,
                        filter !== 'today' && t.planned && l('计划 ', 'Planned ') + t.planned,
                        (t.priority !== 2 || board) && 'P' + t.priority,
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
              const card = editable ? <div className="task-plannable" key={key}>
                {row}
                <PlanDay key={t.version} title={t.title} planned={t.planned} busy={!!busy}
                  save={day => onPlan(t, day)} />
              </div> : row
              if (!tree) return card
              return <div key={key} className="task-branch" style={{ paddingInlineStart: Math.min(depth, 5) * 14 }}>
                {expandable ? <Button size="sm" variant="ghost" aria-expanded={!collapsed.has(key)}
                  aria-label={(collapsed.has(key) ? l('展开', 'Expand') : l('收起', 'Collapse')) + ' ' + t.title}
                  onClick={() => toggle(key)}>
                  {collapsed.has(key) ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
                </Button> : <span />}
                {card}
              </div>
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
      data-attention={attentionFor(task)}
      onClick={() => onSelect(task.id, task.host ?? '')}>
      <span className="task-number" data-priority={task.priority}>#{task.id}</span>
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
