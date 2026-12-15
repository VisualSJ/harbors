import { useEffect, useRef, useState } from 'react'
import type {
  BotRecord,
  SessionRecord,
  TaskCommand,
  WorkspaceInfo
} from '@harbor/contracts'
import { useReleaseState } from '../../plugin-api/index.js'
import {
  Button,
  ChevronRightIcon,
  DropdownMenu,
  LayersIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  Select,
  SlidersIcon,
  SplitRightIcon,
  TaskListIcon,
  type DropdownMenuItemSpec,
  useI18n
} from '../../design-system/index.js'
import { tasks as taskApi, useTaskList } from '../../state-tasks/index.js'
import { RecurringOverview } from './RecurringOverview.js'
import { TaskBoard } from './TaskBoard.js'
import { TaskDetail } from './TaskDetail.js'
import { TaskFormModal, TaskScheduleModal, type TaskDraft } from './TaskFormModal.js'
import {
  attentionLabel,
  canEditTask,
  hasOpenRun,
  isActiveRun,
  phaseLabel,
  recurringRuleId,
  taskView
} from './task-view.js'

export interface Props {
  recurring?: boolean
  active: boolean
  request?: { id: number }
  sessions: readonly SessionRecord[]
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  openSession: (bot: string, id: string) => void
}

