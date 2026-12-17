import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import type { BotRecord, SessionRecord, TaskCommand, WorkspaceInfo } from '@harbor/contracts'
import { resourceHost } from '@harbor/contracts'
import { type TaskHost, useReleaseState } from '../../plugin-api/index.js'
import {
  Badge, Banner, Button, ColumnResize, SidebarIcon, RightSidebarIcon, ConfirmDialog, EmptyState,
  ChevronRightIcon,
  DropdownMenu,
  LayersIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  Select,
  SlidersIcon,
  type DropdownMenuItemSpec,
  useI18n
} from '../../design-system/index.js'
import { type HostedTask, tasks as taskApi, useTaskList } from '../../state-tasks/index.js'
import { RecurringOverview } from './RecurringOverview.js'
import { localDay, workflowChildren, taskKey } from './task-planning.js'
import { TaskListTitle, TaskLists, useTaskLists } from './TaskLists.js'
import { QuickCapture } from './TaskPlanningControls.js'
import { TaskBoard } from './TaskBoard.js'
import { TaskDetail } from './TaskDetail.js'
import { TaskActionModal, TaskFormModal, TaskScheduleModal, type TaskDraft } from './TaskFormModal.js'
import {
  attentionFor, attentionLabel,
  canEditTask, dependenciesOf,
  hasOpenRun,
  isActiveRun,
  newestTaskFirst, recurringRuleId,
  taskView
} from './task-view.js'

function readSelection(key?: string) {
  if (!key) return
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    const id = (value: unknown, fallback = '') => typeof value === 'string' && value.length <= 256 ? value : fallback
    return {
      selected: Number.isSafeInteger(saved.selected) && saved.selected > 0 ? Number(saved.selected) : undefined,
      host: id(saved.selectedHost), hostFilter: id(saved.hostFilter, 'all'),
      filter: id(saved.filter), bot: id(saved.bot), project: id(saved.project),
      layout: saved.layout === 'tree' || saved.layout === 'board' ? String(saved.layout) : 'list',
      manual: saved.manual === true, recurring: saved.showRecurring === true
    }
  } catch { return }
}

export interface Props {
  onAttentionChange?: (count: number) => void
  storageKey?: string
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
  storageKey,
  onAttentionChange,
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

