import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  buildTaskPromptContext,
  formatTaskPrompt,
  isRecurringSchedule,
  taskOperation,
  type TaskCommand,
  type TaskRecord,
  type TaskSessionMirror
} from '@harbor/contracts'
import { PageSlotPortal, type PageSelection, type PeerHost, usePageShellSlots, useReleaseState } from '../../plugin-api/index.js'
import {
  Banner,
  BoardIcon,
  Button,
  CalendarIcon,
  CloseIcon,
  ConfirmDialog,
  DropdownMenu,
  EmptyState,
  LayersIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  Tooltip,
  TooltipProvider,
  type DropdownMenuItemSpec,
  useI18n,
  useOverlayHistory
} from '../../design-system/index.js'
import { type HostedTask, tasks as taskApi, useTaskList } from '../../state-tasks/index.js'
import { RecurringOverview } from './RecurringOverview.js'
import { localDay, taskKey } from './task-planning.js'
import { TaskListTitle, TaskLists, useTaskLists } from './TaskLists.js'
import { TaskTree, taskPath } from './TaskTree.js'
import { TaskBoard } from './TaskBoard.js'
import { TaskDetail } from './TaskDetail.js'
import { TaskSyncLogDrawer } from './TaskSyncLogDrawer.js'
import {
  TaskInlineCreateCard,
  TaskInlineEditCard,
  type EditDraft,
  type InlineCreateInitial
} from './TaskInlineCard.js'
import {
  canEditTask,
  dependenciesOf,
  descendantAttention,
  duplicateTaskFields,
  needsAttention,
  newestTaskFirst,
  recurringRuleId,
  sessionTargets,
  targetLabel,
  taskSessionIds,
  taskView,
  type TaskLinkedSessionOption
} from './task-view.js'

const VALID_LISTS = new Set(['inbox', 'today', 'upcoming', 'anytime', 'in_progress', 'logbook', 'recurring', 'archive'])

function readSelection(key?: string) {
  if (!key) return
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    const id = (value: unknown, fallback = '') =>
      typeof value === 'string' && value.length <= 256 ? value : fallback
    const rawFilter = id(saved.filter, 'today')
    return {
      selected:
        typeof saved.selected === 'string' && saved.selected.trim()
          ? saved.selected.trim()
          : Number.isSafeInteger(saved.selected) && saved.selected > 0
            ? String(saved.selected)
            : undefined,
      host: id(saved.selectedHost),
      filter: VALID_LISTS.has(rawFilter) ? rawFilter : 'today',
      layout: saved.layout === 'tree' || saved.layout === 'board' ? String(saved.layout) : 'list',
      recurring: saved.showRecurring === true || rawFilter === 'recurring'
    }
  } catch {
    return
  }
}

export interface Props {
  onAttentionChange?: (count: number) => void
  storageKey?: string
  active: boolean
  request?: { id: string; host?: string }
  hosts?: readonly PeerHost[]
  localName?: string
  defaultHost?: string
  assignees?: readonly { readonly id: string; readonly name: string; readonly host: string; readonly agentKind?: string | null; readonly supportedSafetyModes?: readonly import('@harbor/contracts').PermissionTier[]; readonly nativeLaunchModes?: readonly import('@harbor/contracts').AgentConfigChoice[] }[]
  sessions?: readonly TaskLinkedSessionOption[]
  onOpenSession?: (sessionId: string) => void
  onOpenSettings?: (section: string) => void
  resolveSessionMirror?: (sessionId: string) => TaskSessionMirror | undefined
}

