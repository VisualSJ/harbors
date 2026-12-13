import { useEffect, useId, useRef, useState } from 'react'
import {
  RPC_METHOD,
  type TaskCommand,
  type TaskRecord,
  type TaskStatus,
  type BotRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import {
  Button,
  Modal,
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

interface Props {
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  openSession: (bot: string, id: string) => void
}
const date = (value: number) => new Date(value).toLocaleString()
function local(value?: number | null) {
  if (!value) return ''
  return new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}
export function TaskCenter({ bots, projects, openSession }: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const labels: Record<TaskStatus, string> = {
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
  const entry = useRef<HTMLButtonElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<TaskRecord[]>([])
  const [selected, select] = useState<number>()
  const [draft, edit] = useState<Partial<TaskRecord>>()
  const [query, search] = useState('')
  const [filter, setFilter] = useState('')
  const [bot, setBot] = useState('')
  const [project, setProject] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [board, setBoard] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [loadError, setLoadError] = useState('')
  const seq = useRef(0)
  async function refresh() {
    const n = ++seq.current
    const res = await client.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
    if (n !== seq.current) return
    setLoadError(res.ok ? '' : res.error.message)
    if (res.ok) {
      setRows(res.value)
      setLoaded(true)
    }
  }
  useEffect(() => {
    if (!open) return
    void refresh()
    const timer = setInterval(() => void refresh(), 4000)
    return () => {
      clearInterval(timer)
      seq.current++
    }
  }, [open])
  const backBar = useRef<HTMLDivElement>(null)
  const boardRoot = useRef<HTMLDivElement>(null)
  const origin = useRef<number | null>(null)
  const task = rows.find((t) => t.id === selected)
  const editing = !!draft
  useEffect(() => {
    if (!open) {
      origin.current = null
    } else if (editing || selected !== undefined) {
      backBar.current?.scrollIntoView({ block: 'start' })
      backBar.current?.querySelector('button')?.focus({ preventScroll: true })
    } else if (origin.current !== null) {
      boardRoot.current
        ?.querySelector<HTMLButtonElement>(`[data-task-id="${origin.current}"]`)
        ?.focus()
      origin.current = null
    }
  }, [open, editing, selected])
  const editable = task && !task.archived && ['todo', 'failed', 'cancelled'].includes(task.status)
  function view(id?: number) {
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
      view(action === 'delete' ? undefined : res.value.id)
    } else setError(res.error.message)
    setBusy(false)
  }
  const { views, visible, progress } = taskView(rows, query, project, bot, filter)
  const attentionLabel = l('需处理', 'Needs attention')
  const shortcuts = [
    ['', l('全部', 'All'), views.all.length],
    ['attention', attentionLabel, views.attention.length],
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
      <span className="task-status" data-status={t.status}>
        {labels[t.status]}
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
        [labels.running, lanes.active, LayersIcon],
        [l('已结束', 'Closed'), lanes.closed, CheckIcon]
      ]
    : [[l('任务列表', 'Task list'), Object.keys(labels) as TaskStatus[], TaskListIcon]]
  const lastRun = task?.runs.at(-1)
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
  return (
    <>
      <button
        className="task-entry"
        ref={entry}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setLoaded(false)
          setOpen(true)
        }}
      >
        <span className="task-emblem">
          <TaskIcon size={19} aria-hidden />
        </span>
        {title}
        <ChevronRightIcon size={15} aria-hidden />
      </button>
      <Modal
        open={open}
        size="lg"
        title={
          <span className="task-title">
            <span className="task-emblem">
              <TaskIcon size={18} aria-hidden />
            </span>
            {title}
          </span>
        }
        footer={draft && (
          <Button variant="primary" type="submit" form={formId} disabled={busy}>
            {l('保存任务', 'Save task')}
          </Button>
        )}
        className={draft || task ? 'hb-tasks task-inspector' : 'hb-tasks'}
        onClose={() => {
          if (!busy) {
            setOpen(false)
            view()
            requestAnimationFrame(() => entry.current?.focus())
          }
        }}
      >
        {loadError && <div role="alert">{loadError}</div>}
        {error && <div role="alert">{error}</div>}
        {(draft || task) && (
          <div ref={backBar} className="task-bar task-back">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => view(draft ? selected : undefined)}
            >
              ← {l('返回', 'Back')}
            </Button>
          </div>
        )}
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
            <label className="wide">
              {l('任务标题', 'Title')}
              <input name="title" required maxLength={160} defaultValue={draft.title} />
            </label>
            <label>
              {l('负责人', 'Owner')}
              <Select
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
              {l('需求描述', 'Description')}
              <textarea rows={4} name="description" defaultValue={draft.description} />
            </label>
            <label>
              {l('验收标准', 'Acceptance criteria')}
              <textarea rows={4} name="acceptance" defaultValue={draft.acceptance} />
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
            <details className="wide">
              <summary>
                {l('前置任务', 'Dependencies')} · {draft.depends?.length ?? 0}
              </summary>
              {rows
                .filter((t) => t.id !== draft.id)
                .map((t) => (
                  <div key={t.id}>
                    <input
                      aria-label={t.title}
                      type="checkbox"
                      name="depends"
                      value={t.id}
                      defaultChecked={draft.depends?.includes(t.id)}
                    />{' '}
                    #{t.id} {t.title}
                  </div>
                ))}
            </details>
          </form>
        ) : task ? (
          <article key={task.id}>
            <small>
              {status(task)} · #{task.id} · P{task.priority} ·{' '}
              {[
                person(task),
                projects.find((p) => p.workspaceId === task.project)?.name,
                task.due && date(task.due)
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
            <h2>{task.title}</h2>
            {childProgress(task.id)}
            {task.status === 'waiting' && lastRun?.session && (
              <Button
                variant="primary"
                onClick={() => {
                  view()
                  setOpen(false)
                  openSession(lastRun.bot, lastRun.session!)
                }}
              >
                {l('前往对话补充输入', 'Continue in chat')}
              </Button>
            )}
            {task.source && <small>{task.source}</small>}
            <p>{task.description}</p>
            {task.acceptance && (
              <>
                <strong>{l('验收标准', 'Acceptance criteria')}</strong>
                <p>{task.acceptance}</p>
              </>
            )}
            <div className="task-bar">
              {task.parent && (
                <Button size="sm" onClick={() => view(task.parent!)}>
                  {l('父任务', 'Parent')} #{task.parent}
                </Button>
              )}
              {task.depends.map((id) => (
                <Button size="sm" key={id} onClick={() => view(id)}>
                  {l('依赖', 'Requires')} #{id} · {labels[rows.find((t) => t.id === id)!.status]}
                </Button>
              ))}
              {children.map((t) => (
                <Button size="sm" key={t.id} onClick={() => view(t.id)}>
                  ↳ #{t.id} {t.title} · {labels[t.status]}
                </Button>
              ))}
            </div>
            <div className="task-bar">
              {editable && !task.schedule && (
                <>
                  {task.bot &&
                    children.length > 0 &&
                    action('workflow', l('启动任务组', 'Start workflow'), true)}
                  {task.bot &&
                    action(
                      'start',
                      children.length
                        ? l('仅启动父任务', 'Start parent only')
                        : l('交给 Bot', 'Start'),
                      !children.length
                    )}
                  {task.bot && !children.length && action('plan', l('仅拆分', 'Plan only'))}
                  <Button size="sm" onClick={() => edit(task)}>
                    {l('编辑', 'Edit')}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => edit({ parent: task.id, project: task.project, bot: task.bot })}
                  >
                    {l('添加子任务', 'Add subtask')}
                  </Button>
                </>
              )}
              {task.status === 'review' &&
                !task.archived &&
                action('accept', l('验收通过', 'Accept'), true)}
              {task.schedule && action('unschedule', l('取消定时', 'Unschedule'))}
              {!task.archived &&
                !['running', 'waiting', 'cancelled', 'done'].includes(task.status) &&
                action('cancel', l('取消任务', 'Cancel task'))}
              {task.archived
                ? action('restore', l('恢复', 'Restore'))
                : !task.schedule &&
                  !['running', 'waiting', 'queued'].includes(task.status) &&
                  action('archive', l('归档', 'Archive'))}
              <Button
                size="sm"
                onClick={() => edit({ ...task, id: undefined, version: undefined, parent: null })}
              >
                {l('复制为新任务', 'Duplicate')}
              </Button>
            </div>
            {task.schedule ? (
              <p>
                {date(task.schedule.at)}{' '}
                {task.schedule.minutes && ' / ' + task.schedule.minutes + ' min'}
              </p>
            ) : (
              editable &&
              task.bot &&
              !children.length &&
              !task.parent && (
                <details>
                  <summary>{l('定时与周期任务', 'Schedule')}</summary>
                  <form
                    className="task-bar"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const data = new FormData(e.currentTarget)
                      void send('schedule', {
                        at: Date.parse(String(data.get('at'))),
                        minutes: Number(data.get('minutes')) || undefined
                      })
                    }}
                  >
                    <label>
                      {l('开始时间', 'Start')}
                      <input type="datetime-local" required name="at" />
                    </label>
                    <label>
                      {l('间隔分钟，留空仅一次', 'Repeat in minutes, blank for once')}
                      <input type="number" min="1" name="minutes" />
                    </label>
                    <Button type="submit" disabled={busy}>
                      {l('设置定时', 'Schedule')}
                    </Button>
                  </form>
                </details>
              )
            )}
            {!!task.runs.length && <h3>{l('执行记录', 'Run history')}</h3>}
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
                      {date(r.start)} {r.end && ' · ' + Math.round((r.end - r.start) / 1000) + ' s'}
                    </small>
                    {r.session && (
                      <Button
                        size="sm"
                        onClick={() => {
                          view()
                          setOpen(false)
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
            {!task.archived && (
              <>
                <textarea
                  aria-label={l('备注', 'Note')}
                  placeholder={l(
                    '补充说明、交付结果或打回原因',
                    'Comment, result or revision request'
                  )}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <div className="task-bar">
                  {action('comment', l('评论', 'Comment'), false, true)}
                  {task.status === 'review' &&
                    action('reject', l('打回修改', 'Request changes'), false, true)}
                  {editable &&
                    !task.schedule &&
                    action('submit', l('提交验收', 'Submit for review'), false, true)}
                </div>
              </>
            )}
            {!!task.history.length && <h3>{l('任务动态', 'Activity')}</h3>}
            {task.history
              .slice()
              .reverse()
              .map((h, i) => (
                <p key={i}>
                  <small>
                    {date(h.time)} · {bots.find((b) => b.botId === h.author)?.name ?? h.author} ·{' '}
                    {h.action}
                  </small>
                  {' ' + h.note}
                </p>
              ))}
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
                <Button variant="primary" aria-label={l('新建任务', 'New task')}
                  title={l('新建任务', 'New task')} onClick={() => edit({ project, bot })}>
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
                    ...Object.entries(labels).map(([value, label]) => ({ value, label }))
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
                  const items = visible.filter((t) => states.includes(t.status))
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
                          <span className="task-copy">
                            <b>{t.title}</b>
                            <small>
                              {[
                                '#' + t.id,
                                person(t),
                                'P' + t.priority,
                                projects.find((p) => p.workspaceId === t.project)?.name,
                                ...t.tags
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </small>
                            {t.schedule && (
                              <small>
                                {t.schedule.minutes ? '↻' : l('定时', 'Scheduled')}{' '}
                                {date(t.schedule.at)}
                              </small>
                            )}
                            {t.due && (
                              <small>
                                {l('截止', 'Due')} {date(t.due)}
                              </small>
                            )}
                            {childProgress(t.id)}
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
      </Modal>
    </>
  )
}