export function TaskCenter({ recurring = false, active, bots, projects, openSession, request, sessions }: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const body = useRef<HTMLDivElement>(null)
  const backBar = useRef<HTMLSpanElement>(null)
  const boardRoot = useRef<HTMLDivElement>(null)
  const origin = useRef<number | null>(null)

  const [selected, select] = useReleaseState<number | undefined>('selected', undefined)
  const [draft, edit] = useReleaseState<TaskDraft | undefined>('draft', undefined)
  const [query, search] = useReleaseState('query', '')
  const [filter, setFilter] = useReleaseState('filter', '')
  const [bot, setBot] = useReleaseState('bot', '')
  const [project, setProject] = useReleaseState('project', '')
  const [filtersOpen, setFiltersOpen] = useReleaseState('filtersOpen', false)
  const [board, setBoard] = useReleaseState('board', false)
  const [scheduling, setScheduling] = useReleaseState('scheduling', false)
  const [note, setNote] = useReleaseState('note', '')
  const [lastRequest, rememberRequest] = useReleaseState<typeof request>('lastRequest', undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { rows: allRows, loaded, loadError, refresh } = useTaskList(active, selected)
  const rows = allRows.filter(t => Boolean(recurringRuleId(t)) === recurring)

  useEffect(() => {
    if (!request || request === lastRequest) return
    rememberRequest(request)
    view(request.id)
  }, [request])

  const task = rows.find((t) => t.id === selected && t.history.length > 0)

  useEffect(() => {
    if (!active) return
    if (selected !== undefined) {
      body.current?.scrollTo(0, 0)
      backBar.current?.querySelector('button')?.focus({ preventScroll: true })
    } else if (origin.current !== null) {
      boardRoot.current
        ?.querySelector<HTMLButtonElement>(`[data-task-id="${origin.current}"]`)
        ?.focus()
      origin.current = null
    }
  }, [active, selected, task?.id])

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
    const res = await taskApi.change({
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

  const shortcuts = [
    ['', l('全部任务', 'All tasks'), views.all.length],
    ['todo', l('待处理', 'To do'), views.todo.length],
    ['in_progress', l('进行中', 'In progress'), views.inProgress.length],
    ['needs_me', l('待我关注', 'Needs me'), views.needsMe.length],
    ['closed', l('已结束', 'Closed'), views.closed.length]
  ] as const

  function resetFilters() {
    search('')
    setBot('')
    setProject('')
    setFilter('')
  }

  const botOptions = bots.map((b) => ({ value: b.botId, label: b.name }))
  const projectOptions = projects.map((p) => ({ value: p.workspaceId, label: p.name }))
  const shortcutIndex = shortcuts.findIndex(([key]) => key === filter)
  const filtered = Boolean(project || bot || shortcutIndex < 0)
  const title = recurring ? l('循环任务', 'Recurring tasks') : l('任务中心', 'Tasks')

  const children = task ? rows.filter((t) => t.parent === task.id) : []
  const canEdit = task ? canEditTask(task) : false
  const canSchedule =
    !recurring && !!task &&
    canEdit &&
    !(task.status === 'in_progress' && task.phase === 'tracking') &&
    !!task.bot &&
    !task.parent &&
    !children.length

  const menu: DropdownMenuItemSpec[] = []
  if (task) {
    if (canEdit && !recurring) {
      menu.push({ id: 'edit', label: l('编辑任务', 'Edit task'), onSelect: () => edit(task) })
      if (task.bot && !(task.status === 'in_progress' && task.phase === 'tracking')) {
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
    }
    if (!recurring) menu.push({
      id: 'copy',
      label: l('复制为新任务', 'Duplicate'),
      onSelect: () => edit({ ...task, id: undefined, version: undefined, parent: null })
    })
    if (task.schedule) {
      menu.push({
        id: 'unschedule',
        label: l('取消定时', 'Remove schedule'),
        onSelect: () => void send('unschedule')
      })
    }
    if (task.archived) {
      menu.push({
        id: 'restore',
        label: l('恢复', 'Restore'),
        onSelect: () => void send('restore')
      })
    } else {
      if (
        !task.schedule &&
        !isActiveRun(task) &&
        !hasOpenRun(task) &&
        !(task.status === 'in_progress' && task.phase === 'queued')
      ) {
        menu.push({
          id: 'archive',
          label: l('归档', 'Archive'),
          onSelect: () => void send('archive')
        })
      }
      if (!isActiveRun(task) && !hasOpenRun(task) && !['done', 'cancelled'].includes(task.status)) {
        menu.push({
          id: 'cancel',
          danger: true,
          label: l('取消任务', 'Cancel task'),
          onSelect: () => void send('cancel')
        })
      }
    }
  }

  return (
    <section
      data-plugin-busy={busy || undefined}
      hidden={!active}
      aria-label={title}
      className={task ? 'hb-tasks task-page task-inspector' : 'hb-tasks task-page task-overview'}
    >
      <header className="task-page-header">
        {task ? (
          <span className="task-title" ref={backBar}>
            <Button
              variant="ghost"
              size="sm"
              title={l('返回', 'Back')}
              aria-label={l('返回', 'Back')}
              disabled={busy}
              onClick={() => view(undefined)}
            >
              <ChevronRightIcon size={16} style={{ transform: 'rotate(180deg)' }} />
            </Button>
            <span className="task-path">{title} /</span>#{task.id}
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
          </span>
        ) : recurring ? (
          <span className="task-title">{title}</span>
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
                data-filter={key || 'all'}
                data-urgent={key === 'needs_me' && count > 0 ? 'true' : undefined}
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
        {task ? (
          <TaskDetail
            task={task}
            rows={rows}
            progress={progress}
            bots={bots}
            projects={projects}
            sessions={sessions}
            active={active}
            busy={busy}
            error={!scheduling && !draft ? error : ''}
            note={note}
            onNoteChange={setNote}
            onViewTask={(id) => view(id)}
            onEditTask={(nextDraft) => {
              setError('')
              edit(nextDraft)
            }}
            onOpenSchedule={() => {
              setError('')
              setScheduling(true)
            }}
            onOpenSession={openSession}
            onCommand={(action, extra) => void send(action, extra)}
          />
        ) : recurring ? (
          <RecurringOverview rows={rows} bots={bots} projects={projects} loaded={loaded}
            active={active} refresh={refresh} view={view} />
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
                  data-active={filtered || filtersOpen}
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
                  onClick={() => {
                    setError('')
                    edit({ project, bot })
                  }}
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
                    { value: 'needs_me', label: l('待我关注', 'Needs me') },
                    { value: 'attention:approval', label: '· ' + attentionLabel('approval', locale) },
                    { value: 'attention:decision', label: '· ' + attentionLabel('decision', locale) },
                    { value: 'attention:review', label: '· ' + attentionLabel('review', locale) },
                    { value: 'attention:failed', label: '· ' + attentionLabel('failed', locale) },
                    { value: 'in_progress', label: l('进行中', 'In progress') },
                    { value: 'phase:queued', label: '· ' + phaseLabel('queued', locale) },
                    { value: 'phase:running', label: '· ' + phaseLabel('running', locale) },
                    { value: 'phase:tracking', label: '· ' + phaseLabel('tracking', locale) },
                    { value: 'phase:processing', label: '· ' + phaseLabel('processing', locale) },
                    { value: 'phase:discussing', label: '· ' + phaseLabel('discussing', locale) },
                    { value: 'todo', label: l('待处理', 'To do') },
                    { value: 'closed', label: l('已结束', 'Closed') },
                    { value: 'completed', label: l('已完成', 'Completed') },
                    { value: 'cancelled', label: l('已取消', 'Cancelled') },
                    { value: 'scheduled', label: l('定时', 'Scheduled') },
                    { value: 'archive', label: l('归档', 'Archived') }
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
              <TaskBoard
                visible={visible}
                board={board}
                filter={filter}
                progress={progress}
                bots={bots}
                projects={projects}
                boardRoot={boardRoot}
                onSelect={(id) => {
                  origin.current = id
                  view(id)
                }}
              />
            )}
          </>
        )}
      </div>

      <TaskFormModal
        open={active && !!draft}
        draft={draft}
        rows={rows}
        bots={bots}
        projects={projects}
        busy={busy}
        error={error}
        onChange={edit}
        onClose={() => {
          edit(undefined)
          setError('')
        }}
        onSubmit={(action, command) => void send(action, command)}
      />

      {canSchedule && (
        <TaskScheduleModal
          open={active && scheduling}
          busy={busy}
          error={error}
          onClose={() => {
            setScheduling(false)
            setError('')
          }}
          onSubmit={(at) => void send('schedule', { at })}
        />
      )}
    </section>
  )
}