export function TaskCenter({
  storageKey,
  onAttentionChange,
  active,
  request,
  hosts = [],
  localName,
  defaultHost: _defaultHost = '',
  assignees = [],
  sessions = [],
  onOpenSession,
  onOpenSettings,
  resolveSessionMirror
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const shellSlots = usePageShellSlots()

  const [saved] = useState(() => readSelection(storageKey))
  const body = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const notes = useRef(new Map<string, string>())

  const [runFilter, setRunFilter] = useReleaseState('runFilter', 'all')
  const [limit, setLimit] = useReleaseState('runLimit', 30)
  const [ruleDraft, setRuleDraft] = useState<Partial<HostedTask>>()

  // Secondary activity drawer target (only opened on demand via "Activity & dependencies…")
  const [drawerId, setDrawerId] = useReleaseState<string | undefined>('drawerId', saved?.selected ?? undefined)
  const [drawerHost, setDrawerHost] = useReleaseState('drawerHost', saved?.host ?? '')
  useOverlayHistory(Boolean(active && shellSlots && drawerId), () => {
    closeDrawer()
    return true
  })
  const [syncLogOpen, setSyncLogOpen] = useState(false)

  const [trail, setTrail] = useState<PageSelection[]>([])
  const navigation = active ? shellSlots?.navigation : undefined
  const selection = navigation ? navigation.selection : trail.at(-1)
  const depth = navigation?.depth ?? trail.length
  const drafts = useRef(new Map<string, EditDraft>())
  const detail = useRef<HTMLDivElement>(null)
  const detailPositions = useRef(new WeakMap<PageSelection, { top: number; control?: string }>())
  const anchor = useRef<{ key: string; index: number; top: number; focus: HTMLElement | null } | null>(null)
  const [notice, setNotice] = useState('')
  const [createOwner, setCreateOwner] = useState<string>()
  const [creating, setCreating] = useState<InlineCreateInitial | null>(null)

  const [query, search] = useReleaseState('query', '')
  const [searchOpen, setSearchOpen] = useState(false)
  const [subFilter, setSubFilter] = useReleaseState<'all' | 'important' | 'linked'>('subFilter', 'all')
  const [filter, setFilter] = useReleaseState('filter', saved?.filter ?? 'today')
  const [layout, setLayout] = useReleaseState('layout', saved?.layout ?? 'list')
  const [showRecurring, setRecurring] = useReleaseState('recurring', saved?.recurring ?? false)
  const [note, setNote] = useReleaseState('note', '')
  const [lastRequest, rememberRequest] = useReleaseState<typeof request>('lastRequest', undefined)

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

  const [confirmation, confirm] = useState<{
    task: HostedTask
    message: string
    action: TaskCommand['action']
    extra: Partial<TaskCommand>
  }>()
  const [undoToast, setUndoToast] = useState<{ host: string; id: string; title: string } | null>(null)
  const [sendToast, setSendToast] = useState<string | null>(null)
  const undoTimerRef = useRef<number | undefined>(undefined)
  const sendTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
      if (sendTimerRef.current) window.clearTimeout(sendTimerRef.current)
    }
  }, [])

  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const inFlight = useRef(new Set<string>())
  const errorKey = drawerId ?? selection?.id ?? ''
  const [navigationError, setNavigationError] = useState('')
  const [errors, setErrors] = useState(new Map<string, string>())
  const error = errors.get(errorKey) ?? ''
  function setError(message: string) {
    setErrors(previous => {
      if ((previous.get(errorKey) ?? '') === message) return previous
      const next = new Map(previous)
      if (message) next.set(errorKey, message)
      else next.delete(errorKey)
      return next
    })
  }

  const { rows: allRows, loaded, loadError, refresh, stale, disabled, applyTask, removeTask } = useTaskList(
    active,
    drawerId ?? selection?.id,
    drawerHost,
    hosts
  )
  const currentSelection = useRef(selection)
  currentSelection.current = selection
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const allRowsRef = useRef(allRows)
  allRowsRef.current = allRows

  const hostName = (id: string) =>
    id ? (hosts.find((h) => h.id === id)?.name ?? l('离线', 'Offline')) : (localName ?? l('本机', 'This computer'))
  const hasPeers = hosts.length > 0
  const displayAssignees = useMemo(
    () =>
      assignees.map((a) => ({
        ...a,
        name: hasPeers && a.host ? `${a.name} · ${hostName(a.host)}` : a.name
      })),
    [assignees, hasPeers, hosts, localName]
  )
  const displaySessions = useMemo(
    () =>
      sessions.map((s) => ({
        ...s,
        scopeName: hasPeers || s.host
          ? [s.scopeName, s.host ? hosts.find(peer => peer.id === s.host)?.name ?? s.host : hostName(''),
              hosts.some(peer => peer.id === s.host && peer.offline) ? l('离线', 'Offline') : undefined]
              .filter(Boolean).join(' · ')
          : s.scopeName
      })),
    [sessions, hasPeers, hosts, localName]
  )
  const botName = (botId: string) => displayAssignees.find((a) => a.id === botId)?.name
  const sessionsById = useMemo(
    () => new Map(displaySessions.map((s) => [s.id, s])),
    [displaySessions]
  )

  const buildSessionSnapshot = (sid: string) => {
    const meta = sessions.find((s) => s.id === sid)
    if (!meta) return undefined
    return {
      hostId: meta.host || undefined,
      hostName: meta.host ? hostName(meta.host) : (localName ?? undefined),
      scopeName: meta.scopeName || undefined,
      title: meta.title || undefined,
      kind: meta.kind,
      lastState: meta.mirror.state
    }
  }

  const scopedHost = false
  const unavailable = false

  useLayoutEffect(() => {
    if (!active || !storageKey) return
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          selected: drawerId,
          selectedHost: drawerHost,
          filter,
          layout,
          showRecurring
        })
      )
    } catch {
      /* Ignore restricted sessionStorage */
    }
  }, [active, storageKey, drawerId, drawerHost, filter, layout, showRecurring])

  const workingCount = allRows.filter(
    (row) => !row.archived && !isRecurringSchedule(row.schedule) && row.status === 'in_progress'
  ).length
  useEffect(() => {
    if (active && loaded) onAttentionChange?.(workingCount)
  }, [active, loaded, workingCount, onAttentionChange])

  const filteredRows = allRows
  const initialHost = ''
  const disabledText = l('任务管理已停用', 'Task management is disabled')
  const creationHint = disabled('')
    ? disabledText
    : stale('')
      ? l('设备未连接', 'Device offline')
      : ''

  useEffect(() => {
    if (!active || !loaded || !request || request === lastRequest) return
    rememberRequest(request)
    const target = allRows.find((r) => (r.host ?? '') === (request.host ?? '') && r.id === request.id)
    if (isRecurringSchedule(target?.schedule)) {
      setRecurring(true)
      if (depth) back(depth)
    } else if (target) {
      openTask(target)
    }
  }, [request, allRows, active, loaded])

  const { views, visible: baseVisible, matches, progress, progressByHost, relations } = taskView(
    filteredRows,
    query,
    filter,
    today
  )
  const recurringRows = matches.filter((t) => recurringRuleId(t))
  const rules = recurringRows.filter((t) => isRecurringSchedule(t.schedule) && !t.archived).sort(newestTaskFirst)
  const lists = useTaskLists(views, rules.length)
  const activeListKey = showRecurring ? 'recurring' : filter === 'archive' ? 'logbook' : filter
  const current = lists.find((item) => item.value === activeListKey) ?? lists[1]!

  // Apply secondary quick pill filter (All / Important / Linked sessions)
  const visible = baseVisible.filter((t) => {
    if (subFilter === 'important') {
      const dueUrgent = t.due != null && localDay(new Date(t.due)) <= today
      return t.priority <= 1 || dueUrgent
    }
    if (subFilter === 'linked') {
      return taskSessionIds(t).length > 0 || Boolean(t.assigneeBotId)
    }
    return true
  })
  const selected = selection && allRows.find(row => row.id === selection.id && (row.host ?? '') === selection.host)
  const path = selected ? taskPath(allRows, selected) : []
  const children = selected ? allRows.filter(row => row.parent === selected.id && row.host === selected.host) : []
  const mirrorOptions = { sessionsById, resolveMirror: resolveSessionMirror, botName, locale }
  const attention = descendantAttention(relations.byKey, mirrorOptions)
  const pendingSessions = selected && children.length
    ? sessionTargets(selected, mirrorOptions, attention.get(taskKey(selected))).filter(needsAttention)
    : []
  const count = selected && progress.get(selected.id)
  const comments = selected?.history.flatMap(event => {
    const entry = taskOperation(event)
    return entry?.action === 'comment' && entry.note ? [entry.note] : []
  }) ?? []

  function back(steps = 1) {
    if (navigation) navigation.back(steps)
    else setTrail(previous => previous.slice(0, -steps))
  }

  function openTask(row: HostedTask, sessionId?: string, source = row) {
    setNavigationError('')
    const target = { id: row.id, host: row.host ?? '', sessionId }
    if (selection && !selection.sessionId && body.current) {
      const focused = document.activeElement
      const control = focused instanceof HTMLElement && detail.current?.contains(focused)
        ? focused.dataset.taskTarget
        : undefined
      detailPositions.current.set(selection, { top: body.current.scrollTop, control })
    }
    if (!selection && body.current) {
      const cards = [...body.current.querySelectorAll<HTMLElement>('[data-task-id]')]
      const index = cards.findIndex(card => card.dataset.taskId === taskKey(source))
      if (index >= 0) anchor.current = {
        key: taskKey(source), index, top: body.current.scrollTop,
        focus: sessionId ? cards[index]?.closest('.task-row')?.querySelector('.task-bot-pill') ?? null : null
      }
    }
    closeDrawer()
    if (navigation) {
      if (!navigation.open(target)) {
        if (!selection) anchor.current = null
        setNavigationError(l('会话不可用，请检查主机连接或访问权限', 'Session unavailable. Check the host connection or permissions.'))
      }
    } else if (sessionId) onOpenSession?.(sessionId)
    else setTrail(previous => [...previous, target])
  }

  useLayoutEffect(() => {
    if (!active) return
    setNavigationError('')
    if (selection) {
      setNotice('')
      if (!selection.sessionId) {
        const saved = detailPositions.current.get(selection)
        if (body.current) body.current.scrollTop = saved?.top ?? 0
        const controls = detail.current?.querySelectorAll<HTMLElement>('[data-task-target]')
        const target = saved?.control && controls
          ? [...controls].find(item => item.dataset.taskTarget === saved.control)
          : undefined
        const focus = target ?? detail.current
        focus?.focus({ preventScroll: true })
      }
      return
    }
    const saved = anchor.current
    const container = body.current
    if (!container || !saved) return
    anchor.current = null
    const cards = [...container.querySelectorAll<HTMLElement>('[data-task-id]')]
    const card = cards.find(item => item.dataset.taskId === saved.key)
    if (!card) {
      const row = allRows.find(item => taskKey(item) === saved.key)
      const destination = !row ? l('任务已不可用', 'Task unavailable')
        : row.archived ? l('日志 · 已归档', 'Logbook · Archived')
          : ['done', 'cancelled'].includes(row.status) ? l('日志', 'Logbook')
            : l('随时', 'Anytime')
      setNotice(row ? l('任务已移出当前视图，可在此查看 · ', 'Task moved out of this view · ') + destination : destination)
    }
    container.scrollTop = saved.top
    const target = card && saved.focus?.isConnected ? saved.focus : card ?? cards[Math.min(saved.index, cards.length - 1)] ?? container
    target.focus({ preventScroll: true })
    target.scrollIntoView?.({ block: 'nearest' })
  }, [active, selection])

  function startDraft(initial: InlineCreateInitial, owner?: HostedTask) {
    if (creating) {
      setError(l('请先完成或取消当前新建草稿', 'Finish or cancel the current draft first'))
      return
    }
    setCreateOwner(owner?.id)
    setCreating(initial)
    shellSlots?.onNavigate?.()
    if (body.current) body.current.scrollTop = 0
  }

  const knownTags = Array.from(new Set(allRows.flatMap((r) => r.tags))).slice(0, 24)

  function openCreateCard(extra: InlineCreateInitial = {}) {
    if (creationHint) {
      setError(creationHint)
      return
    }
    setError('')
    if (showRecurring) {
      setRuleDraft({
        host: initialHost,
        schedule: {
          at: Date.now() + 86_400_000,
          recurrence: {
            mode: 'calendar',
            frequency: 'weekdays',
            timeOfDay: '09:00',
            missedPolicy: 'catch_up_once'
          }
        }
      })
      return
    }
    if (filter === 'logbook' || filter === 'archive') {
      setFilter('today')
    }
    if (creating) {
      if (createOwner) {
        const owner = allRows.find(row => row.id === createOwner)
        if (owner) openTask(owner)
        else setCreateOwner(undefined)
      }
      return
    }
    setCreateOwner(undefined)
    const defaultPlanned =
      extra.planned !== undefined
        ? extra.planned
        : filter === 'today'
          ? today
          : filter === 'upcoming'
            ? (() => {
                const d = new Date()
                d.setDate(d.getDate() + 1)
                return localDay(d)
              })()
            : null
    setCreating({
      planned: defaultPlanned,
      priority: subFilter === 'important' ? 1 : 2,
      ...extra
    })
    body.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // Keyboard shortcuts (`N` to quick-add inline, `/` to search, `Escape` to dismiss)
  useEffect(() => {
    if (!active || selection?.sessionId) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return
      const target = e.target instanceof HTMLElement ? e.target : null
      const inEditable = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable ||
            target.closest('.hb-modal, .hb-popover__content, .hb-menu__content'))
      )
      if (!selection && !inEditable && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if ((e.key === 'n' || e.key === 'N') && !creating && drawerId === undefined) {
          e.preventDefault()
          openCreateCard()
        } else if (e.key === '/' && drawerId === undefined) {
          e.preventDefault()
          setSearchOpen(true)
          queueMicrotask(() => searchInputRef.current?.focus())
        }
      }
      if (e.key === 'Escape' && drawerId !== undefined && !confirmation) {
        closeDrawer()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  function chooseList(value: string) {
    setError('')
    setSubFilter('all')
    setNotice('')
    setNavigationError('')
    closeDrawer()
    setRecurring(value === 'recurring')
    if (value !== 'recurring') {
      setFilter(value)
    }
    if (body.current) body.current.scrollTop = 0
    shellSlots?.onNavigate?.()
  }

  function openDrawer(id: string, host: string) {
    setDrawerHost(host)
    setDrawerId(id)
    setNote(notes.current.get(host + ':' + id) ?? '')
    setError('')
  }

  function closeDrawer() {
    confirm(undefined)
    setDrawerId(undefined)
    setDrawerHost('')
  }

  async function mutateTaskRecord(
    _host: string,
    command: TaskCommand,
    options?: { confirmed?: boolean; target?: HostedTask }
  ): Promise<TaskRecord | null> {
    if (!mounted.current) return null
    const target = options?.target
    if (!options?.confirmed && target && (command.action === 'cancel' || command.action === 'delete')) {
      const message =
        command.action === 'delete'
          ? l('永久删除后不可恢复，确认删除这条已归档任务？', 'Permanently delete this archived task? This cannot be undone.')
          : l('确定取消这项任务？', 'Cancel this task?')
      confirm({ task: target, message, action: command.action, extra: command })
      return null
    }
    const targetHost = ''
    if (stale(targetHost)) {
      setError(disabled(targetHost) ? disabledText : l('设备未连接', 'Device offline'))
      return null
    }
    const latestForId =
      command.id !== undefined
        ? allRowsRef.current.find((r) => String(r.id) === String(command.id))
        : undefined
    const resolvedVersion =
      command.version !== undefined && latestForId && latestForId.version > command.version
        ? latestForId.version
        : command.version
    const withVersion: TaskCommand =
      resolvedVersion !== undefined ? { ...command, version: resolvedVersion } : command
    const enrichedCommand: TaskCommand =
      withVersion.action === 'link' && withVersion.sessionId && !withVersion.sessionSnapshot
        ? (() => {
            const snap = buildSessionSnapshot(withVersion.sessionId)
            return snap ? { ...withVersion, sessionSnapshot: snap } : withVersion
          })()
        : withVersion
    const lockKey = enrichedCommand.id !== undefined ? `${targetHost}:${enrichedCommand.id}` : `${targetHost}:create`
    if (inFlight.current.has(lockKey)) return null
    inFlight.current.add(lockKey)
    setPendingKeys(new Set(inFlight.current))
    setError('')
    try {
      const res = await taskApi.change(enrichedCommand, targetHost)
      if (!mounted.current) return null
      if (!res.ok) {
        setError(res.error.message)
        return null
      }
      if (enrichedCommand.action === 'delete' && enrichedCommand.id !== undefined) {
        allRowsRef.current = allRowsRef.current.filter((r) => String(r.id) !== String(enrichedCommand.id))
        removeTask(targetHost, enrichedCommand.id)
        if (drawerId === String(enrichedCommand.id)) closeDrawer()
      } else {
        const updated = { ...res.value, id: String(res.value.id) }
        const idx = allRowsRef.current.findIndex((r) => String(r.id) === updated.id)
        allRowsRef.current =
          idx >= 0
            ? allRowsRef.current.map((r, i) => (i === idx ? updated : r))
            : [updated, ...allRowsRef.current]
        applyTask(targetHost, res.value)
      }
      if (currentSelection.current === selection) void refresh(targetHost)
      return res.value
    } finally {
      inFlight.current.delete(lockKey)
      if (mounted.current) setPendingKeys(new Set(inFlight.current))
    }
  }

  async function mutateTask(
    host: string,
    command: TaskCommand,
    options?: { confirmed?: boolean; target?: HostedTask }
  ): Promise<boolean> {
    return (await mutateTaskRecord(host, command, options)) !== null
  }

  async function handleSendTaskToSession(taskId: string, sessionId: string) {
    if (!mounted.current) return
    const latest = allRowsRef.current.find((r) => String(r.id) === String(taskId))
    if (!latest) return
    const ctx = buildTaskPromptContext(allRowsRef.current, latest, (sid) => {
      const live = resolveSessionMirror?.(sid)?.preview
      if (live) return live
      return sessionsById.get(sid)?.mirror.preview
    })
    const prompt = formatTaskPrompt(latest, ctx)
    setError('')
    const res = await taskApi.sendToSession(sessionId, prompt)
    if (!mounted.current) return
    if (!res.ok) {
      setError(res.error.message)
      return
    }
    if (sendTimerRef.current) window.clearTimeout(sendTimerRef.current)
    setSendToast(l('已将任务内容发送到会话', 'Sent task details to session'))
    sendTimerRef.current = window.setTimeout(() => setSendToast(null), 3500)
  }

  async function handleCompleteWithUndo(row: HostedTask) {
    const host = row.host ?? ''
    const ok = await mutateTask(host, {
      action: 'complete',
      id: row.id,
      version: row.version
    })
    if (!ok || !mounted.current) return
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    setUndoToast({ host, id: row.id, title: row.title })
    undoTimerRef.current = window.setTimeout(() => {
      setUndoToast(null)
    }, 5500)
  }

  async function handleUndoComplete() {
    if (!undoToast) return
    const { host, id } = undoToast
    setUndoToast(null)
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    const latest = allRows.find((r) => (r.host ?? '') === host && r.id === id)
    await mutateTask(host, {
      action: 'reopen',
      id,
      ...(latest ? { version: latest.version } : {})
    })
  }

  const drawerRecord =
    drawerId !== undefined ? allRows.find((t) => (t.host ?? '') === drawerHost && t.id === drawerId) : undefined
  const drawerRows = allRows.filter((t) => (t.host ?? '') === drawerHost)
  const drawerProgress = progressByHost.get(drawerHost) ?? new Map()
  const drawerReadOnly = stale(drawerHost)
  const drawerReferenced =
    !!drawerRecord &&
    drawerRows.some((t) => t.id !== drawerRecord.id && (t.parent === drawerRecord.id || t.depends.includes(drawerRecord.id)))

  const hasCriteria = Boolean(query.trim() || subFilter !== 'all')
  const offline = unavailable || Boolean(scopedHost && stale(initialHost))
  const hostEmpty = false
  const emptyTitle = offline
    ? creationHint
    : hostEmpty
      ? l('该主机暂无任务', 'No tasks on this host')
      : hasCriteria
        ? l('没有符合筛选条件的任务', 'No matching tasks')
        : filter === 'today'
          ? l('今天还没有安排事项', 'Nothing scheduled for Today')
          : filter === 'inbox'
            ? l('收件箱已清空', 'Inbox is clear')
            : filter === 'upcoming'
              ? l('暂无即将到来的计划', 'No upcoming plans')
              : l('暂无任务', 'No tasks')

  const mobileOverflowItems: DropdownMenuItemSpec[] = [
    {
      id: 'search',
      label: searchOpen ? l('收起搜索', 'Hide search') : l('搜索任务', 'Search tasks'),
      onSelect: () => {
        const next = !searchOpen
        setSearchOpen(next)
        if (next) queueMicrotask(() => searchInputRef.current?.focus())
        else search('')
      }
    },
    ...(showRecurring
      ? []
      : [
          {
            id: 'layout-list',
            label: layout === 'list' ? '✓ ' + l('列表视图', 'List view') : l('列表视图', 'List view'),
            onSelect: () => setLayout('list')
          },
          {
            id: 'layout-board',
            label: layout === 'board' ? '✓ ' + l('看板视图', 'Board view') : l('看板视图', 'Board view'),
            onSelect: () => setLayout('board')
          },
          {
            id: 'layout-tree',
            label: layout === 'tree' ? '✓ ' + l('层级视图', 'Hierarchy view') : l('层级视图', 'Hierarchy view'),
            onSelect: () => setLayout('tree')
          }
        ]),
    {
      id: 'sync-log',
      label: l('同步与合并记录…', 'Sync & merge log…'),
      onSelect: () => setSyncLogOpen(true)
    }
  ]

  const filterPills = !showRecurring && filter !== 'logbook' && filter !== 'archive' ? (
    <div className="task-subfilters" role="tablist" aria-label={l('快速筛选', 'Quick filters')}>
      {(
        [
          ['all', l('全部', 'All')],
          ['important', l('重要', 'Important')],
          ['linked', l('关联会话', 'Linked sessions')]
        ] as const
      ).map(([key, label]) => (
        <button
          type="button"
          role="tab"
          key={key}
          className="task-subfilter-pill"
          aria-selected={subFilter === key}
          data-active={subFilter === key || undefined}
          onClick={() => setSubFilter(key)}
        >
          {label}
        </button>
      ))}
    </div>
  ) : !showRecurring && (filter === 'logbook' || filter === 'archive') ? (
    <div className="task-subfilters" role="tablist" aria-label={l('日志范围', 'Logbook scope')}>
      <button
        type="button"
        role="tab"
        className="task-subfilter-pill"
        aria-selected={filter === 'logbook'}
        data-active={filter === 'logbook' || undefined}
        onClick={() => setFilter('logbook')}
      >
        {l('已结束', 'Completed')}
      </button>
      <button
        type="button"
        role="tab"
        className="task-subfilter-pill"
        aria-selected={filter === 'archive'}
        data-active={filter === 'archive' || undefined}
        onClick={() => setFilter('archive')}
      >
        {l('已归档', 'Archived')}
      </button>
    </div>
  ) : null

  const newTaskHeaderBtn = (
    <Button
      size="sm"
      variant="ghost"
      disabled={!!creationHint || (showRecurring && !!ruleDraft)}
      aria-label={showRecurring ? l('新建循环规则', 'New recurring rule') : l('新建任务', 'New task')}
      title={showRecurring ? l('新建循环规则', 'New recurring rule') : l('新建任务', 'New task')}
      onClick={() => {
        openCreateCard()
        shellSlots?.onNavigate?.()
      }}
    >
      <PlusIcon size={16} aria-hidden />
    </Button>
  )

  function renderEditor(row: HostedTask) {
    const host = row.host ?? ''
    const rowRows = allRows.filter((r) => (r.host ?? '') === host)
    const isBlocked = dependenciesOf(rowRows, row).length > 0
    const linkedRule = row.sourceRuleId
      ? allRows.find((r) => r.id === row.sourceRuleId && !r.archived && isRecurringSchedule(r.schedule))
      : undefined
    return (
      <TaskInlineEditCard
        key={taskKey(row)}
        task={row}
        today={today}
        assignees={displayAssignees}
        sessions={displaySessions}
        sessionsById={sessionsById}
        knownTags={knownTags}
        sourceRuleRecurrence={linkedRule?.schedule?.recurrence}
        botName={botName}
        resolveSessionMirror={resolveSessionMirror}
        blocked={isBlocked}
        readOnly={stale(host)}
        busy={pendingKeys.has(taskKey(row))}
        error={error}
        onToggleComplete={() => {
          if (row.status === 'done' || row.status === 'cancelled') {
            void mutateTask(host, { action: 'reopen', id: row.id, version: row.version })
          } else {
            void handleCompleteWithUndo(row)
          }
        }}
        onSaveFields={(fields) =>
          mutateTask(host, {
            action: 'edit',
            id: row.id,
            version: row.version,
            fields
          })
        }
        onCommand={(action, extra) => {
          void mutateTask(
            host,
            { action, id: row.id, version: row.version, ...extra },
            { target: row }
          )
        }}
        onOpenSession={id => openTask(row, id)}
        onSendToSession={id => handleSendTaskToSession(row.id, id)}
        onOpenActivity={() => { if (currentSelection.current === selection) openDrawer(row.id, host) }}
        onAddSubtask={() => startDraft({ parent: row.id, planned: row.planned ?? null }, row)}
        onDuplicate={() => startDraft(duplicateTaskFields(row), row)}
        onCollapse={() => { if (currentSelection.current === selection) back() }}
        drafts={drafts.current}
      />
    )
  }

  const listName = filter === 'archive' && !showRecurring ? l('已归档', 'Archived') : current.label
  const listsNav = <TaskLists lists={lists} current={current} choose={chooseList} />
  const sidebar = selected && selection ? (
    <TaskTree key={path[0]?.id} path={path} rows={allRows} list={listName} selection={selection}
      sessions={displaySessions} sessionsById={sessionsById} resolveMirror={resolveSessionMirror}
      progress={progress} error={selection.sessionId ? navigationError || error : undefined}
      canChange={row => canEditTask(row) && !stale(row.host ?? '') && !pendingKeys.has(taskKey(row))}
      onLink={(row, sessionId, link) => void mutateTask(row.host ?? '', {
        action: link ? 'link' : 'unlink', id: row.id, version: row.version, sessionId
      })}
      onCreate={row => {
        if (row.id !== selected.id || selection.sessionId) openTask(row)
        startDraft({ parent: row.id, planned: row.planned ?? null }, row)
      }}
      onOpen={openTask} onList={() => back(depth)} />
  ) : listsNav
  const breadcrumbs = (
    <div className="task-path">
      <button type="button" aria-label={l('返回', 'Back')} onClick={() => back()}>←</button>
      <DropdownMenu items={[
        { id: 'list', label: listName, onSelect: () => back(depth) },
        ...path.map(row => ({ id: taskKey(row), label: row.title, onSelect: () => openTask(row) }))
      ]} trigger={<button type="button" aria-label={l('任务路径', 'Task path')}>
        {selection?.sessionId ? '…' : selected?.title ?? listName}
      </button>} />
    </div>
  )

  const headerOverflowMenu = (
    <DropdownMenu
      items={mobileOverflowItems}
      tooltip={l('视图与搜索', 'View & search')}
      trigger={
        <Button
          size="sm"
          variant="ghost"
          aria-label={l('视图与搜索', 'View & search')}
        >
          <MoreIcon size={17} />
        </Button>
      }
    />
  )

  return (
    <TooltipProvider>
    <section
      data-plugin-busy={pendingKeys.size > 0 || undefined}
      data-in-shell={shellSlots ? 'true' : undefined}
      hidden={!active}
      aria-label={showRecurring ? l('循环任务', 'Recurring tasks') : l('任务中心', 'Tasks')}
      className="hb-tasks task-page"
    >
      {shellSlots && active ? (
        <>
          <PageSlotPortal slot={shellSlots.sidebarHeader}>{!selection && newTaskHeaderBtn}</PageSlotPortal>
          <PageSlotPortal slot={shellSlots.sidebarBody}>{sidebar}</PageSlotPortal>
          <PageSlotPortal slot={shellSlots.topbarTitle}>
            {selection ? breadcrumbs : <TaskListTitle lists={lists} current={current} choose={chooseList} compact />}
          </PageSlotPortal>
          <PageSlotPortal slot={shellSlots.topbarActions}>
            {!selection && <div className="task-topbar-actions">{filterPills}{headerOverflowMenu}</div>}
          </PageSlotPortal>
        </>
      ) : !shellSlots && sidebar}

      <div className="task-work">
        <div className="task-page-body" ref={body} tabIndex={-1}>
          {!shellSlots && selection && breadcrumbs}
          {notice && <div className="task-moved" role="status">{notice}</div>}
          {navigationError && <Banner variant="warning">{navigationError}</Banner>}
          {loadError && (
            <Banner variant="danger">{loadError.replaceAll('Task management is disabled', disabledText)}</Banner>
          )}

          {!selection && (!shellSlots || searchOpen || query.length > 0) && (
            <header className="task-canvas-header">
              {!shellSlots && (
                <div className="task-canvas-header__main">
                  <TaskListTitle lists={lists} current={current} choose={chooseList} />
                  {filterPills}
                  <div className="task-canvas-header__actions">
                    <div className="task-mobile-menu">{headerOverflowMenu}</div>
                  </div>
                </div>
              )}

              {(searchOpen || query.length > 0) && (
              <div className="task-search">
                <SearchIcon size={15} aria-hidden />
                <input
                  ref={searchInputRef}
                  type="search"
                  aria-label={l('搜索', 'Search')}
                  placeholder={l('搜索标题、备注、检查项、标签…', 'Search title, notes, checklist, tags…')}
                  value={query}
                  onChange={(e) => {
                    search(e.target.value)
                    setRunFilter('all')
                    setLimit(30)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      search('')
                      setSearchOpen(false)
                    }
                  }}
                />
                <Tooltip content={l('关闭搜索', 'Close search')}>
                  <button
                    type="button"
                    className="task-search__close"
                    aria-label={l('关闭搜索', 'Close search')}
                    onClick={() => {
                      search('')
                      setSearchOpen(false)
                    }}
                  >
                    <CloseIcon size={13} />
                  </button>
                </Tooltip>
              </div>
              )}
            </header>
          )}

          {error && !selected && (!creating || createOwner) && drawerId === undefined && <Banner variant="danger">{error}</Banner>}
          {creationHint && !loadError && !hostEmpty && <Banner variant="warning">{creationHint}</Banner>}

          <div className="task-create-slot" hidden={createOwner !== selected?.id || (showRecurring && !selected)}>
          {creating && (
            <TaskInlineCreateCard
              initial={creating}
              today={today}
              assignees={displayAssignees}
              sessions={displaySessions}
              knownTags={knownTags}
              busy={pendingKeys.has(':create')}
              error={error}
              onCancel={() => {
                setCreating(null)
                setError('')
              }}
              onCreate={async (fields, keepOpen, recurrence) => {
                const sessionRefs: Record<string, NonNullable<ReturnType<typeof buildSessionSnapshot>>> = {}
                for (const sid of fields.sessionIds ?? []) {
                  const snap = buildSessionSnapshot(sid)
                  if (snap) sessionRefs[sid] = snap
                }
                const ok = await mutateTask('', {
                  action: 'create',
                  fields: Object.keys(sessionRefs).length ? { ...fields, sessionRefs } : fields,
                  ...(recurrence ? { recurrence, keepCurrentInstance: true } : {})
                })
                if (ok && !keepOpen) {
                  setCreating(null)
                }
                return ok
              }}
              onCreateAndStart={async (fields, recurrence) => {
                const sessionRefs: Record<string, NonNullable<ReturnType<typeof buildSessionSnapshot>>> = {}
                for (const sid of fields.sessionIds ?? []) {
                  const snap = buildSessionSnapshot(sid)
                  if (snap) sessionRefs[sid] = snap
                }
                const created = await mutateTaskRecord('', {
                  action: 'create',
                  fields: Object.keys(sessionRefs).length ? { ...fields, sessionRefs } : fields,
                  ...(recurrence ? { recurrence, keepCurrentInstance: true } : {})
                })
                if (!created) return false
                setCreating(null)
                await mutateTask('', { action: 'start', id: created.id, version: created.version })
                return true
              }}
            />
          )}
          </div>
          {selection && (
            <div className="task-editor" ref={detail} tabIndex={-1}>
              {selected ? <>
                {renderEditor(selected)}
                {pendingSessions.length > 0 && <section className="task-attention">
                  <h3>{l('待处理会话', 'Sessions needing attention')} · {pendingSessions.length}</h3>
                  {pendingSessions.map(item => (
                    <button type="button" key={item.id} data-task-target={'attention:' + item.id}
                      onClick={() => openTask(item.owner, item.id)}>
                      {targetLabel(item)}
                    </button>
                  ))}
                </section>}
                {children.length > 0 && <section>
                  <h3>{l('子任务', 'Subtasks')} {count && `${count.done}/${count.total}`}</h3>
                  {children.map(child => <button type="button" key={child.id} data-task-target={'child:' + child.id}
                    onClick={() => openTask(child)}>{child.title}</button>)}
                </section>}
                {comments.length > 0 && <section>
                  <h3>{l('已有备注', 'Notes')}</h3>
                  {comments.map((comment, index) => <p key={index}>{comment}</p>)}
                </section>}
              </> : loaded && <Banner variant="warning">{l('任务已不可用', 'Task unavailable')}</Banner>}
            </div>
          )}
          <div className="task-results" hidden={!!selection}>
          {!loaded ? (
            !loadError && <p role="status">{l('正在加载任务…', 'Loading tasks…')}</p>
          ) : showRecurring && (ruleDraft || !(hostEmpty && offline)) ? (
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
              filtered={Boolean(query.trim())}
              reset={() => {
                search('')
                setSubFilter('all')
              }}
              hosts={hosts}
              localName={hostName('')}
              assignees={displayAssignees}
              knownTags={knownTags}
              archivedRules={matches.filter((t) => isRecurringSchedule(t.schedule) && t.archived).sort(newestTaskFirst)}
              botName={botName}
              loaded={loaded}
              active={active && !selection}
              refresh={refresh}
              view={(id, host) => {
                const row = relations.byKey.get(host + ':' + id)
                if (row && !isRecurringSchedule(row.schedule)) openTask(row)
                else openDrawer(id, host)
              }}
              onOpenSettings={onOpenSettings}
            />
          ) : !visible.length && (!creating || createOwner !== undefined) ? (
            <EmptyState
              icon={<LayersIcon size={28} />}
              title={emptyTitle}
              description={
                !showRecurring && !hostEmpty && !offline && !hasCriteria && filter !== 'logbook' && filter !== 'archive'
                  ? l('按 N 或点击下方「+ 新建任务」原地快速记录，回车即创建。', 'Press N or click "+ New task" below to capture in 1 second.')
                  : undefined
              }
              actions={
                hasCriteria || hostEmpty || offline ? (
                  <Button
                    onClick={() => {
                      search('')
                      setSearchOpen(false)
                      setSubFilter('all')
                    }}
                  >
                    {l('清除筛选', 'Clear filters')}
                  </Button>
                ) : filter !== 'logbook' && filter !== 'archive' ? (
                  <Button variant="secondary" size="sm" onClick={() => openCreateCard()}>
                    <PlusIcon size={14} />
                    {l('新建任务', 'New task')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <TaskBoard
              key={filter + '/' + layout}
              visible={visible}
              today={today}
              onPlan={(row, planned) => void mutateTask(row.host ?? '', {
                action: 'edit', id: row.id, version: row.version, fields: { planned }
              })}
              onDuplicate={row => startDraft(duplicateTaskFields(row))}
              onAddSubtask={row => startDraft({ parent: row.id, planned: row.planned ?? null })}
              canPlan={(row) => !stale(row.host ?? '')}
              onStart={(row) => {
                void mutateTask(row.host ?? '', {
                  action: 'start',
                  id: row.id,
                  version: row.version
                })
              }}
              onComplete={(row) => void handleCompleteWithUndo(row)}
              onReopen={(row) => {
                void mutateTask(row.host ?? '', {
                  action: 'reopen',
                  id: row.id,
                  version: row.version
                })
              }}
              onConfirmMissedRun={(row) => {
                void mutateTask(row.host ?? '', {
                  action: 'confirmMissedRun',
                  id: row.id,
                  version: row.version
                })
              }}
              botName={botName}
              sessionsById={sessionsById}
              resolveSessionMirror={resolveSessionMirror}
              onOpenSession={(id, owner, source) => openTask(owner, id, source)}
              tree={layout === 'tree'}
              relations={relations}
              attention={attention}
              board={layout === 'board'}
              filter={filter}
              progress={progress}
              progressByHost={progressByHost}
              hostName={hosts.length ? hostName : undefined}
              onSelect={(id, host) => {
                const row = relations.byKey.get(host + ':' + id)
                if (row) openTask(row)
              }}
            />
          )}
          </div>
        </div>

        {undoToast && (
          <div className="task-undo-toast" role="status" aria-live="polite">
            <span>
              {l('已完成', 'Completed')} · <strong>{undoToast.title}</strong>
            </span>
            <button type="button" onClick={() => void handleUndoComplete()}>
              {l('撤销', 'Undo')}
            </button>
          </div>
        )}
        {!undoToast && sendToast && (
          <div className="task-undo-toast" role="status" aria-live="polite">
            <span>{sendToast}</span>
          </div>
        )}

        {!selection && <>
        <footer className="task-bottom-bar" aria-label={l('任务快捷栏', 'Task toolbar')}>
          <button
            type="button"
            className="task-bottom-bar__btn task-bottom-bar__btn--primary"
            disabled={!!creationHint || (showRecurring && !!ruleDraft)}
            aria-label={showRecurring ? l('新建循环规则', 'New recurring rule') : l('新建任务', 'New task')}
            onClick={() => openCreateCard()}
          >
            <PlusIcon size={15} aria-hidden />
            <span>{showRecurring ? l('新建循环规则', 'New rule') : l('新建任务', 'New task')}</span>
          </button>

          {!showRecurring && (
            <>
              <span className="task-bottom-bar__dot" aria-hidden>·</span>
              <button
                type="button"
                className="task-bottom-bar__btn"
                data-active={filter === 'upcoming' || undefined}
                onClick={() => chooseList(filter === 'upcoming' ? 'today' : 'upcoming')}
              >
                <CalendarIcon size={14} aria-hidden />
                <span>{l('排期', 'Schedule')}</span>
              </button>

              <span className="task-bottom-bar__dot" aria-hidden>·</span>
              <button
                type="button"
                className="task-bottom-bar__btn"
                data-active={layout === 'board' || undefined}
                onClick={() => setLayout(layout === 'board' ? 'list' : 'board')}
              >
                <BoardIcon size={14} aria-hidden />
                <span>{l('看板', 'Board')}</span>
              </button>

              <Tooltip content={l('层级视图', 'Tree view')}>
                <button
                  type="button"
                  className="task-bottom-bar__btn task-bottom-bar__btn--subtle"
                  data-active={layout === 'tree' || undefined}
                  aria-label={l('层级视图', 'Tree view')}
                  onClick={() => setLayout(layout === 'tree' ? 'list' : 'tree')}
                >
                  <LayersIcon size={14} aria-hidden />
                </button>
              </Tooltip>
            </>
          )}

          <span className="task-bottom-bar__dot" aria-hidden>·</span>
          <button
            type="button"
            className="task-bottom-bar__btn"
            data-active={searchOpen || query.length > 0 || undefined}
            onClick={() => {
              const next = !(searchOpen || query.length > 0)
              setSearchOpen(next)
              if (next) queueMicrotask(() => searchInputRef.current?.focus())
              else search('')
            }}
          >
            <SearchIcon size={14} aria-hidden />
            <span>{l('搜索', 'Search')}</span>
          </button>
        </footer>

        <Tooltip content={showRecurring ? l('新建循环规则', 'New recurring rule') : l('新建任务', 'New task')} side="left">
          <button
            type="button"
            className="task-fab"
            disabled={!!creationHint || (showRecurring && !!ruleDraft)}
            aria-label={showRecurring ? l('新建循环规则', 'New recurring rule') : l('新建任务', 'New task')}
            onClick={() => openCreateCard()}
          >
            <PlusIcon size={22} strokeWidth={2.4} aria-hidden />
          </button>
        </Tooltip>
        </>}
      </div>

      {drawerRecord && (
        <div
          className="task-drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDrawer()
          }}
        >
          <aside className="task-drawer" aria-label={l('任务详情与动态', 'Task activity and details')}>
            <TaskDetail
              key={drawerHost + ':' + drawerRecord.id}
              task={drawerRecord}
              rows={drawerRows}
              progress={drawerProgress}
              assignees={displayAssignees}
              sessions={displaySessions}
              sessionsById={sessionsById}
              botName={botName}
              resolveSessionMirror={resolveSessionMirror}
              onOpenSession={id => openTask(drawerRecord, id)}
              onSendToSession={(sessionId) => void handleSendTaskToSession(drawerRecord.id, sessionId)}
              readOnly={drawerReadOnly}
              busy={pendingKeys.has(taskKey(drawerRecord)) || drawerReadOnly}
              error={error}
              note={note}
              onNoteChange={(value) => {
                notes.current.set(drawerHost + ':' + drawerRecord.id, value)
                setNote(value)
              }}
              onViewTask={id => {
                const row = drawerRows.find(item => item.id === id)
                if (row) openTask(row)
              }}
              onEditTask={(subtaskInit) => {
                closeDrawer()
                startDraft(subtaskInit, selected)
              }}
              onClose={closeDrawer}
              onCommand={(action, extra) => {
                void mutateTask(
                  drawerHost,
                  {
                    action,
                    id: drawerRecord.id,
                    version: drawerRecord.version,
                    ...extra
                  },
                  { target: drawerRecord }
                ).then((ok) => {
                  if (ok && action === 'comment') {
                    notes.current.delete(drawerHost + ':' + drawerRecord.id)
                    setNote('')
                  }
                })
              }}
            />
            {!drawerReadOnly && (
              <footer className="task-drawer__footer">
                {drawerRecord.archived ? (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        void mutateTask(drawerHost, {
                          action: 'restore',
                          id: drawerRecord.id,
                          version: drawerRecord.version
                        })
                      }
                    >
                      {l('恢复任务', 'Restore')}
                    </Button>
                    {!drawerReferenced && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          void mutateTask(
                            drawerHost,
                            { action: 'delete', id: drawerRecord.id, version: drawerRecord.version },
                            { target: drawerRecord }
                          )
                        }
                      >
                        {l('永久删除', 'Delete permanently')}
                      </Button>
                    )}
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      void mutateTask(drawerHost, {
                        action: 'archive',
                        id: drawerRecord.id,
                        version: drawerRecord.version
                      })
                    }
                  >
                    {l('归档任务', 'Archive')}
                  </Button>
                )}
              </footer>
            )}
          </aside>
        </div>
      )}

      {active && confirmation && (
        <ConfirmDialog
          title={confirmation.action === 'delete' ? l('永久删除任务', 'Delete task permanently') : l('取消任务', 'Cancel task')}
          confirmLabel={confirmation.action === 'delete' ? l('永久删除', 'Delete') : l('确认取消', 'Cancel task')}
          onClose={() => confirm(undefined)}
          onConfirm={() => {
            const pending = confirmation
            confirm(undefined)
            void mutateTask(
              pending.task.host ?? '',
              {
                ...pending.extra,
                action: pending.action,
                id: pending.task.id,
                version: pending.task.version
              },
              { confirmed: true, target: pending.task }
            )
          }}
        >
          {confirmation.message}
        </ConfirmDialog>
      )}
      <TaskSyncLogDrawer
        open={syncLogOpen}
        onClose={() => setSyncLogOpen(false)}
        onRolledBack={() => void refresh('')}
      />
    </section>
    </TooltipProvider>
  )
}
