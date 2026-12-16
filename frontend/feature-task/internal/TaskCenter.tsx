import { useEffect, useRef, useState } from 'react'
import type { BotRecord, SessionRecord, TaskCommand, WorkspaceInfo } from '@harbor/contracts'
import { resourceHost } from '@harbor/contracts'
import { type TaskHost, useReleaseState } from '../../plugin-api/index.js'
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
  active: boolean
  request?: { id: number; host?: string }
  hosts?: readonly TaskHost[]
  localName?: string
  defaultHost?: string
  sessions: readonly SessionRecord[]
  bots: readonly BotRecord[]
  projects: readonly WorkspaceInfo[]
  openSession: (bot: string, id: string) => void
}

export function TaskCenter({
  active,
  bots,
  projects,
  openSession,
  request,
  sessions,
  hosts = [],
  localName,
  defaultHost = ''
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)

  const body = useRef<HTMLDivElement>(null)
  const backBar = useRef<HTMLSpanElement>(null)
  const boardRoot = useRef<HTMLDivElement>(null)
  const origin = useRef<string | null>(null)
  const [selectedHost, selectHost] = useReleaseState('taskHost', '')
  const [hostFilter, filterHost] = useReleaseState('hostFilter', 'all')
  const [draftHost, setDraftHost] = useReleaseState('draftHost', '')
  const hostName = (id: string) =>
    id ? (hosts.find((h) => h.id === id)?.name ?? '离线') : (localName ?? l('本机', 'This computer'))
  const scopedHost = hostFilter !== 'all' && hostFilter !== 'local'
  const scopedPeer = hosts.find((h) => h.id === hostFilter)
  const unavailable = scopedHost && !scopedPeer
  const hostOptions = [
    { value: 'local', label: hostName('') },
    ...hosts.map((h) => ({ value: h.id, label: h.name + (h.offline ? l(' · 离线', ' · offline') : '') })),
    ...(unavailable ? [{ value: hostFilter, label: '主机不可用' }] : [])
  ]
  const [selected, select] = useReleaseState<number | undefined>('selected', undefined)
  const [draft, edit] = useReleaseState<TaskDraft | undefined>('draft', undefined)
  const [query, search] = useReleaseState('query', '')
  const [filter, setFilter] = useReleaseState('filter', '')
  const [bot, setBot] = useReleaseState('bot', '')
  const [manual, setManual] = useReleaseState('manual-only', false)
  const [project, setProject] = useReleaseState('project', '')
  const [filtersOpen, setFiltersOpen] = useReleaseState('filtersOpen', false)
  const [board, setBoard] = useReleaseState('board', false)
  const [scheduling, setScheduling] = useReleaseState('scheduling', false)
  const [note, setNote] = useReleaseState('note', '')
  const [lastRequest, rememberRequest] = useReleaseState<typeof request>('lastRequest', undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { rows: allRows, loaded, loadError, refresh, stale, disabled, orchestrationPaused } = useTaskList(active, selected, selectedHost, hosts)
  const writable = hosts.filter(h => !stale(h.id))
  const creatorOptions = hostOptions.filter(o => o.value === 'local' || writable.some(h => h.id === o.value))
  const readOnly = stale(selectedHost)
  const [showRecurring, setRecurring] = useReleaseState('recurring', false)
  const selectedTask = allRows.find((t) => (t.host ?? '') === selectedHost && t.id === selected)
  const recurring = selectedTask ? !!recurringRuleId(selectedTask) : showRecurring
  const all = recurring ? allRows.filter((t) => !!recurringRuleId(t)) : allRows
  const rows = all.filter((t) => (t.host ?? '') === selectedHost)
  const filteredRows = all.filter((t) => hostFilter === 'all' || (t.host || 'local') === hostFilter)
  const initialHost = hostFilter === 'local' ? '' : hostFilter === 'all' ? defaultHost : hostFilter
  const owner = project ? resourceHost(project) : bot ? resourceHost(bot) : initialHost
  const disabledText = l('任务管理已停用', 'Task management is disabled')
  const creationHint = disabled(owner) ? disabledText
    : unavailable || stale(owner) ? l('设备未连接', 'Device offline') : ''

  useEffect(() => {
    if (!request || request === lastRequest) return
    rememberRequest(request)
    setRecurring(false)
    filterHost('all')
    view(request.id, request.host ?? '')
  }, [request])

  const task = rows.find((t) => t.id === selected && t.history.length > 0)

  useEffect(() => {
    if (!active) return
    if (selected !== undefined) {
      body.current?.scrollTo(0, 0)
      backBar.current?.querySelector('button')?.focus({ preventScroll: true })
    } else if (origin.current !== null) {
      boardRoot.current?.querySelector<HTMLButtonElement>(`[data-task-id="${origin.current}"]`)?.focus()
      origin.current = null
    }
  }, [active, selectedHost, selected, task?.id])

  function view(id?: number, host = selectedHost) {
    selectHost(id === undefined ? '' : host)
    setDraftHost(id === undefined ? '' : host)
    setScheduling(false)
    select(id)
    edit(undefined)
    setNote('')
    setError('')
  }

  async function send(action: TaskCommand['action'], extra: Partial<TaskCommand> = {}) {
    if (busy) return
    if (task?.runs.at(-1)?.uncertain && ['start', 'plan', 'reconcile'].includes(action)) {
      const message = action === 'reconcile'
        ? l('已核对结果，结束等待？这不会重新执行或标记完成。', 'Stop waiting without restarting or completing the task?')
        : l('已核对上次进度，确认可以继续执行？未核对的操作可能重复。', 'Have you checked the last run? Continuing may repeat unfinished actions.')
      if (!window.confirm(message)) return
      extra = { ...extra, checked: true }
    }
    const host = draft ? draftHost : selectedHost
    const peer = hosts.find((h) => h.id === host)
    if (stale(host) || (host && !peer)) {
      setError(disabled(host) ? disabledText : '设备未连接')
      return
    }
    setBusy(true)
    setError('')
    const res = await taskApi.change(
      {
        action,
        ...(action === 'create' ? {} : { id: task?.id, version: task?.version }),
        ...extra
      },
      host
    )
    if (res.ok) {
      await refresh(host)
      if (action !== 'answer' && action !== 'ask' && action !== 'update') view(action === 'delete' ? undefined : res.value?.id, host)
    } else {
      const newDecision = action === 'ask' || extra.selections?.some(value => typeof value === 'string')
      setError(newDecision && res.error.message === '无效任务参数'
        ? l('请更新任务所在设备的 Harbors 后台，再提交追问或自定义答案。', 'Update Harbors on the task host to discuss or submit custom answers.')
        : res.error.message === 'Orchestration unavailable. No work queued.'
          ? l('编排不可用，未加入执行队列。', res.error.message) : res.error.message)
      if (action === 'answer' || action === 'ask') await refresh()
    }
    setBusy(false)
  }

  const hostSelector = (hosts.length > 0 || hostFilter !== 'all') && (
    <div className="task-host-filter">
      <Select
        ariaLabel="筛选主机"
        value={hostFilter}
        options={[{ value: 'all', label: l('全部主机', 'All hosts') }, ...hostOptions]}
        onValueChange={(v) => {
          filterHost(v)
          setBot('')
          setProject('')
        }}
      />
    </div>
  )
  const { views, visible, progress, progressByHost } = taskView(filteredRows, query, project, bot, filter, manual)
  const detailProgress = progressByHost.get(selectedHost) ?? new Map()

  const shortcuts = [
    ['', l('全部任务', 'All tasks'), views.all.length],
    ['needs_me', l('待我关注', 'Needs me'), views.needsMe.length],
    ['attention:review', l('待验收', 'Review'), views.needsMe.filter(t => t.attention === 'review').length],
    ['recurring', l('循环任务', 'Recurring tasks'), undefined]
  ] as const

  function resetFilters() {
    filterHost('all')
    search('')
    setBot('')
    setManual(false)
    setProject('')
    setFilter('')
  }

  const matchesHost = (id: string) => hostFilter === 'all' || (resourceHost(id) || 'local') === hostFilter
  const botOptions = bots.filter(b=>matchesHost(b.botId)).map((b) => ({
    value: 'bot:' + b.botId,
    label: b.name + (hosts.length ? ' · ' + hostName(resourceHost(b.botId)) : '')
  }))
  const projectOptions = projects.filter(w=>matchesHost(w.workspaceId)).map((w) => ({
    value: w.workspaceId,
    label: w.name + (hosts.length ? ' · ' + hostName(resourceHost(w.workspaceId)) : '')
  }))
  const shortcutIndex = shortcuts.findIndex(([key]) => key === filter)
  const filtered = Boolean(project || bot || manual || shortcutIndex < 0)
  const title = recurring ? l('循环任务', 'Recurring tasks') : l('任务中心', 'Tasks')

  const children = task ? rows.filter((t) => t.parent === task.id) : []
  const canEdit = task ? canEditTask(task) : false
  const canSchedule =
    !recurring &&
    !!task &&
    canEdit &&
    !(task.status === 'in_progress' && task.phase === 'tracking') &&
    !!task.bot &&
    !task.parent &&
    !children.length

  const menu: DropdownMenuItemSpec[] = []
  if (task) {
    if (task.attention === 'failed' && task.runs.at(-1)?.uncertain && !task.archived) {
      menu.push({ id: 'reconcile', label: l('已核对，结束等待', 'Verified, stop waiting'),
        onSelect: () => void send('reconcile') })
    }
    if (canEdit && !recurring) {
      menu.push({ id: 'edit', label: l('编辑任务', 'Edit task'), onSelect: () => edit(task) })
      const last = task.runs.at(-1)
      if (!orchestrationPaused && task.attention === 'failed' && !task.pending && !task.discussion &&
          last?.kind === 'work' && last.session && !task.workerRuns?.some(r => r.status === 'uncertain')) {
        menu.push({ id: 'fresh', label: l('在新会话继续', 'Continue in new chat'),
          onSelect: () => void send('start', { fresh: true }) })
      }
      if (!orchestrationPaused && !last?.uncertain && task.bot && !(task.status === 'in_progress' && task.phase === 'tracking')) {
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
    if (!recurring)
      menu.push({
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
            <span className="task-path">{title} /</span>#{task.id}{' '}
            {hosts.length > 0 && (
              <span className="task-host" title={hostName(selectedHost)}>· {hostName(selectedHost)}</span>
            )}
            <DropdownMenu
              items={menu}
              trigger={
                <Button
                  variant="ghost"
                  disabled={busy || readOnly}
                  aria-label={l('更多操作', 'More actions')}
                  title={l('更多操作', 'More actions')}
                >
                  <MoreIcon size={18} />
                </Button>
              }
            />
          </span>
        ) : (
          <div className="task-shortcuts" role="group" aria-label={l('快速筛选', 'Quick filters')}>
            {shortcuts.map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                aria-pressed={
                  recurring
                    ? key === 'recurring'
                    : key === (filter === 'attention:review' ? filter : filter === 'needs_me' || filter.startsWith('attention:') ? 'needs_me' : '')
                }
                data-filter={key || 'all'}
                data-urgent={!recurring && key === 'needs_me' && (count ?? 0) > 0 ? 'true' : undefined}
                onClick={() => {
                  setRecurring(key === 'recurring')
                  if (key !== 'recurring') setFilter(key)
                }}
              >
                {label} {!recurring && count !== undefined && <span>{count}</span>}
              </button>
            ))}
          </div>
        )}
      </header>

      <div className="task-page-body" ref={body}>
        {loadError && <div role="alert">{loadError.replaceAll('Task management is disabled', disabledText)}</div>}
        {recurring && !task && hostSelector}
        {recurring && !task && creationHint && <p role="status">{creationHint}</p>}
        {task ? (
          <TaskDetail
            key={selectedHost + ':' + task.id}
            task={task}
            rows={rows}
            progress={detailProgress}
            bots={bots}
            projects={projects}
            sessions={sessions}
            orchestrationPaused={orchestrationPaused}
            readOnly={readOnly}
            active={active && !readOnly}
            busy={busy || readOnly}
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
            onResolveWorker={async (worker, dispatch) => {
              if (busy || readOnly || stale(selectedHost) || !window.confirm(l(
                '已核对原 Worker 停止且没有未完成的操作？将记录为中断，不会重新派发。',
                'Verified the Worker has stopped? Record interruption without replaying it.'
              ))) return
              setBusy(true)
              setError('')
              const result = await taskApi.resolveWorker(worker, dispatch)
              if (!result.ok) setError(result.error.message)
              await refresh(selectedHost)
              setBusy(false)
            }}
            onCommand={(action, extra) => void send(action, extra)}
          />
        ) : recurring ? (
            <RecurringOverview
              rows={filteredRows}
              hosts={writable}
              localName={hostName('')}
              initialHost={initialHost}
              bots={bots}
              projects={projects}
              loaded={loaded}
              active={active}
              refresh={refresh}
              view={view}
            />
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
              {hostSelector}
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
                  {board ? <TaskListIcon size={18} aria-hidden /> : <SplitRightIcon size={17} aria-hidden />}
                </Button>
                <Button
                  variant="primary"
                  disabled={stale('') && !writable.length}
                  aria-label={l('新建任务', 'New task')}
                  title={l('新建任务', 'New task')}
                  onClick={() => {
                    setError('')
                    setDraftHost(owner)
                    edit({
                      project: resourceHost(project) === owner ? project : '',
                      bot: resourceHost(bot) === owner ? bot : ''
                    })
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
                  options={[{ value: '-', label: l('所有项目', 'All projects') }, ...projectOptions]}
                  onValueChange={(v) => {
                    setProject(v === '-' ? '' : v)
                    if (v !== '-' && resourceHost(v) !== resourceHost(bot)) setBot('')
                  }}
                />
                <Select
                  ariaLabel={l('执行方式', 'Execution mode')}
                  value={manual ? 'manual' : bot ? 'bot:' + bot : '-'}
                  options={[
                    { value: '-', label: l('全部执行方式', 'All execution modes') },
                    { value: 'manual', label: l('人工处理', 'Manual') },
                    ...botOptions
                  ]}
                  onValueChange={(v) => {
                    const id = v.startsWith('bot:') ? v.slice(4) : ''
                    setManual(v === 'manual')
                    setBot(id)
                    if (id && resourceHost(id) !== resourceHost(project)) setProject('')
                  }}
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
                    { value: 'attention:blocked', label: l('· 执行受阻', '· Blocked') },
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
                  {filteredRows.length
                    ? l('没有符合条件的任务', 'No matching tasks')
                    : l('还没有任务', 'No tasks yet')}
                </strong>
                {filteredRows.length ? (
                  <Button onClick={resetFilters}>{l('清除筛选', 'Clear filters')}</Button>
                ) : (
                  <span>
                    {creationHint ||
                      l(
                        '点击「＋」创建任务，可自己处理或交给 Bot。',
                        'Use + to create a manual task or choose a bot.'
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
                progressByHost={progressByHost}
                bots={bots}
                projects={projects}
                hostName={hosts.length ? hostName : undefined}
                boardRoot={boardRoot}
                onSelect={(id, host) => {
                  origin.current = host + ':' + id
                  view(id, host)
                }}
              />
            )}
          </>
        )}
      </div>

      <TaskFormModal
        open={active && !!draft}
        draft={draft}
        rows={all.filter((t) => (t.host ?? '') === draftHost)}
        bots={bots.filter((b) => resourceHost(b.botId) === draftHost)}
        projects={projects.filter((w) => resourceHost(w.workspaceId) === draftHost)}
        hostField={
          <label>
            执行主机
            <Select
              ariaLabel="执行主机"
              value={draftHost || 'local'}
              disabled={!!draft?.id || !!draft?.parent || busy}
              options={
                draftHost && !writable.some((h) => h.id === draftHost)
                  ? [
                      ...creatorOptions,
                      { value: draftHost, label: '远程 · 离线，请选择主机', disabled: true }
                    ]
                  : creatorOptions
              }
              onValueChange={(v) => {
                setDraftHost(v === 'local' ? '' : v)
                edit({ ...draft, bot: '', project: '', parent: null, depends: [] })
                setError('')
              }}
            />
          </label>
        }
        busy={busy || stale(draftHost)}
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
