import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import {
  pendingDecisions,
  RPC_METHOD,
  type TaskCommand,
  type TaskRecord,
  type TaskStatus,
  type SessionRecord,
  type BotRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import {
  Button,
  Modal,
  DropdownMenu,
  type DropdownMenuItemSpec,
  MoreIcon,
  ArrowUpIcon,
  BotIcon,
  FolderIcon,
  ChevronDownIcon,
  Select,
  useI18n,
  LayersIcon,
  SearchIcon,
  SlidersIcon,
  TaskIcon,
  TaskListIcon,
  ClockIcon,
  CircleAlertIcon,
  CheckIcon,
  SplitRightIcon,
  ChevronRightIcon,
  PlusIcon
} from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import { lanes, taskView } from './task-view.js'
import './tasks.css'
const TaskReview = lazy(() => import('./TaskReview.js'))

interface Props {
  active: boolean
  request?: { id: number }
  sessions: readonly SessionRecord[]
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  openSession: (bot: string, id: string) => void
}
function date(value: number) {
  const d = new Date(value)
  return d.toLocaleString(undefined, {
    year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  })
}
function local(value?: number | null) {
  if (!value) return ''
  return new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
export function TaskEntry({ active, onSelect }: { active: boolean; onSelect: () => void }) {
  const { locale } = useI18n()
  return (
    <button
      type="button"
      className="task-entry"
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      <span className="task-emblem">
        <TaskIcon size={19} aria-hidden />
      </span>
      {locale === 'zh' ? '任务中心' : 'Tasks'}
      <ChevronRightIcon size={15} aria-hidden />
    </button>
  )
}

function DecisionPanel({ task, owner, busy, openSession, confirm }: {
  task: TaskRecord
  owner: string
  busy: boolean
  openSession: Props['openSession']
  confirm: (note: string, selections: number[]) => void
}) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const question = task.history.findLast(h => h.action === 'question')
  const session = question?.session
  const open = pendingDecisions(task)
  const choices = open.flatMap(d => d.choice ?? [])
  const [note, setNote] = useState('')
  const [selected, setSelected] = useState(() => choices.map(() => 0))
  const linked = session && task.linked?.includes(session)
  const ready = task.status === 'tracking' || task.status === 'failed'
  return (
    <section className="task-decision" tabIndex={-1}>
      <div className="task-bar">
        <strong>{owner} · {l('需要你确认', 'Needs your decision')}</strong>
        {question && <small>{date(question.time)}</small>}
        {session && <Button variant="ghost" size="sm" onClick={() => openSession(task.bot, session)}>
          {l('查看原对话', 'Open conversation')} <ChevronRightIcon size={13} />
        </Button>}
      </div>
      <p>{choices.length && task.pending !== question?.note
        ? l('剩余待决事项', 'Remaining decisions') : task.pending}</p>
      {choices.map((choice, index) => (
        <fieldset key={index}>
          <legend>{open[index]?.id} · {choice.question}</legend>
          {choice.options.map((option, n) => (
            <label key={n}>
              <input type="radio" name={'choice-' + index} checked={selected[index] === n}
                onChange={() => setSelected(previous => previous.map((v, i) => i === index ? n : v))} />
              {option}
              {n === 0 && <small>{l('推荐', 'Recommended')}</small>}
            </label>
          ))}
          {choice.reason && <small>{choice.reason}</small>}
        </fieldset>
      ))}
      <textarea rows={2} value={note} maxLength={4000} aria-label={l('方案决定', 'Decision')}
        placeholder={choices.length ? l('补充要求（可选）', 'Additional requirements (optional)') :
          l('写下你的决定或调整要求…', 'Enter your decision or adjustments…')}
        onChange={e => setNote(e.target.value)} />
      {task.status === 'failed' && <p role="alert">{task.runs.at(-1)?.error}</p>}
      <div className="task-bar">
        <small>{!linked ? l('请先关联原提问会话', 'Reconnect the original conversation') :
          !ready ? l('请等待原会话结束当前轮次或处理审批', 'Finish the current turn or approval first') :
          l(owner + ' 将在原会话继续，不代表验收或合入。', owner + ' will continue in the same chat. No acceptance or merge.')}</small>
        <Button size="sm" variant="primary" disabled={busy || !linked || !ready || (!choices.length && !note.trim())}
          onClick={() => confirm(note.trim(), selected)}>
          {l('确认方案并继续', 'Confirm & continue')}
        </Button>
      </div>
    </section>
  )
}

export function TaskCenter({ active, bots, projects, openSession, request, sessions }: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const labels: Record<TaskStatus, string> = {
    tracking: l('跟踪中', 'Tracking'),
    todo: l('待处理', 'To do'),
    queued: l('排队中', 'Queued'),
    running: l('执行中', 'Running'),
    waiting: l('等待输入', 'Waiting'),
    review: l('待验收', 'Review'),
    done: l('已完成', 'Done'),
    failed: l('失败', 'Failed'),
    cancelled: l('已取消', 'Cancelled')
  }
  const formId = useId()
  const body = useRef<HTMLDivElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [rows, setRows] = useState<TaskRecord[]>([])
  const [selected, select] = useState<number>()
  const [draft, edit] = useState<Partial<TaskRecord>>()
  const [query, search] = useState('')
  const [filter, setFilter] = useState('')
  const [bot, setBot] = useState('')
  const [project, setProject] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [board, setBoard] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  const [repeat, setRepeat] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [loadError, setLoadError] = useState('')
  const seq = useRef(0)
  async function refresh() {
    const n = ++seq.current
    const res = await client.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true, selected })
    if (n !== seq.current) return
    setLoadError(res.ok ? '' : res.error.message)
    if (res.ok) {
      setRows(res.value)
      setLoaded(true)
    }
  }
  useEffect(() => {
    if (!active) return
    void refresh()
    const timer = setInterval(() => void refresh(), 4000)
    return () => {
      clearInterval(timer)
      seq.current++
    }
  }, [active, selected])
  useEffect(() => {
    if (!request) return
    view(request.id)
  }, [request])
  const backBar = useRef<HTMLSpanElement>(null)
  const boardRoot = useRef<HTMLDivElement>(null)
  const origin = useRef<number | null>(null)
  const task = rows.find((t) => t.id === selected && t.history.length > 0)
  const editing = !!draft
  useEffect(() => {
    if (!active) return
    if (editing || selected !== undefined) {
      body.current?.scrollTo(0, 0)
      backBar.current?.querySelector('button')?.focus({ preventScroll: true })
    } else if (origin.current !== null) {
      boardRoot.current
        ?.querySelector<HTMLButtonElement>(`[data-task-id="${origin.current}"]`)
        ?.focus()
      origin.current = null
    }
  }, [active, editing, selected, task?.id])
  const editable =
    task && !task.archived && ['todo', 'tracking', 'failed', 'cancelled'].includes(task.status)
  function view(id?: number) {
    setScheduling(false)
    select(id)
    edit(undefined)
    setNote('')
    setError('')
  }
  async function send(action: TaskCommand['action'], extra: Partial<TaskCommand> = {}) {
    if (busy) return
    setBusy(true)
    setError('')
    const res = await client.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
      action,
      id: task?.id,
      version: task?.version,
      ...extra
    })
    if (res.ok) {
      await refresh()
      if (action !== 'answer') view(action === 'delete' ? undefined : res.value.id)
    } else {
      setError(res.error.message)
      if (action === 'answer') await refresh()
    }
    setBusy(false)
  }
  const { views, visible, progress } = taskView(rows, query, project, bot, filter)
  const attentionLabel = l('需处理', 'Needs attention')
  const shortcuts = [
    ['', l('全部', 'All'), views.all.length],
    ['attention', attentionLabel, views.attention.length],
    ['advancing', l('推进中', 'In progress'), views.advancing.length],
    ['completed', l('已完成', 'Completed'), views.completed.length],
    ['scheduled', l('定时', 'Scheduled'), views.scheduled.length],
    ['archive', l('归档', 'Archived'), views.archive.length]
  ] as const
  function resetFilters() {
    search('')
    setBot('')
    setProject('')
    setFilter('')
  }
  function childProgress(id: number) {
    const count = progress.get(id)
    return (
      count && (
        <span className="task-progress">
          {l('子任务', 'Subtasks')} {count.done}/{count.total}
          <progress
            aria-label={l('已完成子任务', 'Completed subtasks')}
            value={count.done}
            max={count.total}
          />
        </span>
      )
    )
  }
  function status(t: TaskRecord) {
    return (
      <span className="task-status" data-status={t.pending ? 'waiting' : t.status}>
        {t.pending ? l('待决策', 'Decision needed') : t.discussion ? l('讨论中', 'Discussing') : labels[t.status]}
      </span>
    )
  }
  const botOptions = bots.map((b) => ({ value: b.botId, label: b.name }))
  const projectOptions = projects.map((p) => ({ value: p.workspaceId, label: p.name }))
  const person = (t: TaskRecord) =>
    bots.find((b) => b.botId === t.bot)?.name || t.bot || l('未分配', 'Unassigned')
  const groups: [string, TaskStatus[], typeof ClockIcon][] = board
    ? [
        [l('待启动', 'Pending'), lanes.pending, ClockIcon],
        [attentionLabel, lanes.attention, CircleAlertIcon],
        [l('推进中', 'In progress'), lanes.active, LayersIcon],
        [l('已结束', 'Closed'), lanes.closed, CheckIcon]
      ]
    : [[l('任务列表', 'Task list'), Object.keys(labels) as TaskStatus[], TaskListIcon]]
  const pendingQuestion = task?.pending && !task.archived
    ? task.history.findLast(h => h.action === 'question')
    : undefined
  const questionNotes = new Set(task?.history.filter(h => h.action === 'question').map(h => h.note))
  const lastRun = task?.runs.at(-1)
  const hasReview =
    task &&
    (task.status === 'review' || task.delivery || (task.status === 'done' && lastRun?.session))
  const past = task?.history.some((h) => h.deliveryVersion)
  const children = rows.filter((t) => t.parent === selected)
  const action = (
    key: TaskCommand['action'],
    label: string,
    primary = false,
    needsNote = false
  ) => (
    <Button
      size="sm"
      variant={primary ? 'primary' : 'secondary'}
      disabled={busy || (needsNote && !note.trim())}
      onClick={() => void send(key, needsNote ? { note } : {})}
    >
      {label}
    </Button>
  )
  const shortcutIndex = shortcuts.findIndex(([key]) => key === filter)
  const filtered = project || bot || shortcutIndex < 0
  const title = l('任务中心', 'Tasks')
  const canEdit = editable && !task.schedule && !task.pending && !task.discussion
  const canSchedule =
    canEdit && task.status !== 'tracking' && task.bot && !task.parent && !children.length
  const menu: DropdownMenuItemSpec[] = []
  if (task) {
    if (canEdit) {
      menu.push({ id: 'edit', label: l('编辑任务', 'Edit task'), onSelect: () => edit(task) })
      if (task.bot && task.status !== 'tracking')
        menu.push(
          children.length
            ? {
                id: 'start',
                label: l('仅启动父任务', 'Start parent only'),
                onSelect: () => void send('start')
              }
            : { id: 'plan', label: l('仅拆分', 'Plan only'), onSelect: () => void send('plan') }
        )
    }
    menu.push({
      id: 'copy',
      label: l('复制为新任务', 'Duplicate'),
      onSelect: () => edit({ ...task, id: undefined, version: undefined, parent: null })
    })
    if (task.schedule)
      menu.push({
        id: 'unschedule',
        label: l('取消定时', 'Remove schedule'),
        onSelect: () => void send('unschedule')
      })
    if (task.archived)
      menu.push({
        id: 'restore',
        label: l('恢复', 'Restore'),
        onSelect: () => void send('restore')
      })
    else {
      if (!task.schedule && !['running', 'waiting', 'queued'].includes(task.status))
        menu.push({
          id: 'archive',
          label: l('归档', 'Archive'),
          onSelect: () => void send('archive')
        })
      if (!['running', 'waiting', 'cancelled', 'done'].includes(task.status))
        menu.push({
          id: 'cancel',
          danger: true,
          label: l('取消任务', 'Cancel task'),
          onSelect: () => void send('cancel')
        })
    }
  }
  const draftTitle = draft?.id
    ? l('编辑任务', 'Edit task')
    : draft?.parent
      ? l('添加子任务', 'New subtask')
      : l('新建任务', 'New task')
  const events: Record<string, string> = {
    track: l('从讨论转为任务', 'tracked the conversation'),
    link: l('关联了会话', 'linked a conversation'),
    unlink: l('解除了关联', 'unlinked a conversation'),
    stage: l('更新了阶段', 'changed stage'),
    progress: l('更新了进展', 'reported progress'),
    answer: l('确认了方案并请求继续', 'confirmed a decision and requested continuation'),
    decision: l('记录了决策', 'recorded a decision'),
    execution: l('记录了执行过程', 'recorded work'),
    question: l('提出了待决事项', 'asked for a decision'),
    discuss: l('取消了本次等待，回到会话讨论', 'dismissed the wait to discuss in chat'),
    revised: l('调整了方案', 'revised a proposal'),
    resolved: l('在原会话确认了方案', 'recorded a chat decision'),
    deliverable: l('提交了交付物', 'provided a deliverable'),
    create: l('创建了任务', 'created the task'),
    edit: l('修改了任务', 'edited the task'),
    start: l('启动了任务', 'started the task'),
    plan: l('请求拆分任务', 'requested a plan'),
    workflow: l('启动了任务组', 'started the workflow'),
    comment: l('添加了评论', 'commented'),
    acceptMerge: l('通过验收并合入 main', 'approved and merged into main'),
    accept: l('通过了验收', 'approved the task'),
    submit: l('提交了验收', 'submitted for review'),
    reject: l('要求修改', 'requested changes'),
    archive: l('归档了任务', 'archived the task'),
    restore: l('恢复了任务', 'restored the task'),
    cancel: l('取消了任务', 'cancelled the task'),
    schedule: l('设置了定时', 'scheduled the task'),
    unschedule: l('取消了定时', 'removed the schedule'),
    session: l('开启了会话', 'opened a session'),
    trigger: l('触发了定时任务', 'triggered a run'),
    running: l('开始执行', 'started working'),
    waiting: l('正在等待输入', 'needs input'),
    review: l('提交了验收', 'submitted for review'),
    failed: l('执行失败', 'failed'),
    done: l('完成了任务', 'completed the task'),
    queued: l('加入了队列', 'queued the task'),
    cancelled: l('取消了执行', 'cancelled the run')
  }
  return (
    <section
      hidden={!active}
      aria-label={title}
      className={
        draft || task ? 'hb-tasks task-page task-inspector' : 'hb-tasks task-page task-overview'
      }
    >
      <header className="task-page-header">
        {draft || task ? (
          <span className="task-title" ref={backBar}>
            <Button
              variant="ghost"
              size="sm"
              title={l('返回', 'Back')}
              aria-label={l('返回', 'Back')}
              disabled={busy}
              onClick={() => view(draft ? selected : undefined)}
            >
              <ChevronRightIcon size={16} style={{ transform: 'rotate(180deg)' }} />
            </Button>
            <span className="task-path">{title} /</span>
            {draft ? draftTitle : '#' + task?.id}
            {!draft && (
              <DropdownMenu
                items={menu}
                trigger={
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={l('更多操作', 'More actions')}
                    title={l('更多操作', 'More actions')}
                  >
                    <MoreIcon size={18} />
                  </Button>
                }
              />
            )}
          </span>
        ) : (
          <div
            className="task-shortcuts"
            role="group"
            aria-label={l('快速筛选', 'Quick filters')}
          >
            {shortcuts.map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label} <span>{count}</span>
              </button>
            ))}
          </div>
        )}
      </header>
      <div className="task-page-body" ref={body}>
        {loadError && <div role="alert">{loadError}</div>}
        {error && !scheduling && (!pendingQuestion || draft) && <div role="alert">{error}</div>}
        {draft ? (
          <form
            id={formId}
            className="task-grid"
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const value = (k: string) => String(data.get(k) ?? '').trim()
              void send(draft.id ? 'edit' : 'create', {
                id: draft.id,
                version: draft.version,
                fields: {
                  title: value('title'),
                  description: value('description'),
                  acceptance: value('acceptance'),
                  bot: draft.bot ?? '',
                  project: draft.project ?? '',
                  priority: draft.priority ?? 2,
                  tags: value('tags')
                    .split(/[,，]/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                  due: value('due') ? Date.parse(value('due')) : null,
                  parent: draft.parent ?? null,
                  depends: data.getAll('depends').map(Number)
                }
              })
            }}
          >
            <div className="task-writing">
              <label>
                {l('任务标题', 'Title')}
                <input
                  placeholder={l('要完成什么？', 'What needs to be done?')}
                  name="title"
                  required
                  maxLength={160}
                  defaultValue={draft.title}
                />
              </label>
              <label>
                {l('需求描述', 'Description')}
                <textarea
                  rows={5}
                  placeholder={l('写下目标和背景…', 'Describe the goal…')}
                  name="description"
                  defaultValue={draft.description}
                />
              </label>
              <label>
                {l('验收标准', 'Acceptance criteria')}
                <textarea
                  rows={4}
                  placeholder={l('每行一条验收标准…', 'One criterion per line…')}
                  name="acceptance"
                  defaultValue={draft.acceptance}
                />
              </label>
              <details className="task-deps">
                <summary>
                  <ChevronDownIcon size={14} />
                  {l('前置任务', 'Dependencies')} · {draft.depends?.length ?? 0}
                </summary>
                {!rows.some((t) => t.id !== draft.id) && (
                  <small>{l('暂无其他任务', 'No other tasks')}</small>
                )}
                {rows
                  .filter((t) => t.id !== draft.id)
                  .map((t) => (
                    <label key={t.id}>
                      <input
                        aria-label={t.title}
                        type="checkbox"
                        name="depends"
                        value={t.id}
                        checked={draft.depends?.includes(t.id) ?? false}
                        onChange={(e) =>
                          edit({
                            ...draft,
                            depends: e.target.checked
                              ? [...(draft.depends ?? []), t.id]
                              : draft.depends?.filter((id) => id !== t.id)
                          })
                        }
                      />{' '}
                      #{t.id} {t.title}
                    </label>
                  ))}
              </details>
            </div>
            <div className="task-fields">
              <label>
                {l('负责人', 'Owner')}
                <Select
                  disabled={!!draft.id && !!draft.linked?.length}
                  value={draft.bot || '-'}
                  options={[{ value: '-', label: l('未分配', 'Unassigned') }, ...botOptions]}
                  onValueChange={(v) => edit({ ...draft, bot: v === '-' ? '' : v })}
                />
              </label>
              <label>
                {l('项目', 'Project')}
                <Select
                  value={draft.project || '-'}
                  options={[{ value: '-', label: l('无项目', 'None') }, ...projectOptions]}
                  onValueChange={(v) => edit({ ...draft, project: v === '-' ? '' : v })}
                />
              </label>
              <label>
                {l('优先级', 'Priority')}
                <Select
                  value={String(draft.priority ?? 2)}
                  options={[0, 1, 2, 3].map((n) => ({ value: String(n), label: 'P' + n }))}
                  onValueChange={(v) => edit({ ...draft, priority: Number(v) })}
                />
              </label>
              <label>
                {l('截止时间', 'Due')}
                <input name="due" type="datetime-local" defaultValue={local(draft.due)} />
              </label>
              <label>
                {l('标签，逗号分隔', 'Tags, comma separated')}
                <input name="tags" defaultValue={draft.tags?.join(', ')} />
              </label>
              <label>
                {l('父任务', 'Parent')}
                <Select
                  value={String(draft.parent ?? '-')}
                  options={[
                    { value: '-', label: '—' },
                    ...rows
                      .filter((t) => t.id !== draft.id)
                      .map((t) => ({ value: String(t.id), label: '#' + t.id + ' ' + t.title }))
                  ]}
                  onValueChange={(v) => edit({ ...draft, parent: v === '-' ? null : Number(v) })}
                />
              </label>
            </div>
          </form>
        ) : task ? (
          <article key={task.id} className="task-detail">
            <div className="task-heading">
              <h2>{task.title}</h2>
              {canEdit &&
                task.status !== 'tracking' &&
                task.bot &&
                (children.length
                  ? action('workflow', l('启动任务组', 'Start workflow'), true)
                  : action('start', l('交给 Bot', 'Start'), true))}
              {task.status === 'waiting' && lastRun?.session && (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    openSession(lastRun.bot, lastRun.session!)
                  }}
                >
                  {l('前往对话补充输入', 'Continue in chat')}
                </Button>
              )}
            </div>
            <dl className="task-fields">
              <dt>{l('状态', 'Status')}</dt>
              <dd>
                {pendingQuestion ? (
                  <Button size="sm" variant="ghost" onClick={() =>
                    body.current?.querySelector<HTMLElement>('.task-decision')?.focus()
                  }>
                    {status(task)} <ChevronDownIcon size={12} />
                  </Button>
                ) : status(task)}
                {task.archived && l('已归档', 'Archived')}
              </dd>
              {task.stage && (
                <>
                  <dt>{l('阶段', 'Stage')}</dt>
                  <dd>{task.stage}</dd>
                </>
              )}
              <dt>{l('优先级', 'Priority')}</dt>
              <dd>P{task.priority}</dd>
              <dt>{l('负责人', 'Owner')}</dt>
              <dd>
                <BotIcon size={14} />
                {person(task)}
              </dd>
              <dt>{l('项目', 'Project')}</dt>
              <dd>
                <FolderIcon size={14} />
                {projects.find((p) => p.workspaceId === task.project)?.name ?? l('无项目', 'None')}
              </dd>
              <dt>{l('截止时间', 'Due')}</dt>
              <dd>{task.due ? date(task.due) : '—'}</dd>
              {(task.schedule || canSchedule) && (
                <>
                  <dt>{l('定时', 'Schedule')}</dt>
                  <dd>
                    {task.schedule ? (
                      <span>
                        {date(task.schedule.at)}
                        {task.schedule.minutes && (
                          <small>
                            {' '}
                            · {l('每', 'Every ')}
                            {task.schedule.minutes}
                            {l(' 分钟', ' min')}
                          </small>
                        )}
                      </span>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={l('设置定时', 'Schedule')}
                        onClick={() => {
                          setRepeat(false)
                          setError('')
                          setScheduling(true)
                        }}
                      >
                        <ClockIcon size={14} />
                        {l('未设置', 'Not set')}
                        <ChevronDownIcon size={12} />
                      </Button>
                    )}
                  </dd>
                </>
              )}
              {!!task.tags.length && (
                <>
                  <dt>{l('标签', 'Tags')}</dt>
                  <dd>{task.tags.join(' · ')}</dd>
                </>
              )}
            </dl>
            <div className="task-writing">
              {task.source && <small>{task.source}</small>}
              {task.description && <p>{task.description}</p>}
              {(hasReview || past) && (
                <Suspense fallback={null}>
                  <TaskReview
                    key={task.id + '-' + task.version}
                    task={task}
                    active={active}
                    busy={busy}
                    approve={(merge, commit) =>
                      void send(merge ? 'acceptMerge' : 'accept', { commit })
                    }
                  />
                </Suspense>
              )}
              {task.acceptance && !hasReview && (
                <section>
                  <h3>{l('验收标准', 'Acceptance criteria')}</h3>
                  <ul>
                    {task.acceptance
                      .split(/\r?\n/)
                      .filter((line) => line.trim())
                      .map((line, i) => (
                        <li key={i}>{line.replace(/^\s*[-*•]\s+/, '')}</li>
                      ))}
                  </ul>
                </section>
              )}
              <div className="task-links">
                {task.parent && (
                  <Button variant="ghost" size="sm" onClick={() => view(task.parent!)}>
                    {l('父任务', 'Parent')} #{task.parent}
                  </Button>
                )}
                {task.depends.map((id) => {
                  const dependency = rows.find((t) => t.id === id)
                  return (
                    <Button
                      variant="ghost"
                      size="sm"
                      key={id}
                      disabled={!dependency}
                      onClick={() => view(id)}
                    >
                      {l('依赖', 'Requires')} #{id} {dependency && labels[dependency.status]}
                    </Button>
                  )
                })}
                {childProgress(task.id)}
                {children.map((t) => (
                  <Button variant="ghost" size="sm" key={t.id} onClick={() => view(t.id)}>
                    ↳ #{t.id} {t.title} · {labels[t.status]}
                  </Button>
                ))}
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => edit({ parent: task.id, project: task.project, bot: task.bot })}
                  >
                    <PlusIcon size={14} />
                    {l('添加子任务', 'Add subtask')}
                  </Button>
                )}
              </div>
              {!!task.runs.length && (
                <details open={!hasReview && !task.pending && !task.history.some(h => h.action === 'answer')}>
                  <summary>
                    {l('执行记录', 'Run history')} · {task.runs.length}
                  </summary>
                  {task.runs
                    .slice()
                    .reverse()
                    .map((r, i) => (
                      <section key={r.start}>
                        <div className="task-bar">
                          <strong>
                            {r.kind === 'plan' ? l('拆分', 'Plan') : l('执行', 'Run')}{' '}
                            {task.runs.length - i}
                          </strong>
                          <small>
                            {date(r.start)}{' '}
                            {r.end && ' · ' + Math.round((r.end - r.start) / 1000) + ' s'}
                          </small>
                          {r.session && (
                            <Button
                              size="sm"
                              onClick={() => {
                                openSession(r.bot, r.session!)
                              }}
                            >
                              {l('查看对话', 'Open chat')}
                            </Button>
                          )}
                        </div>
                        {r.error && <p role="alert">{r.error}</p>}
                        {r.result && <p>{r.result}</p>}
                      </section>
                    ))}
                </details>
              )}
              {!!task.history.length && (
                <section className="task-history">
                  <h3>{l('任务动态', 'Activity')}</h3>
                  {pendingQuestion && error && <p role="alert">{error}</p>}
                  {pendingQuestion && (
                    <DecisionPanel key={task.id + '-' + JSON.stringify(task.openDecisions ?? task.history.indexOf(pendingQuestion))}
                      task={task} owner={person(task)} busy={busy} openSession={openSession}
                      confirm={(note, selections) => void send('answer', { note, selections })} />
                  )}
                  {task.history
                    .map((h, index) => ({ h, index }))
                    .filter(({ h }) => h !== pendingQuestion &&
                      !(h.action === 'tracking' && h.note && questionNotes.has(h.note)))
                    .reverse()
                    .map(({ h, index }) => (
                      <div className="task-event" key={index}>
                        <div>
                          <strong>
                            {h.author === 'user'
                              ? l('你', 'You')
                              : h.author === 'system'
                                ? l('系统', 'System')
                                : (bots.find((b) => b.botId === h.author)?.name ?? h.author)}
                          </strong>{' '}
                          {events[h.action] ??
                            labels[h.action as TaskStatus] ??
                            l('更新了任务', 'updated the task')}
                        </div>
                        {h.decisions && <small>{h.decisions.join(' · ')}</small>}
                        <small>{date(h.time)}</small>
                        {[h.session, h.worker].map((id) => {
                          if (!id) return null
                          const source = sessions.find((s) => s.sessionId === id)
                          return (
                            <Button
                              size="sm"
                              variant="ghost"
                              key={id}
                              disabled={!source}
                              title={id}
                              onClick={() => {
                                openSession(source?.botId || '', id)
                              }}
                            >
                              {id === h.worker ? 'Worker' : l('会话', 'Chat')} ·{' '}
                              {source?.title || id}
                            </Button>
                          )
                        })}
                        {h.note &&
                          h.action !== 'session' &&
                          !(h.action === 'submit' && task.delivery) && <p>{h.note}</p>}
                      </div>
                    ))}
                </section>
              )}
              {!task.archived && (
                <div className="task-comment">
                  <textarea
                    rows={1}
                    aria-label={l('备注', 'Note')}
                    placeholder={
                      task.status === 'review'
                        ? l('填写打回原因或评论…', 'Reason for changes or comment…')
                        : l('添加评论…', 'Add a comment…')
                    }
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                  {task.status === 'review' &&
                    action('reject', l('打回修改', 'Request changes'), false, true)}
                  {canEdit && action('submit', l('提交验收', 'Submit for review'), false, true)}
                  <Button
                    size="sm"
                    variant={note.trim() ? 'primary' : 'ghost'}
                    disabled={busy || !note.trim()}
                    title={l('评论', 'Comment')}
                    aria-label={l('评论', 'Comment')}
                    onClick={() => void send('comment', { note })}
                  >
                    <ArrowUpIcon size={15} />
                  </Button>
                </div>
              )}
            </div>
            {canSchedule && (
              <Modal
                open={active && scheduling}
                className="hb-tasks task-schedule"
                size="sm"
                title={l('设置定时', 'Schedule task')}
                onClose={() => {
                  if (!busy) {
                    setScheduling(false)
                    setError('')
                  }
                }}
                onSubmit={(e) => {
                  e.preventDefault()
                  const data = new FormData(e.currentTarget)
                  void send('schedule', {
                    at: Date.parse(String(data.get('at'))),
                    minutes: repeat ? Number(data.get('minutes')) : undefined
                  })
                }}
                footer={
                  <Button variant="primary" type="submit" disabled={busy}>
                    {l('设置定时', 'Schedule')}
                  </Button>
                }
              >
                <label>
                  {l('开始时间', 'Start')}
                  <input type="datetime-local" required name="at" />
                </label>
                <label>
                  {l('重复', 'Repeat')}
                  <Select
                    value={repeat ? 'repeat' : 'once'}
                    onValueChange={(v) => setRepeat(v === 'repeat')}
                    options={[
                      { value: 'once', label: l('仅一次', 'Once') },
                      { value: 'repeat', label: l('按间隔重复', 'At intervals') }
                    ]}
                  />
                </label>
                {repeat && (
                  <label>
                    {l('间隔分钟', 'Minutes between runs')}
                    <input
                      type="number"
                      min="1"
                      max="525600"
                      defaultValue={60}
                      required
                      name="minutes"
                    />
                  </label>
                )}
                {error && <div role="alert">{error}</div>}
              </Modal>
            )}
          </article>
        ) : (
          <>
            <div className="task-tools">
              <div className="task-search">
                <SearchIcon size={17} aria-hidden />{' '}
                <input
                  type="search"
                  aria-label={l('搜索', 'Search')}
                  placeholder={l('搜索编号、标题、标签', 'Search tasks')}
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </div>
              <div className="task-actions">
                <Button
                  variant="ghost"
                  aria-expanded={filtersOpen}
                  aria-label={l('筛选', 'Filters')}
                  title={l('筛选', 'Filters')}
                  onClick={() => setFiltersOpen(!filtersOpen)}
                  data-active={!!filtered || filtersOpen}
                >
                  <SlidersIcon size={17} aria-hidden />
                  {filtered && <span className="task-filter-dot" />}
                </Button>
                <Button
                  variant="ghost"
                  aria-label={board ? l('列表', 'List') : l('看板', 'Board')}
                  title={board ? l('列表', 'List') : l('看板', 'Board')}
                  onClick={() => setBoard(!board)}
                >
                  {board ? (
                    <TaskListIcon size={18} aria-hidden />
                  ) : (
                    <SplitRightIcon size={17} aria-hidden />
                  )}
                </Button>
                <Button
                  variant="primary"
                  aria-label={l('新建任务', 'New task')}
                  title={l('新建任务', 'New task')}
                  onClick={() => edit({ project, bot })}
                >
                  <PlusIcon size={17} aria-hidden />
                </Button>
              </div>
            </div>
            {filtersOpen && (
              <div className="task-filters">
                <Select
                  ariaLabel={l('项目', 'Project')}
                  value={project || '-'}
                  options={[
                    { value: '-', label: l('所有项目', 'All projects') },
                    ...projectOptions
                  ]}
                  onValueChange={(v) => setProject(v === '-' ? '' : v)}
                />
                <Select
                  ariaLabel={l('负责人', 'Owner')}
                  value={bot || '-'}
                  options={[{ value: '-', label: l('所有负责人', 'All owners') }, ...botOptions]}
                  onValueChange={(v) => setBot(v === '-' ? '' : v)}
                />
                <Select
                  ariaLabel={l('按状态查看', 'View by status')}
                  value={filter || '-'}
                  options={[
                    { value: '-', label: l('全部状态', 'All statuses') },
                    ...shortcuts.slice(1).map(([value, label]) => ({ value, label })),
                    ...Object.entries(labels)
                      .filter(([value]) => value !== 'done')
                      .map(([value, label]) => ({ value, label }))
                  ]}
                  onValueChange={(v) => setFilter(v === '-' ? '' : v)}
                />
                <Button variant="ghost" onClick={resetFilters}>
                  {l('清除筛选', 'Clear filters')}
                </Button>
              </div>
            )}
            {!loaded ? (
              !loadError && <p role="status">{l('正在加载任务…', 'Loading tasks…')}</p>
            ) : !visible.length ? (
              <div className="task-empty">
                <LayersIcon size={30} aria-hidden />
                <strong>
                  {rows.length
                    ? l('没有符合条件的任务', 'No matching tasks')
                    : l('还没有任务', 'No tasks yet')}
                </strong>
                {rows.length ? (
                  <Button onClick={resetFilters}>{l('清除筛选', 'Clear filters')}</Button>
                ) : (
                  <span>
                    {l(
                      '点击右上角的「＋」，写下目标并分配给 Bot。',
                      'Use + to set a goal and assign a bot.'
                    )}
                  </span>
                )}
              </div>
            ) : (
              <div ref={boardRoot} className="task-board" data-list={!board}>
                {groups.map(([name, states, LaneIcon]) => {
                  const items = visible.filter((t) =>
                    board && t.pending ? states === lanes.attention : states.includes(t.status)
                  )
                  if (!items.length && filter) return null
                  return (
                    <section
                      key={name}
                      data-lane={board ? states[0] : 'list'}
                      data-empty={!items.length}
                    >
                      <h3>
                        <span>
                          <LaneIcon size={18} strokeWidth={2.4} aria-hidden />
                        </span>
                        {name} <b>{items.length}</b>
                      </h3>
                      {!items.length && (
                        <div className="task-blank">{l('暂无任务', 'No tasks')}</div>
                      )}
                      {items.map((t) => (
                        <button
                          type="button"
                          className="task-card"
                          data-task-id={t.id}
                          key={t.id}
                          onClick={() => {
                            origin.current = t.id
                            view(t.id)
                          }}
                        >
                          <span className="task-number">#{t.id}</span>
                          <span className="task-copy">
                            <b title={t.title}>{t.title}</b>
                            <small className="task-meta">
                              <span>
                                {[
                                  'P' + t.priority,
                                  projects.find((p) => p.workspaceId === t.project)?.name,
                                  ...t.tags,
                                  t.schedule && ((t.schedule.minutes ? '↻' : l('定时', 'Scheduled')) + ' ' + date(t.schedule.at)),
                                  t.due && (l('截止', 'Due') + ' ' + date(t.due))
                                ].filter(Boolean).join(' · ')}
                              </span>
                              {(t.pending || t.discussion || t.stage) && (
                                <span title={t.pending || t.discussion || t.stage} className={t.pending ? 'task-question' : ''}>
                                  {t.pending || t.discussion || t.stage}
                                </span>
                              )}
                            </small>
                            {childProgress(t.id)}
                          </span>
                          <span className="task-owner">
                            <BotIcon size={14} />
                            {person(t)}
                          </span>
                          {status(t)}
                          <ChevronRightIcon size={15} aria-hidden />
                        </button>
                      ))}
                    </section>
                  )
                })}
              </div>
            )}
          </>
        )}
      </div>
      {draft && (
        <footer className="task-page-footer">
          <Button variant="ghost" disabled={busy} onClick={() => view(selected)}>
            {l('取消', 'Cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            {draft.id ? l('保存更改', 'Save changes') : l('创建任务', 'Create task')}
          </Button>
        </footer>
      )}
    </section>
  )
}