  const [saved] = useState(() => readSelection(storageKey))
  const body = useRef<HTMLDivElement>(null)
  const backBar = useRef<HTMLSpanElement>(null)
  const [folded, fold] = useState(() => localStorage.getItem('harbor.task.fold') === '1')
  const [compare, setCompare] = useState(() => localStorage.getItem('harbor.task.compare') === '1')
  const trail = useRef<number[]>([])
  const notes = useRef(new Map<string, string>())
  const origin = useRef<{ key: string; scroll: number } | null>(null)
  const [runFilter, setRunFilter] = useReleaseState('runFilter', 'all')
  const [limit, setLimit] = useReleaseState('runLimit', 30)
  const [ruleDraft, setRuleDraft] = useState<Partial<HostedTask>>()
  const [selectedHost, selectHost] = useReleaseState('taskHost', saved?.host ?? '')
  const [hostFilter, filterHost] = useReleaseState('hostFilter', saved?.hostFilter ?? 'all')
  const [draftHost, setDraftHost] = useReleaseState('draftHost', '')
  const hostName = (id: string) =>
    id ? (hosts.find((h) => h.id === id)?.name ?? l('离线', 'Offline')) : (localName ?? l('本机', 'This computer'))
  const scopedHost = hostFilter !== 'all' && hostFilter !== 'local'
  const scopedPeer = hosts.find((h) => h.id === hostFilter)
  const unavailable = scopedHost && !scopedPeer
  const hostOptions = [
    { value: 'local', label: hostName('') },
    ...hosts.map((h) => ({ value: h.id, label: h.name + (h.offline ? l(' · 离线', ' · offline') : '') })),
    ...(unavailable ? [{ value: hostFilter, label: l('主机不可用', 'Host unavailable') }] : [])
  ]
  const [selected, select] = useReleaseState<number | undefined>('selected', saved?.selected ?? undefined)
  const [draft, edit] = useReleaseState<TaskDraft | undefined>('draft', undefined)
  const [capture, setCapture] = useReleaseState('capture', '')
  const [query, search] = useReleaseState('query', '')
  const [storedFilter, setFilter] = useReleaseState('filter', saved?.filter ?? '')
  const filter = storedFilter.startsWith('phase:') ? 'in_progress'
    : storedFilter === 'attention:failed' ? 'attention:blocked' : storedFilter
  const [bot, setBot] = useReleaseState('bot', saved?.bot ?? '')
  const [manual, setManual] = useReleaseState('manual-only', saved?.manual ?? false)
  const [project, setProject] = useReleaseState('project', saved?.project ?? '')
  const [filtersOpen, setFiltersOpen] = useReleaseState('filtersOpen', false)
  const [layout, setLayout] = useReleaseState('layout', saved?.layout ?? 'list')
  const [today, setToday] = useState(localDay)
  useEffect(() => {
    if (!active) return
    const refreshDay = () => setToday(localDay())
    refreshDay()
    const timer = window.setInterval(refreshDay, 30000)
    window.addEventListener('focus', refreshDay)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshDay)
    }
  }, [active])
  const [scheduling, setScheduling] = useReleaseState('scheduling', false)
  const [note, setNote] = useReleaseState('note', '')
  const [lastRequest, rememberRequest] = useReleaseState<typeof request>('lastRequest', undefined)
  const [confirmation, confirm] = useState<{
    message: string
    action: TaskCommand['action']
    extra: Partial<TaskCommand>
    version: number
  }>()
  const [dialog, setDialog] = useState<'delegate'|'submit'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { rows: allRows, loaded, loadError, refresh, stale, disabled, orchestrationPaused } = useTaskList(active, selected, selectedHost, hosts)
  const writable = hosts.filter(h => !stale(h.id))
  const creatorOptions = hostOptions.filter(o => o.value === 'local' || writable.some(h => h.id === o.value))
  const readOnly = stale(selectedHost)
  const [showRecurring, setRecurring] = useReleaseState('recurring', saved?.recurring ?? false)
  useLayoutEffect(() => {
    if (!active || !storageKey) return
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({
        selected, selectedHost, hostFilter, filter, bot, project, manual, layout, showRecurring
      }))
    } catch { /* Keep in-memory selection if storage is blocked. */ }
  }, [active, storageKey, selected, selectedHost, hostFilter, filter, bot, project, manual, layout, showRecurring])
  const selectedTask = allRows.find((t) => (t.host ?? '') === selectedHost && t.id === selected)
  const recurring = selectedTask ? !!recurringRuleId(selectedTask) : showRecurring
  const attentionCount = allRows.filter(row => !row.archived && attentionFor(row)).length
  useEffect(() => {
    if (active && loaded) onAttentionChange?.(attentionCount)
  }, [active, loaded, attentionCount, onAttentionChange])

  const rows = allRows.filter((t) => (t.host ?? '') === selectedHost)
  const filteredRows = allRows.filter((t) => hostFilter === 'all' || (t.host || 'local') === hostFilter)
  const initialHost = hostFilter === 'local' ? '' : hostFilter === 'all' ? defaultHost : hostFilter
  const owner = initialHost
  const disabledText = l('任务管理已停用', 'Task management is disabled')
  const creationHint = disabled(owner) ? disabledText
    : unavailable || stale(owner) ? l('设备未连接', 'Device offline') : ''

  useEffect(() => {
    if (!request || request === lastRequest) return
    trail.current = []
    rememberRequest(request)
    setRecurring(false)
    filterHost('all')
    view(request.id, request.host ?? '')
  }, [request])

  const task = selectedTask?.history.length ? selectedTask : undefined
  const inspecting = !!selectedTask
  const lastDetail = useRef('')

  useLayoutEffect(() => {
    if (!active) return
    const key = selected === undefined ? '' : selectedHost + ':' + selected
    if (selected !== undefined) {
      if (lastDetail.current !== key) body.current?.scrollTo(0, 0)
      backBar.current?.querySelector('button')?.focus({ preventScroll: true })
    } else if (origin.current !== null) {
      const { key, scroll } = origin.current
      if (body.current) {
        body.current.scrollTop = scroll
        const row = Array.from(body.current.querySelectorAll<HTMLButtonElement>('[data-task-id]'))
          .find(item => item.dataset.taskId === key)
        row?.focus({ preventScroll: true })
      }
      origin.current = null
    }
    lastDetail.current = key
  }, [active, selectedHost, selected, task?.id])

  function openRow(id: number, host: string) {
    trail.current = []
    origin.current = { key: host + ':' + id, scroll: body.current?.scrollTop ?? 0 }
    view(id, host)
  }

  function view(id?: number, host = selectedHost) {
    confirm(undefined)
    setDialog(undefined)
    selectHost(id === undefined ? '' : host)
    setDraftHost(id === undefined ? '' : host)
    setScheduling(false)
    select(id)
    edit(undefined)
    setNote(notes.current.get(host + ':' + id) ?? '')
    if (id === undefined) trail.current = []
    setError('')
  }

  async function send(action: TaskCommand['action'], extra: Partial<TaskCommand> = {}, again = false) {
    if (busy) return
    if (!extra.checked && task && action === 'workflow') {
      const pending = workflowChildren(rows, task)
      const ready = pending.filter(t => t.status === 'todo' && t.bot && !t.archived && !t.schedule &&
        !t.uncertain && !relations.waiting.has(taskKey(t)))
      const message = l('按依赖顺序排队，每个 Bot 同时处理一项。未结束的子任务',
        'Queue in dependency order, one task per bot. Open subtasks') + ' · ' + pending.length +
        l('。无前置阻塞的待办', '. Unblocked to-dos') + ' · ' +
        (ready.map(t => '#' + t.id + ' ' + t.title).join(', ') || l('暂无', 'None'))
      confirm({ message, action, extra, version: task.version })
      return
    }
    if (!extra.checked && task && (action === 'backlog' || action === 'cancel')) {
      const message = action === 'backlog'
        ? l('退回待处理将解除执行关联，保留会话和历史记录。', 'Return to to-do and detach the conversation? History will be kept.')
        : l('确定取消这项任务？', 'Cancel this task?')
      confirm({message, action, extra, version:task.version})
      return
    }
    if (action === 'complete' && !extra.checked && task) {
      confirm({message:l('直接完成将跳过验收，确认完成这项任务？','Mark done without review?'),action,extra,version:task.version})
      return
    }
    if (!extra.checked && task?.runs.at(-1)?.uncertain && ['start', 'plan', 'reconcile'].includes(action)) {
      const message = action === 'reconcile'
        ? l('已核对结果，结束等待？这不会重新执行或标记完成。', 'Stop waiting without restarting or completing the task?')
        : l('已核对上次进度，确认可以继续执行？未核对的操作可能重复。', 'Have you checked the last run? Continuing may repeat unfinished actions.')
      confirm({ message, action, extra, version: task.version })
      return
    }
    const host = draft ? draftHost : selectedHost
    const peer = hosts.find((h) => h.id === host)
    if (stale(host) || (host && !peer)) {
      setError(disabled(host) ? disabledText : l('设备未连接', 'Device offline'))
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
      if (action === 'create' && again) {
        edit({ planned: draft?.planned })
        setBusy(false)
        return
      }
      if (action === 'create' && (filter !== 'today' || draft?.planned !== today)) {
        resetFilters()
        setRecurring(false)
      }
      if (action === 'edit' && !draft) return setBusy(false)
      if (task) notes.current.delete(selectedHost + ':' + task.id)
      view(action === 'delete' ? undefined : res.value?.id, host)
    } else {
      setError(res.error.message === 'Orchestration unavailable. No work queued.'
        ? l('编排不可用，未加入执行队列。', res.error.message) : res.error.message)
    }
    setBusy(false)
  }

  function resetRuns() {
    setRunFilter('all')
    setLimit(30)
  }

  const hostSelector = (hosts.length > 0 || hostFilter !== 'all') && (
    <div className="task-host-filter">
      <Select
        ariaLabel={l('筛选主机', 'Filter hosts')}
        value={hostFilter}
        options={[{ value: 'all', label: l('全部主机', 'All hosts') }, ...hostOptions]}
        onValueChange={(v) => {
          filterHost(v)
          resetRuns()
          setBot('')
          setProject('')
        }}
      />
    </div>
  )
  const { views, visible, matches, progress, progressByHost, relations } = taskView(filteredRows, query, project, bot, filter, manual, today)
  const detailProgress = progressByHost.get(selectedHost) ?? new Map()
  const recurringRows = matches.filter(t => recurringRuleId(t))
  const needsAttention = filter === 'needs_me' || filter.startsWith('attention:')
  const rules = recurringRows.filter(t => t.schedule?.minutes && !t.archived).sort(newestTaskFirst)
  const newLabel = recurring ? l('新建循环任务', 'New recurring task') : l('新建任务', 'New task')
  const lists = useTaskLists(views, rules.length)
  const current = lists.find(item => item.value === (recurring ? 'recurring' : needsAttention ? 'needs_me' : filter)) ?? lists[0]!
  function choose(value: string) {
    if (busy) return
    if (selected !== undefined) {
      view(undefined)
      if (value === current.value) return
      origin.current = null
    }
    setError('')
    setRecurring(value === 'recurring')
    setFilter(value === 'all' || value === 'recurring' ? '' : value)
    if (body.current) body.current.scrollTop = 0
  }
  async function inlineChange(host: string, command: TaskCommand) {
    if (busy) return false
    if (stale(host)) {
      setError(disabled(host) ? disabledText : l('设备未连接', 'Device offline'))
      return false
    }
    setError('')
    setBusy(true)
    try {
      const res = await taskApi.change(command, host)
      if (!res.ok) setError(res.error.message)
      await refresh(host)
      return res.ok
    } finally {
      setBusy(false)
    }
  }
  function resetFilters() {
    filterHost('all')
    resetRuns()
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
  const scopes = lists.filter(item => !['all', 'needs_me', 'recurring'].includes(item.value))
  const statuses = [
    { value: '-', label: l('全部状态', 'All statuses') },
    { value: 'needs_me', label: l('待我关注', 'Needs me') },
    ...(['decision', 'approval', 'review', 'blocked'] as const).map(kind => ({
      value: 'attention:' + kind, label: '· ' + attentionLabel(kind, locale)
    })),
    { value: 'in_progress', label: l('进行中', 'In progress') },
    { value: 'todo', label: l('待处理', 'To do') },
    ...scopes,
    { value: 'waiting', label: l('等待依赖', 'Waiting on tasks') },
    { value: 'due', label: l('今天到期或逾期', 'Due today or overdue') },
    { value: 'overduePlan', label: l('计划已过期', 'Past plans') },
    { value: 'completed', label: l('已完成', 'Completed') },
    { value: 'cancelled', label: l('已取消', 'Cancelled') },
    { value: 'scheduled', label: l('定时', 'Scheduled') }
  ]
  const scope = scopes.find(item => item.value === filter)
  const advanced = filter && !scope && !needsAttention
  const filtered = Boolean(project || bot || manual || (!recurring && advanced))
  const hasCriteria = !!(query.trim() || filtered)
  const offline = unavailable || (hostFilter !== 'all' && stale(initialHost))
  const hostEmpty = hostFilter !== 'all' && !filteredRows.length
  const emptyTitle = offline ? creationHint :
    hostEmpty ? l('该主机暂无任务', 'No tasks on this host') :
    !recurring && scope && !hasCriteria ? (filter === 'today' ? l('今天还没有计划，创建任务或设置计划日期', 'Plan a task for today to see it here') :
      l('暂无任务 · ', 'No tasks · ') + scope.label) :
    hasCriteria ? l('没有符合条件的任务', 'No matching tasks') :
    !filteredRows.length ? l('还没有任务', 'No tasks yet') :
    needsAttention ? l('暂无需要关注的任务', 'Nothing needs attention') :
    l('暂无未归档任务', 'No unarchived tasks')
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
      if (!task.bot && (task.status === 'todo' || task.phase === 'tracking') && !dependenciesOf(rows,task).length)
        menu.push({id:'complete',label:l('直接完成','Mark done'),onSelect:()=>void send('complete')})
      const last = task.runs.at(-1)
      if (!orchestrationPaused && !last?.uncertain && !task.linked?.length && task.bot && !(task.status === 'in_progress' && task.phase === 'tracking')) {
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
        !task.schedule && !task.pending && !task.discussion && !task.checkpoint &&
        task.attention !== 'review' && task.signal !== 'approval' && task.signal !== 'input' &&
        !task.runs.at(-1)?.uncertain &&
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

  const toggleLabel = folded ? l('展开任务清单', 'Show task lists') : l('收起任务清单', 'Hide task lists')
  const toggleLists = <Button className="task-toggle" size="sm" variant="ghost" title={toggleLabel}
    aria-label={toggleLabel} aria-expanded={!folded} onClick={() => {
      localStorage.setItem('harbor.task.fold', folded ? '0' : '1')
      fold(!folded)
    }}><SidebarIcon size={16} /></Button>
  const compareLabel = l('并排查看任务', 'Show tasks side by side')
  return (
    <section
      data-folded={folded}
      data-plugin-busy={busy || undefined}
      hidden={!active}
      aria-label={title}
      className={inspecting ? 'hb-tasks task-page task-inspector' : 'hb-tasks task-page task-overview'}
    >
      {!folded && <>
        <TaskLists lists={lists} current={current} choose={choose} />
        <ColumnResize name="lists" min={170} max={280} initial={204} label={l('任务清单','Task lists')} />
      </>}
      {selectedTask && compare && !recurring && visible.length > 0 && <nav className="task-neighbors" aria-label={current.label}>
        {visible.map(row => <button key={taskKey(row)} disabled={busy}
          aria-current={row.id === selectedTask.id && (row.host ?? '') === selectedHost || undefined}
          onClick={() => { trail.current = []; view(row.id, row.host ?? '') }}>
          <small>{hosts.length > 0 && hostName(row.host ?? '')} #{row.id}</small>{row.title}
        </button>)}
      </nav>}
      <div className="task-work">
      {selectedTask && <header className="task-page-header">
          <span className="task-title" ref={backBar}>
            <Button
              variant="ghost"
              size="sm"
              title={l('返回', 'Back')}
              aria-label={l('返回', 'Back')}
              disabled={busy}
              onClick={() => view(trail.current.pop())}
            >
              <ChevronRightIcon size={16} style={{ transform: 'rotate(180deg)' }} />
            </Button>
            {toggleLists}
            <span className="task-path">{current.label} /</span>
            <TaskListTitle lists={lists} current={current} choose={choose} />#{selectedTask.id}{' '}
            {hosts.length > 0 && (
              <span className="task-host" title={hostName(selectedHost)}>· {hostName(selectedHost)}</span>
            )}
            {!recurring && visible.length > 0 && <Button className="task-compare" size="sm" variant="ghost"
              title={compareLabel} aria-label={compareLabel} aria-pressed={compare} onClick={() => {
                localStorage.setItem('harbor.task.compare', compare ? '0' : '1')
                setCompare(!compare)
              }}><RightSidebarIcon size={16} /></Button>}
            <DropdownMenu
              items={menu}
              trigger={
                <Button
                  variant="ghost"
                  disabled={busy || readOnly || !task}
                  aria-label={l('更多操作', 'More actions')}
                  title={l('更多操作', 'More actions')}
                >
                  <MoreIcon size={18} />
                </Button>
              }
            />
          </span>
      </header>}

      <div className="task-page-body" ref={body}>
        {loadError && <Banner variant="danger">{loadError.replaceAll('Task management is disabled', disabledText)}</Banner>}
        {inspecting && !task ? (
          !loadError && <p role="status">{l('正在加载任务…', 'Loading task…')}</p>
        ) : task ? (
          <TaskDetail
            key={selectedHost + ':' + task.id}
            task={task}
            rows={rows}
            progress={detailProgress}
            bots={bots.filter(b=>resourceHost(b.botId) === selectedHost)}
            projects={projects.filter(p=>resourceHost(p.workspaceId) === selectedHost)}
            sessions={sessions}
            onAction={action=>{setError('');setDialog(action)}}
            orchestrationPaused={orchestrationPaused}
            readOnly={readOnly}
            active={active && !readOnly}
            busy={busy || readOnly}
            error={!scheduling && !draft && !dialog ? error : ''}
            note={note}
            onNoteChange={value => { notes.current.set(selectedHost + ':' + task.id, value); setNote(value) }}
            onViewTask={id => { trail.current.push(task.id); view(id) }}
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
        ) : (
          <>
            <div className="task-tools">
              {toggleLists}
              <TaskListTitle lists={lists} current={current} choose={choose} />
              <div className="task-search">
                <SearchIcon size={17} aria-hidden />{' '}
                <input
                  type="search"
                  aria-label={l('搜索', 'Search')}
                  placeholder={l('搜索编号、标题、标签', 'Search tasks')}
                  value={query}
                  onChange={(e) => { search(e.target.value); resetRuns() }}
                />
              </div>
              {hostSelector}
              <div className="task-actions">
                {!recurring && <Select
                  ariaLabel={l('展示方式', 'Layout')}
                  value={layout}
                  options={[
                    { value: 'list', label: l('列表', 'List') },
                    { value: 'board', label: l('看板', 'Board') },
                    { value: 'tree', label: l('层级', 'Tree') }
                  ]}
                  onValueChange={setLayout}
                />}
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
                  variant="primary"
                  disabled={!!creationHint || !!ruleDraft}
                  aria-label={newLabel}
                  title={creationHint || newLabel}
                  onClick={() => {
                    setError('')
                    if (recurring) {
                      setRuleDraft({ host: owner, bot:'', schedule: { at: Date.now() + 60000, minutes: 20 } })
                      return
                    }
                    setDraftHost(owner)
                    edit(filter === 'today' ? { planned: today } : {})
                  }}
                >
                  <PlusIcon size={17} aria-hidden />
                </Button>
              </div>
            </div>

            {error && !draft && <Banner variant="danger">{error}</Banner>}
            {needsAttention && !recurring && <div className="task-scopes" role="group" aria-label={l('关注类型', 'Attention type')}>
              {(['decision', 'approval', 'review', 'blocked'] as const).map(kind => {
                const key = 'attention:' + kind
                return <Button key={key} size="sm" variant={filter === key ? 'secondary' : 'ghost'}
                  aria-pressed={filter === key} onClick={() => choose(filter === key ? 'needs_me' : key)}>
                  {attentionLabel(kind, locale)} <small>{views.needsMe.filter(t => attentionFor(t) === kind).length}</small>
                </Button>
              })}
            </div>}
            {!recurring && loaded && !creationHint && !hasCriteria && ['', 'inbox', 'today', 'ready'].includes(filter) &&
              <QuickCapture title={capture} setTitle={setCapture} busy={busy} host={hosts.length ? hostName(owner) : undefined}
                create={title => inlineChange(owner, { action: 'create', fields: { title, planned: filter === 'today' ? today : null } })} />}
            {filter === 'ready' && !recurring && <small className="task-planning-note">
              {l('按优先级和截止时间推荐，选择任务后可自己处理或交给 Bot。', 'Ordered by priority and deadline. Take a task or assign it to a bot.')}
            </small>}
            {filter === 'today' && !recurring && views.overduePlan.length > 0 &&
              <Button variant="ghost" size="sm" onClick={() => setFilter('overduePlan')}>
                {l('回顾之前未完成的计划', 'Review past plans')} · {views.overduePlan.length}
              </Button>}
            {filtersOpen && (
              <div className="task-filters">
                <Select
                  ariaLabel={l('项目', 'Project')}
                  value={project || '-'}
                  options={[{ value: '-', label: l('所有项目', 'All projects') }, ...projectOptions]}
                  onValueChange={(v) => {
                    resetRuns()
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
                    resetRuns()
                    const id = v.startsWith('bot:') ? v.slice(4) : ''
                    setManual(v === 'manual')
                    setBot(id)
                    if (id && resourceHost(id) !== resourceHost(project)) setProject('')
                  }}
                />
                {!recurring && <Select
                  ariaLabel={l('按状态查看', 'View by status')}
                  value={filter || '-'}
                  options={statuses}
                  onValueChange={v => setFilter(v === '-' ? '' : v)}
                />}
                <Button variant="ghost" onClick={resetFilters}>
                  {l('清除筛选', 'Clear filters')}
                </Button>
              </div>
            )}

            {creationHint && !loadError && !hostEmpty && <Banner variant="warning">{creationHint}</Banner>}
            {filtered && !filtersOpen && (
              <div className="task-active-filters">
                {project && <Badge>{projectOptions.find(o => o.value === project)?.label ?? project}</Badge>}
                {bot && <Badge>{botOptions.find(o => o.value === 'bot:' + bot)?.label ?? bot}</Badge>}
                {manual && <Badge>{l('人工处理', 'Manual')}</Badge>}
                {!recurring && advanced && <Badge>{statuses.find(o => o.value === filter)?.label.replace(/^· /, '')}</Badge>}
                <Button size="sm" variant="ghost" onClick={resetFilters}>{l('清除筛选', 'Clear filters')}</Button>
              </div>
            )}
            {!loaded ? (
              !loadError && <p role="status">{l('正在加载任务…', 'Loading tasks…')}</p>
            ) : recurring && (ruleDraft || !(hostEmpty && offline)) ? (
              <RecurringOverview
                rows={recurringRows}
                rules={rules}
                filter={runFilter}
                setFilter={setRunFilter}
                limit={limit}
                setLimit={setLimit}
                draft={ruleDraft}
                setDraft={setRuleDraft}
                stale={stale}
                filtered={hasCriteria}
                reset={resetFilters}
                hosts={hosts}
                localName={hostName('')}
                bots={bots}
                loaded={loaded}
                active={active}
                refresh={refresh}
                view={openRow}
              />
            ) : !visible.length ? (
              <EmptyState
                icon={<LayersIcon size={30} />}
                title={emptyTitle}
                actions={hasCriteria || hostEmpty || offline || (filteredRows.length && needsAttention) ?
                  <Button onClick={() => {
                    resetFilters()
                    if (!hasCriteria) setRecurring(false)
                  }}>{hasCriteria ? l('清除筛选', 'Clear filters') : l('查看全部任务', 'View all tasks')}</Button>
                  : undefined}
                description={!recurring && !filteredRows.length && !hostEmpty && !offline && !hasCriteria
                  ? l('点击「＋」创建任务，可自己处理或交给 Bot。', 'Use + to create a manual task or choose a bot.') : undefined}
              />
            ) : (
              <TaskBoard
                key={filter + '/' + layout}
                visible={visible}
                busy={busy}
                canPlan={row => !stale(row.host ?? '')}
                onPlan={(row, planned) => inlineChange(row.host ?? '', {
                  action: 'edit', id: row.id, version: row.version, fields: { planned }
                })}
                tree={layout === 'tree'}
                relations={relations}
                board={layout === 'board'}
                filter={filter}
                progress={progress}
                progressByHost={progressByHost}
                bots={bots}
                projects={projects}
                hostName={hosts.length ? hostName : undefined}
                onSelect={openRow}
              />
            )}
          </>
        )}
      </div>

      </div>
      {active && confirmation && task && !busy && !readOnly && confirmation.version === task.version && (
        <ConfirmDialog title={confirmation.action === 'workflow' ? l('启动任务组', 'Start workflow') : ['backlog','cancel'].includes(confirmation.action) ? l('更改任务状态','Change task status') : confirmation.action === 'complete' ? l('直接完成','Mark done') : l('核对执行进度', 'Check progress')}
          confirmLabel={confirmation.action === 'workflow' ? l('确认启动', 'Start') : ['backlog','cancel'].includes(confirmation.action) ? l('确认','Confirm') : confirmation.action === 'complete' ? l('确认完成','Mark done') : confirmation.action === 'reconcile' ? l('结束等待', 'Stop waiting') : l('继续执行', 'Continue')}
          onClose={() => confirm(undefined)}
          onConfirm={() => void send(confirmation.action, { ...confirmation.extra, checked: true })}>
          {confirmation.message}
        </ConfirmDialog>
      )}

      {active && dialog && task && <TaskActionModal action={dialog} task={task}
        bots={bots.filter(b=>resourceHost(b.botId) === selectedHost)}
        busy={busy || readOnly} error={error}
        onClose={()=>{setDialog(undefined);setError('')}}
        onSubmit={extra=>void send(dialog,extra)} />}

      <TaskFormModal
        open={active && !!draft}
        draft={draft}
        rows={allRows.filter((t) => (t.host ?? '') === draftHost)}
        bots={bots.filter((b) => resourceHost(b.botId) === draftHost)}
        hostField={hosts.length > 0 && !draft?.id && !draft?.parent &&
          <label>
            {l('任务主机', 'Host')}
            <Select
              ariaLabel={l("执行主机", "Run on")}
              value={draftHost || 'local'}
              disabled={!!draft?.id || !!draft?.parent || busy}
              options={
                draftHost && !writable.some((h) => h.id === draftHost)
                  ? [
                      ...creatorOptions,
                      { value: draftHost, label: l('远程 · 离线，请选择主机', 'Remote offline · select a host'), disabled: true }
                    ]
                  : creatorOptions
              }
              onValueChange={(v) => {
                if ((draft?.bot || draft?.depends?.length) &&
                    !window.confirm(l('切换主机会清空执行人和前置任务，继续吗？','Changing host clears assignee and dependencies. Continue?'))) return
                setDraftHost(v === 'local' ? '' : v)
                edit({ ...draft, bot: '', parent: null, depends: [] })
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
        onSubmit={(action, command, again) => void send(action, command, again)}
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
