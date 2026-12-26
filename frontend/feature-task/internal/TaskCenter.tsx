import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  buildTaskPromptContext,
  formatTaskPrompt,
  isRecurringSchedule,
  resourceHost,
  taskOperation,
  truncateUtf16Safe,
  type DaemonAutostartResult,
  type Result,
  type SessionRecord,
  type TaskCommand,
  type TaskRecord,
  type TaskSessionMirror
} from '@harbor/contracts'
import {
  FeatureContent,
  type OpenSessionOutcome,
  type OpenSessionUnavailableReason,
  type PageSelection,
  type PeerHost,
  usePageShellSlots
} from '../../plugin-api/index.js'
import {
  connectForm, ArchiveIcon,
  Banner,
  BoardIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ConfirmDialog,
  Disclosure,
  DropdownMenu,
  EmptyState,
  LayersIcon,
  MoreIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  SessionKindIcon,
  SortIcon,
  StatusDot,
  StatusIcon,
  TaskIcon,
  Tooltip,
  allocateHostTones,
  resolveHostTone,
  type HostBadgeMeta,
  TrashIcon,
  type DropdownMenuItemSpec,
  useI18n
} from '../../design-system/index.js'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import { type HostedTask, tasks as taskApi, useTaskList } from '../../state-tasks/index.js'
import {
  canPermanentlyDeleteTask,
  collectHostSubtree,
  localDay,
  taskKey
} from './task-planning.js'
import {
  DEFAULT_ARCHIVE_VIEW_STATE,
  TaskArchiveView,
  belongsToOpenUnarchivedParent,
  type ArchiveSegment,
  type TaskArchiveViewState
} from './TaskArchiveView.js'
import { TaskTree, sortOpenRootTasks, taskPath, type TaskSortMode } from './TaskTree.js'
import { TaskBoard } from './TaskBoard.js'
import { TaskSyncLogDrawer } from './TaskSyncLogDrawer.js'
import {
  TaskInlineCreateCard,
  TaskInlineEditCard,
  type EditDraft,
  type InlineCreateInitial,
  type TaskBlockerChoice
} from './TaskInlineCard.js'
import {
  canEditTask,
  dependenciesOf,
  descendantAttention,
  duplicateTaskFields,
  formatTaskDate,
  formatTaskHistoryAuthor,
  matchesTaskSearch,
  needsAttention,
  newestTaskFirst,
  recentlyUpdatedTaskFirst,
  runStatusLabel,
  runStatusTone,
  sessionTargets,
  summarizeTaskSessions,
  targetLabel,
  taskMarkdown,
  taskView,
  type TaskLinkedSessionOption
} from './task-view.js'

import { AllSessions } from './AllSessions.js'

type TaskLayoutMode = 'list' | 'board' | 'archive' | 'sessions'

function readSelection(key?: string) {
  if (!key) return
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    const id = (value: unknown, fallback = '') =>
      typeof value === 'string' && value.length <= 256 ? value : fallback
    return {
      selected:
        typeof saved.selected === 'string' && saved.selected.trim()
          ? saved.selected.trim()
          : Number.isSafeInteger(saved.selected) && saved.selected > 0
            ? String(saved.selected)
            : undefined,
      host: id(saved.selectedHost),
      layout: (
        saved.layout === 'sessions' || saved.layout === 'board' || saved.layout === 'archive' ? saved.layout : 'list'
      ) as TaskLayoutMode,
      sort: (
        saved.sort === 'priority' || saved.sort === 'due' || saved.sort === 'created'
          ? saved.sort
          : 'smart'
      ) as TaskSortMode
    }
  } catch {
    return
  }
}

function buildCandidateBlockers(
  hostRows: readonly TaskRecord[],
  options?: {
    readonly targetId?: string
    readonly parentId?: string | null
    readonly selectedDepends?: readonly string[]
  }
): TaskBlockerChoice[] {
  const byId = new Map(hostRows.map((r) => [r.id, r]))
  const excluded = new Set<string>()
  if (options?.targetId) {
    excluded.add(options.targetId)
    // Exclude descendants of targetId
    let changed = true
    while (changed) {
      changed = false
      for (const r of hostRows) {
        if (r.parent && excluded.has(r.parent) && !excluded.has(r.id)) {
          excluded.add(r.id)
          changed = true
        }
      }
    }
    // Exclude tasks that already transitively depend on targetId (prevent dependency cycles)
    changed = true
    while (changed) {
      changed = false
      for (const r of hostRows) {
        if (!excluded.has(r.id) && r.depends.some((dep) => excluded.has(dep))) {
          excluded.add(r.id)
          changed = true
        }
      }
    }
  }
  // Exclude parent chain
  let curParent = options?.parentId ?? (options?.targetId ? byId.get(options.targetId)?.parent : null)
  while (curParent && !excluded.has(curParent)) {
    excluded.add(curParent)
    curParent = byId.get(curParent)?.parent ?? null
  }
  const selectedSet = new Set(options?.selectedDepends ?? [])
  return hostRows
    .filter(
      (r) =>
        !r.archived &&
        !isRecurringSchedule(r.schedule) &&
        !excluded.has(r.id) &&
        (selectedSet.has(r.id) || r.status === 'todo' || r.status === 'in_progress')
    )
    .sort(newestTaskFirst)
    .map((r) => ({ id: r.id, title: r.title, status: r.status }))
}

export interface Props {
  onAttentionChange?: (count: number) => void
  storageKey?: string
  active: boolean
  request?: { id: string; host?: string }
  hosts?: readonly PeerHost[]
  localName?: string
  localNodeId?: string
  defaultHost?: string
  assignees?: readonly {
    readonly id: string
    readonly name: string
    readonly host: string
    readonly icon?: string | null
    readonly agentKind?: string | null
    readonly supportedSafetyModes?: readonly import('@harbor/contracts').PermissionTier[]
    readonly nativeLaunchModes?: readonly import('@harbor/contracts').AgentConfigChoice[]
  }[]
  workspaces?: readonly {
    readonly id: string
    readonly name: string
    readonly host: string
    readonly icon?: string | null
  }[]
  sessions?: readonly TaskLinkedSessionOption[]
  onOpenSession?: (sessionId: string) => OpenSessionOutcome | void
  onCreateSession?: (request: {
    readonly targetType: 'bot' | 'project' | 'terminal'
    readonly targetId: string
    readonly title: string
    readonly prefillPrompt?: string
    readonly safetyMode?: import('@harbor/contracts').PermissionTier
    readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
  }) => Promise<Result<SessionRecord>>
  onSessionPrefill?: (sessionId: string, prompt: string | null, options?: { readonly consume?: boolean }) => void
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
  localNodeId,
  defaultHost: _defaultHost = '',
  assignees = [],
  workspaces = [],
  sessions: directory = [],
  onOpenSession,
  onCreateSession,
  onSessionPrefill,
  onOpenSettings,
  resolveSessionMirror
}: Props) {
  const { locale } = useI18n()
  const l = (zh: string, en: string) => (locale === 'zh' ? zh : en)
  const shellSlots = usePageShellSlots()
  // Archived sessions are inspectable, but cannot be linked to new tasks.
  const sessions = useMemo(() => directory.filter(s => !s.archived), [directory])

  const [saved] = useState(() => readSelection(storageKey))
  const body = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLElementTagNameMap['v-input']>(null)
  const subtaskInputRef = useRef<HTMLElementTagNameMap['v-input']>(null)
  const commentInputRef = useRef<HTMLTextAreaElement>(null)
  const sectionOpenedAtRef = useRef(0)
  const pendingAddSubtaskKeyRef = useRef<string | null>(null)
  const notes = useRef(new Map<string, string>())

  const [syncLogOpen, setSyncLogOpen] = useState(false)
  const [autostartState, setAutostartState] = useState<DaemonAutostartResult | null>(null)
  const [runsExpandedIds, setRunsExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

  const [trail, setTrail] = useState<PageSelection[]>(() =>
    saved?.selected ? [{ id: saved.selected, host: saved.host }] : []
  )
  const navigation = active ? shellSlots?.navigation : undefined
  const selection = navigation ? navigation.selection : trail.at(-1)
  const drafts = useRef(new Map<string, EditDraft>())
  const detail = useRef<HTMLDivElement>(null)
  const [creating, setCreating] = useState<InlineCreateInitial | null>(null)
  const [createSeq, setCreateSeq] = useState(0)
  const [viewingCreate, setViewingCreate] = useState(false)
  const [draftTitlePreview, setDraftTitlePreview] = useState('')
  const [subtaskDraft, setSubtaskDraft] = useState('')
  const [addingSubtask, setAddingSubtask] = useState(false)
  const subtaskDraftRef = useRef('')
  const subtaskSubmittingRef = useRef(false)
  const subtaskClosingRef = useRef(false)
  const subtaskBlurredDuringSubmitRef = useRef(false)
  function updateSubtaskDraft(value: string) {
    subtaskDraftRef.current = value
    setSubtaskDraft(value)
  }
  function openSubtaskInline() {
    subtaskClosingRef.current = false
    subtaskBlurredDuringSubmitRef.current = false
    sectionOpenedAtRef.current = performance.now()
    setAddingSubtask(true)
    queueMicrotask(() => subtaskInputRef.current?.focus())
  }
  function closeSubtaskInline(clearDraft = false) {
    subtaskClosingRef.current = true
    subtaskBlurredDuringSubmitRef.current = false
    if (clearDraft) updateSubtaskDraft('')
    setAddingSubtask(false)
  }
  const [inlineComment, setInlineComment] = useState('')
  const [addingNote, setAddingNote] = useState(false)

  const [query, search] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [archiveViewState, setArchiveViewState] = useState<TaskArchiveViewState>(DEFAULT_ARCHIVE_VIEW_STATE)
  const [returnToArchive, setReturnToArchive] = useState(false)
  const returnToArchiveRef = useRef(returnToArchive)
  returnToArchiveRef.current = returnToArchive
  const [expandedDetailSubtasks, setExpandedDetailSubtasks] = useState<ReadonlySet<string>>(() => new Set())
  const [layout, setLayout] = useState<TaskLayoutMode>(saved?.layout ?? 'list')
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const [sortMode, setSortMode] = useState<TaskSortMode>(saved?.sort ?? 'smart')
  const [lastRequest, rememberRequest] = useState<typeof request>(undefined)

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
  const [undoToast, setUndoToast] = useState<{
    host: string
    id: string
    title: string
    recurringCycle?: boolean
  } | null>(null)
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
  const [navigationError, setNavigationError] = useState('')
  const [errors, setErrors] = useState(new Map<string, string>())

  const { rows: allRows, loaded, loadError, refresh, stale, disabled, applyTask, removeTask } = useTaskList(
    active,
    selection?.id,
    selection?.host ?? '',
    hosts
  )
  const currentSelection = useRef(selection)
  currentSelection.current = selection
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const allRowsRef = useRef(allRows)
  allRowsRef.current = allRows

  const hostName = (id: string) =>
    id ? (hosts.find((h) => h.id === id)?.name ?? l('离线', 'Offline')) : (localName ?? l('本机', 'This computer'))
  const effectiveLocalHostId = localNodeId || 'local'
  const hostToneMap = useMemo(
    () => allocateHostTones([effectiveLocalHostId, ...hosts.map((h) => h.id)]),
    [effectiveLocalHostId, hosts]
  )
  const hostBadge = useCallback(
    (id: string): HostBadgeMeta => {
      if (!id) {
        return {
          hostId: effectiveLocalHostId,
          name: localName ?? l('本机', 'This computer'),
          tone: resolveHostTone(effectiveLocalHostId, hostToneMap),
          offline: false
        }
      }
      const peer = hosts.find((h) => h.id === id)
      return {
        hostId: id,
        name: peer?.name ?? l('离线', 'Offline'),
        tone: resolveHostTone(id, hostToneMap),
        offline: Boolean(!peer || peer.offline)
      }
    },
    [effectiveLocalHostId, localName, hosts, hostToneMap, locale]
  )
  const hasPeers = hosts.length > 0
  const displayAssignees = useMemo(
    () =>
      assignees.map((a) => ({
        ...a,
        seed: a.name,
        name: hasPeers && a.host ? `${a.name} · ${hostName(a.host)}` : a.name
      })),
    [assignees, hasPeers, hosts, localName]
  )
  const displayWorkspaces = useMemo(
    () =>
      workspaces.map((w) => ({
        ...w,
        seed: w.name,
        name: hasPeers && w.host ? `${w.name} · ${hostName(w.host)}` : w.name
      })),
    [workspaces, hasPeers, hosts, localName]
  )
  const displaySessions = useMemo(() => {
    const crossHostDupTitles = new Set<string>()
    if (hasPeers) {
      const hostsByTitle = new Map<string, Set<string>>()
      for (const s of sessions) {
        const key = s.title.trim().toLowerCase()
        const set = hostsByTitle.get(key) ?? new Set<string>()
        set.add(s.host || '')
        hostsByTitle.set(key, set)
      }
      for (const [key, set] of hostsByTitle) {
        if (set.size > 1) crossHostDupTitles.add(key)
      }
    }
    return sessions.map((s) => {
      const needsLocalHostDisambiguation =
        hasPeers && !s.host && crossHostDupTitles.has(s.title.trim().toLowerCase())
      return {
        ...s,
        scopeName:
          s.host || needsLocalHostDisambiguation
            ? [
                s.scopeName,
                s.host ? hosts.find((peer) => peer.id === s.host)?.name ?? s.host : hostName(''),
                hosts.some((peer) => peer.id === s.host && peer.offline) ? l('离线', 'Offline') : undefined
              ]
                .filter(Boolean)
                .join(' · ')
            : s.scopeName
      }
    })
  }, [sessions, hasPeers, hosts, localName])
  const botName = (botId: string) => displayAssignees.find((a) => a.id === botId)?.name
  const sessionsById = useMemo(() => new Map(displaySessions.map((s) => [s.id, s])), [displaySessions])
  const sessionsRef = useRef(sessions)
  sessionsRef.current = sessions
  const assigneesRef = useRef(assignees)
  assigneesRef.current = assignees
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  const hostsRef = useRef(hosts)
  hostsRef.current = hosts
  const localNameRef = useRef(localName)
  localNameRef.current = localName
  const navigationRef = useRef(navigation)
  navigationRef.current = navigation
  const onOpenSessionRef = useRef(onOpenSession)
  onOpenSessionRef.current = onOpenSession
  const onSessionPrefillRef = useRef(onSessionPrefill)
  onSessionPrefillRef.current = onSessionPrefill
  const resolveSessionMirrorRef = useRef(resolveSessionMirror)
  resolveSessionMirrorRef.current = resolveSessionMirror

  function computeTaskPrefillPrompt(target: HostedTask, targetResourceId?: string): string {
    const isCrossHost =
      targetResourceId !== undefined && resourceHost(targetResourceId) !== (target.host ?? '')
    const ctx = buildTaskPromptContext(
      allRowsRef.current,
      target,
      isCrossHost
        ? undefined
        : (sid) => {
            const live = resolveSessionMirrorRef.current?.(sid)?.preview
            if (live) return live
            return sessionsRef.current.find((s) => s.id === sid)?.mirror.preview
          },
      { isCrossHost, shareSessionPreviews: !isCrossHost }
    )
    return formatTaskPrompt(target, ctx, { isCrossHost })
  }

  function syncLinkedSessionPrefills(target: HostedTask) {
    const notify = onSessionPrefillRef.current
    if (!notify) return
    const ids = target.sessionIds?.length ? target.sessionIds : target.sessionId ? [target.sessionId] : []
    if (!ids.length) return
    for (const sid of ids) {
      const kind = sessionsRef.current.find((s) => s.id === sid)?.kind ?? target.sessionRefs?.[sid]?.kind
      if (kind === 'terminal') continue
      notify(sid, computeTaskPrefillPrompt(target, sid))
    }
  }

  const clampSnapshotField = (val: string | undefined, maxLen: number) => {
    const trimmed = val?.trim()
    return trimmed ? truncateUtf16Safe(trimmed, maxLen) : undefined
  }

  const buildSessionSnapshot = (sid: string, record?: SessionRecord) => {
    const meta = sessionsRef.current.find((s) => s.id === sid)
    if (meta) {
      const rawHostName = meta.host
        ? (hostsRef.current.find((h) => h.id === meta.host)?.name ?? l('离线', 'Offline'))
        : (localNameRef.current ?? undefined)
      return {
        hostId: meta.host || undefined,
        hostName: clampSnapshotField(rawHostName, 120),
        scopeName: clampSnapshotField(meta.scopeName, 160),
        title: clampSnapshotField(meta.title, 240),
        kind: meta.kind,
        lastState: meta.mirror.state
      }
    }
    if (!record) return undefined
    const hostId = resourceHost(record.sessionId) || undefined
    const kind: 'project' | 'bot' | 'worker' | 'terminal' =
      record.sessionKind === 'terminal'
        ? 'terminal'
        : record.createdByBotId || record.createdBySessionId || record.delegatedFrom
          ? 'worker'
          : record.botId
            ? 'bot'
            : 'project'
    const botScopeName =
      (record.botId ? assigneesRef.current.find((a) => a.id === record.botId)?.name : undefined) ??
      (record.createdByBotId ? assigneesRef.current.find((a) => a.id === record.createdByBotId)?.name : undefined)
    const wsScopeName =
      record.workspaceId && record.workspaceId !== '__harbor_bots__'
        ? workspacesRef.current.find((w) => w.id === record.workspaceId)?.name
        : undefined
    const scopeName =
      kind === 'bot'
        ? (botScopeName ?? record.botId)
        : kind === 'worker'
          ? (wsScopeName ?? botScopeName)
          : wsScopeName
    const rawStatus = record.execution?.status ?? record.status ?? 'idle'
    const lastState: TaskSessionMirror['state'] =
      (record.execution?.pendingApprovalCount ?? record.pendingApprovalCount ?? 0) > 0 ||
      rawStatus === 'waiting_approval'
        ? 'waiting_approval'
        : rawStatus === 'waiting_input'
          ? 'waiting_input'
          : rawStatus === 'running'
            ? 'running'
            : rawStatus === 'error'
              ? 'error'
              : rawStatus === 'exited' || record.management === 'archived'
                ? 'exited'
                : 'idle'
    const rawHostName = hostId
      ? (hostsRef.current.find((h) => h.id === hostId)?.name ?? l('离线', 'Offline'))
      : (localNameRef.current ?? undefined)
    const rawTitle = record.title?.trim() || (kind === 'terminal' ? 'Terminal' : scopeName || record.sessionId)
    return {
      hostId,
      hostName: clampSnapshotField(rawHostName, 120),
      scopeName: clampSnapshotField(scopeName ?? undefined, 160),
      title: clampSnapshotField(rawTitle, 240),
      kind,
      lastState
    }
  }

  useLayoutEffect(() => {
    if (!active || !storageKey) return
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          selected: selection?.id,
          selectedHost: selection?.host ?? '',
          layout,
          sort: sortMode
        })
      )
    } catch {
      /* Ignore restricted sessionStorage */
    }
  }, [active, storageKey, selection?.id, selection?.host, layout, sortMode])

  const workingCount = allRows.filter(
    (row) => !row.archived && !isRecurringSchedule(row.schedule) && row.status === 'in_progress'
  ).length
  useEffect(() => {
    if (active && loaded) onAttentionChange?.(workingCount)
  }, [active, loaded, workingCount, onAttentionChange])

  const hasActiveScheduledTask = allRows.some((r) => !r.archived && r.schedule && !r.schedule.paused)
  useEffect(() => {
    if (!active || (!hasActiveScheduledTask && !viewingCreate)) return
    let cancelled = false
    void taskApi.autostartStatus().then((res) => {
      if (!cancelled && res.ok) setAutostartState(res.value)
    })
    return () => {
      cancelled = true
    }
  }, [active, hasActiveScheduledTask, viewingCreate])

  const disabledText = l('任务管理已停用', 'Task management is disabled')
  const creationHint = disabled('')
    ? disabledText
    : stale('')
      ? l('设备未连接', 'Device offline')
      : ''

  const { views, progress, progressByHost, relations } = taskView(allRows, query, 'anytime', today)
  const lowerQuery = query.trim().toLowerCase()
  const hasCriteria = lowerQuery.length > 0

  const matchedKeys = useMemo(
    () =>
      hasCriteria
        ? new Set(allRows.filter((r) => matchesTaskSearch(r, lowerQuery)).map((r) => taskKey(r)))
        : undefined,
    [allRows, hasCriteria, lowerQuery]
  )

  const allStandaloneClosed = useMemo(
    () =>
      allRows.filter(
        (r) =>
          !r.archived &&
          (r.status === 'done' || r.status === 'cancelled') &&
          !belongsToOpenUnarchivedParent(r, relations.byKey)
      ),
    [allRows, relations.byKey]
  )
  const allStandaloneClosedKeys = useMemo(
    () => new Set(allStandaloneClosed.map((r) => taskKey(r))),
    [allStandaloneClosed]
  )
  const allClosedRoots = useMemo(
    () =>
      allStandaloneClosed
        .filter((r) => !r.parent || !allStandaloneClosedKeys.has(taskKey(r, r.parent)))
        .sort(recentlyUpdatedTaskFirst),
    [allStandaloneClosed, allStandaloneClosedKeys]
  )
  const allArchived = useMemo(() => allRows.filter((r) => r.archived), [allRows])
  const allArchivedKeys = useMemo(() => new Set(allArchived.map((r) => taskKey(r))), [allArchived])
  const allArchivedRoots = useMemo(
    () =>
      allArchived
        .filter((r) => !r.parent || !allArchivedKeys.has(taskKey(r, r.parent)))
        .sort(recentlyUpdatedTaskFirst),
    [allArchived, allArchivedKeys]
  )
  const matchedArchiveCount = hasCriteria ? allRows.filter(row => matchesTaskSearch(row, lowerQuery)).length : 0

  const mirrorOptions = { sessionsById, resolveMirror: resolveSessionMirror, botName, locale }
  const attention = descendantAttention(relations.byKey, mirrorOptions)

  // Build unified three-section open roots (In progress -> Scheduled -> To do)
  const openCandidates = [...views.anytime]
  const openKeys = new Set(openCandidates.map((t) => taskKey(t)))
  if (hasCriteria) {
    for (const row of allRows) {
      if (row.archived || (row.status !== 'done' && row.status !== 'cancelled')) continue
      if (!matchesTaskSearch(row, lowerQuery)) continue
      let pid = row.parent
      const seen = new Set([taskKey(row)])
      while (pid) {
        const pKey = taskKey(row, pid)
        if (seen.has(pKey)) break
        seen.add(pKey)
        const p = relations.byKey.get(pKey)
        if (!p || p.archived) break
        if ((p.status === 'todo' || p.status === 'in_progress') && !openKeys.has(pKey)) {
          openKeys.add(pKey)
          openCandidates.push(p)
        }
        pid = p.parent
      }
    }
  }
  const openRootsRaw = openCandidates.filter((t) => !t.parent || !openKeys.has(taskKey(t, t.parent)))
  const {
    inProgress: inProgressRoots,
    upcoming: upcomingRoots,
    todo: todoRoots
  } = sortOpenRootTasks(openRootsRaw, today, {
    ...mirrorOptions,
    attention,
    sortMode
  })
  const orderedOpenRoots = [...inProgressRoots, ...upcomingRoots, ...todoRoots]

  const standaloneLogbook = views.logbook.filter((t) => !belongsToOpenUnarchivedParent(t, relations.byKey))
  const closedKeys = new Set(standaloneLogbook.map((t) => taskKey(t)))
  const closedRoots = standaloneLogbook
    .filter((t) => !t.parent || !closedKeys.has(taskKey(t, t.parent)))
    .sort(recentlyUpdatedTaskFirst)

  const archivedKeys = new Set(views.archive.map((t) => taskKey(t)))
  const archivedRoots = views.archive
    .filter((t) => !t.parent || !archivedKeys.has(taskKey(t, t.parent)))
    .sort(recentlyUpdatedTaskFirst)

  const openRootsRef = useRef(orderedOpenRoots)
  openRootsRef.current = orderedOpenRoots
  const closedRootsRef = useRef(allClosedRoots)
  closedRootsRef.current = allClosedRoots
  const archivedRootsRef = useRef(allArchivedRoots)
  archivedRootsRef.current = allArchivedRoots

  const boardVisible = [...views.anytime, ...views.logbook.slice(0, 30)]

  // Resolve effective selected task in Master-Detail mode:
  const explicitSelected =
    selection && allRows.find((row) => row.id === selection.id && (row.host ?? '') === selection.host)
  const isCreateCanvas = Boolean(viewingCreate && creating)
  const selected = !isCreateCanvas
    ? explicitSelected ?? orderedOpenRoots[0] ?? closedRoots[0] ?? archivedRoots[0]
    : undefined
  const selectedKeyRef = useRef<string | null>(null)
  selectedKeyRef.current = selected ? taskKey(selected) : null

  const effectiveSelection: PageSelection | undefined =
    isCreateCanvas || layout !== 'list'
      ? undefined
      : selection ?? (selected ? { id: selected.id, host: selected.host ?? '' } : undefined)

  const errorKey = isCreateCanvas ? ':create' : selected?.id ?? selection?.id ?? ''
  const error = errors.get(errorKey) ?? errors.get('') ?? ''
  function setError(message: string, customKey = errorKey) {
    setErrors((previous) => {
      if ((previous.get(customKey) ?? '') === message) return previous
      const next = new Map(previous)
      if (message) next.set(customKey, message)
      else next.delete(customKey)
      return next
    })
  }

  const path = selected ? taskPath(allRows, selected) : []
  const children = selected
    ? allRows.filter(
        (row) =>
          row.parent === selected.id &&
          (row.host ?? '') === (selected.host ?? '') &&
          (selected.archived ? true : !row.archived)
      )
    : []
  const pendingSessions =
    selected && children.length
      ? sessionTargets(selected, mirrorOptions, attention.get(taskKey(selected))).filter(needsAttention)
      : []
  const count =
    selected && (selected.host ? progressByHost.get(selected.host)?.get(selected.id) : progress.get(selected.id))

  function unavailableSessionMessage(reason: OpenSessionUnavailableReason) {
    if (reason === 'offline') {
      return l('会话所在主机离线，无法打开会话', 'The session host is offline and cannot be opened.')
    }
    if (reason === 'permission') {
      return l('没有权限访问该会话，请检查访问权限', 'Permission denied for this session. Check access permissions.')
    }
    if (reason === 'host_not_ready') {
      return l('会话尚未就绪，请稍后重试或检查主机连接', 'Session is not ready yet. Retry shortly or check host connection.')
    }
    return l('会话不可用，请检查主机连接或访问权限', 'Session unavailable. Check the host connection or permissions.')
  }

  function clearSelection(push = false) {
    const nav = navigationRef.current
    const liveSelection = currentSelection.current
    if (nav?.clear) {
      nav.clear({ push: push && Boolean(liveSelection?.sessionId) })
    } else if (nav && liveSelection) {
      nav.back(nav.depth || 1)
    } else {
      setTrail([])
    }
  }
  const clearSelectionRef = useRef(clearSelection)
  clearSelectionRef.current = clearSelection

  function openArchiveView(options?: { segment?: ArchiveSegment; transferSearch?: boolean }) {
    setNavigationError('')
    setViewingCreate(false)
    setReturnToArchive(false)
    if (selection?.sessionId) clearSelection(true)
    const transferredQuery = options?.transferSearch ? query.trim() : ''
    setArchiveViewState({
      ...DEFAULT_ARCHIVE_VIEW_STATE,
      segment: options?.segment ?? 'all',
      query: transferredQuery
    })
    setLayout('archive')
    shellSlots?.onNavigate?.()
  }

  function openTask(
    row: HostedTask,
    sessionId?: string,
    options?: { replace?: boolean; waitIfPending?: boolean; fromArchive?: boolean }
  ) {
    setNavigationError('')
    setViewingCreate(false)
    if (options?.fromArchive !== undefined) {
      setReturnToArchive(options.fromArchive)
    }
    if (!draftTitlePreview.trim()) {
      setCreating(null)
    }
    if (layout !== 'list') {
      setLayout('list')
    }
    if (sessionId) {
      const latestRow =
        allRowsRef.current.find((r) => String(r.id) === String(row.id) && (r.host ?? '') === (row.host ?? '')) ?? row
      const kind = sessionsRef.current.find((s) => s.id === sessionId)?.kind ?? latestRow.sessionRefs?.[sessionId]?.kind
      if (kind !== 'terminal') {
        onSessionPrefillRef.current?.(sessionId, computeTaskPrefillPrompt(latestRow, sessionId))
      }
    }
    const target: PageSelection = { id: row.id, host: row.host ?? '', sessionId }
    const nav = navigationRef.current
    if (nav) {
      const outcome = nav.open(target, {
        replace: options?.replace,
        waitIfPending: options?.waitIfPending,
        onSettled: (settled) => {
          if (!mounted.current) return
          if (settled.status === 'unavailable') {
            setNavigationError(unavailableSessionMessage(settled.reason))
          }
        }
      })
      if (outcome.status === 'unavailable') {
        setNavigationError(unavailableSessionMessage(outcome.reason))
      }
    } else {
      const outcome = sessionId ? onOpenSessionRef.current?.(sessionId) : undefined
      if (outcome?.status === 'unavailable') {
        setNavigationError(unavailableSessionMessage(outcome.reason))
        return
      }
      if (outcome?.status === 'inspected') return
      setTrail((previous) => (options?.replace ? [...previous.slice(0, -1), target] : [...previous, target]))
    }
  }
  const openTaskRef = useRef(openTask)
  openTaskRef.current = openTask

  useEffect(() => {
    if (!active || !loaded || !request || request === lastRequest) return
    rememberRequest(request)
    const target = allRows.find((r) => (r.host ?? '') === (request.host ?? '') && r.id === request.id)
    if (target) {
      openTask(target)
    }
  }, [request, allRows, active, loaded])

  useEffect(() => {
    updateSubtaskDraft('')
    const targetKey = selected ? taskKey(selected) : null
    if (targetKey && pendingAddSubtaskKeyRef.current === targetKey) {
      pendingAddSubtaskKeyRef.current = null
      openSubtaskInline()
    } else {
      closeSubtaskInline()
    }
    const savedComment = selected ? (notes.current.get((selected.host ?? '') + ':' + selected.id) ?? '') : ''
    setInlineComment(savedComment)
    setAddingNote(Boolean(savedComment.trim()))
  }, [selected?.id, selected?.host])

  const knownTags = Array.from(new Set(allRows.flatMap((r) => r.tags))).slice(0, 24)

  function startDraft(initial: InlineCreateInitial) {
    if (creationHint) {
      setError(creationHint, '')
      return
    }
    setError('', ':create')
    if (selection?.sessionId) clearSelection(true)
    setCreating(initial)
    setCreateSeq((n) => n + 1)
    setDraftTitlePreview(initial.title ?? '')
    setViewingCreate(true)
    if (body.current) body.current.scrollTop = 0
  }

  function openCreateCard(extra: InlineCreateInitial = {}) {
    if (creationHint) {
      setError(creationHint, '')
      return
    }
    setError('', ':create')
    if (selection?.sessionId) clearSelection(true)
    if (creating) {
      setViewingCreate(true)
      queueMicrotask(() => {
        document.querySelector<HTMLElementTagNameMap['v-input']>('.task-inline-card--create .task-inline-card__title')?.focus()
      })
      return
    }
    setCreating({
      planned: extra.planned !== undefined ? extra.planned : today,
      priority: 2,
      ...extra
    })
    setCreateSeq((n) => n + 1)
    setDraftTitlePreview(extra.title ?? '')
    setViewingCreate(true)
    body.current?.scrollTo({ top: 0 })
  }

  useEffect(() => {
    if (!active || selection?.sessionId) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return
      const target = e.target instanceof HTMLElement ? e.target : null
      const inEditable = Boolean(
        target &&
          (target.matches('input,v-input,v-select,v-number,v-checkbox,v-switch') ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable ||
            target.closest('.hb-modal, .hb-popover__content, .hb-menu__content'))
      )
      if (!inEditable && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if ((e.key === 'n' || e.key === 'N') && !isCreateCanvas) {
          e.preventDefault()
          openCreateCard()
        } else if (e.key === '/') {
          e.preventDefault()
          setSearchOpen(true)
          queueMicrotask(() => searchInputRef.current?.focus())
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  function advanceFromBucket(bucketKind: 'open' | 'closed' | 'archived', targetId: string, host = '') {
    const liveSelection = currentSelection.current
    if (liveSelection?.id !== targetId || (liveSelection?.host ?? '') !== host) return
    const bucket =
      bucketKind === 'archived'
        ? archivedRootsRef.current
        : bucketKind === 'closed'
          ? closedRootsRef.current
          : openRootsRef.current
    const idx = bucket.findIndex((r) => r.id === targetId && (r.host ?? '') === host)
    const neighbor =
      idx >= 0
        ? bucket[idx + 1] ?? bucket[idx - 1]
        : openRootsRef.current.find((r) => !(r.id === targetId && (r.host ?? '') === host))
    if (neighbor) openTaskRef.current(neighbor, undefined, { replace: true })
    else clearSelectionRef.current()
  }

  async function mutateTaskRecord(
    _host: string,
    command: TaskCommand,
    options?: { confirmed?: boolean; target?: HostedTask; skipAdvance?: boolean }
  ): Promise<TaskRecord | null> {
    if (!mounted.current) return null
    const target = options?.target
    if (!options?.confirmed && target && (command.action === 'cancel' || command.action === 'delete')) {
      const delDescCount =
        command.action === 'delete'
          ? Math.max(0, collectHostSubtree(allRowsRef.current, target).length - 1)
          : 0
      const message =
        command.action === 'delete'
          ? delDescCount > 0
            ? l(
                `永久删除后不可恢复，确认删除这条已归档任务及其下属 ${delDescCount} 项子任务？`,
                `Permanently delete this archived task and its ${delDescCount} subtask(s)? This cannot be undone.`
              )
            : l('永久删除后不可恢复，确认删除这条已归档任务？', 'Permanently delete this archived task? This cannot be undone.')
          : l('确定取消这项任务？', 'Cancel this task?')
      confirm({ task: target, message, action: command.action, extra: command })
      return null
    }
    const targetHost = ''
    const cmdErrorKey = command.id !== undefined ? String(command.id) : ':create'
    if (stale(targetHost)) {
      setError(disabled(targetHost) ? disabledText : l('设备未连接', 'Device offline'), cmdErrorKey)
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
    setError('', cmdErrorKey)
    try {
      const res = await taskApi.change(enrichedCommand, targetHost)
      if (!mounted.current) return null
      if (!res.ok) {
        setError(res.error.message, cmdErrorKey)
        return null
      }
      if (enrichedCommand.action === 'delete' && enrichedCommand.id !== undefined) {
        const deletedId = String(enrichedCommand.id)
        const removedRoot = allRowsRef.current.find((r) => String(r.id) === deletedId)
        const deletedSubtree = removedRoot ? collectHostSubtree(allRowsRef.current, removedRoot) : []
        const deletedIdSet = new Set(
          deletedSubtree.length ? deletedSubtree.map((r) => String(r.id)) : [deletedId]
        )
        const removedRows = allRowsRef.current.filter((r) => deletedIdSet.has(String(r.id)))
        allRowsRef.current = allRowsRef.current.filter((r) => !deletedIdSet.has(String(r.id)))
        for (const removedRow of removedRows) {
          const oldIds = removedRow.sessionIds?.length
            ? removedRow.sessionIds
            : removedRow.sessionId
              ? [removedRow.sessionId]
              : []
          for (const sid of oldIds) {
            const stillLinked = allRowsRef.current.some((r) =>
              (r.sessionIds?.length ? r.sessionIds : r.sessionId ? [r.sessionId] : []).includes(sid)
            )
            if (!stillLinked) onSessionPrefillRef.current?.(sid, null)
          }
        }
        for (const id of deletedIdSet) {
          removeTask(targetHost, id)
        }
        if (!options?.skipAdvance) {
          if (
            returnToArchiveRef.current &&
            currentSelection.current?.id &&
            deletedIdSet.has(String(currentSelection.current.id))
          ) {
            setReturnToArchive(false)
            setLayout('archive')
          } else {
            advanceFromBucket('archived', deletedId, targetHost)
          }
        }
      } else {
        const updated = { ...res.value, id: String(res.value.id) }
        const idx = allRowsRef.current.findIndex((r) => String(r.id) === updated.id)
        allRowsRef.current =
          idx >= 0
            ? allRowsRef.current.map((r, i) => (i === idx ? updated : r))
            : [updated, ...allRowsRef.current]
        applyTask(targetHost, res.value)

        if (enrichedCommand.action === 'archive' || enrichedCommand.action === 'restore') {
          const nextArchived = enrichedCommand.action === 'archive'
          const subtree = collectHostSubtree(allRowsRef.current, updated)
          const cascadeTime = updated.updatedAt ?? Date.now()
          const cascadedMap = new Map<string, HostedTask>()
          for (const desc of subtree) {
            if (String(desc.id) === updated.id || desc.archived === nextArchived) continue
            const nextDesc: HostedTask = {
              ...desc,
              archived: nextArchived,
              updatedAt: cascadeTime,
              version: desc.version + 1
            }
            cascadedMap.set(String(desc.id), nextDesc)
            applyTask(targetHost, nextDesc)
          }
          if (cascadedMap.size > 0) {
            allRowsRef.current = allRowsRef.current.map((r) => cascadedMap.get(String(r.id)) ?? r)
          }
        }

        if (enrichedCommand.action === 'unlink' && enrichedCommand.sessionId) {
          const sid = enrichedCommand.sessionId
          const stillLinked = allRowsRef.current.some((r) =>
            (r.sessionIds?.length ? r.sessionIds : r.sessionId ? [r.sessionId] : []).includes(sid)
          )
          if (!stillLinked) onSessionPrefillRef.current?.(sid, null)
        }
        syncLinkedSessionPrefills(updated)

        if (!options?.skipAdvance && !returnToArchiveRef.current) {
          const isRoot = !updated.parent
          if (
            isRoot &&
            (enrichedCommand.action === 'complete' || enrichedCommand.action === 'cancel') &&
            (updated.status === 'done' || updated.status === 'cancelled')
          ) {
            advanceFromBucket('open', updated.id, targetHost)
          } else if (enrichedCommand.action === 'archive') {
            const sourceBucket =
              latestForId && (latestForId.status === 'done' || latestForId.status === 'cancelled')
                ? 'closed'
                : 'open'
            advanceFromBucket(sourceBucket, updated.id, targetHost)
          } else if (enrichedCommand.action === 'restore') {
            advanceFromBucket('archived', updated.id, targetHost)
          }
        }
      }
      if (currentSelection.current === selection) void refresh(targetHost)
      return res.value
    } finally {
      inFlight.current.delete(lockKey)
      if (mounted.current) setPendingKeys(new Set(inFlight.current))
    }
  }

  async function runBatchCommands(
    targets: readonly HostedTask[],
    action: 'archive' | 'restore' | 'delete'
  ) {
    for (const item of targets) {
      if (!mounted.current) return
      const latest =
        allRowsRef.current.find(
          (r) => String(r.id) === String(item.id) && (r.host ?? '') === (item.host ?? '')
        ) ?? item
      await mutateTaskRecord(
        latest.host ?? '',
        { action, id: latest.id, version: latest.version },
        { confirmed: true, skipAdvance: true }
      )
    }
  }

  async function mutateTask(
    host: string,
    command: TaskCommand,
    options?: { confirmed?: boolean; target?: HostedTask; skipAdvance?: boolean }
  ): Promise<boolean> {
    return (await mutateTaskRecord(host, command, options)) !== null
  }

  async function handleStartNewSessionForTask(
    taskId: string,
    targetType: 'bot' | 'project' | 'terminal',
    targetId: string
  ) {
    if (!mounted.current || !onCreateSession) return
    const latest = allRowsRef.current.find((r) => String(r.id) === String(taskId))
    if (!latest) return
    const prefillPrompt =
      targetType !== 'terminal' ? computeTaskPrefillPrompt(latest, targetId) : undefined
    const taskNativeMode =
      targetType === 'bot'
        ? (latest.nativeLaunchMode ?? latest.schedule?.recurrence?.nativeLaunchMode)
        : undefined
    const taskSafetyMode =
      targetType === 'bot' && !taskNativeMode
        ? (latest.launchSafetyMode ?? latest.schedule?.recurrence?.launchSafetyMode)
        : undefined
    setError('', String(taskId))
    const createdResult = await onCreateSession({
      targetType,
      targetId,
      title: latest.title,
      prefillPrompt,
      ...(taskSafetyMode ? { safetyMode: taskSafetyMode } : {}),
      ...(taskNativeMode ? { nativeLaunchMode: taskNativeMode } : {})
    })
    if (!mounted.current) return
    if (!createdResult.ok) {
      setError(createdResult.error.message, String(taskId))
      return
    }
    const createdSession = createdResult.value
    const newSessionId = createdSession.sessionId
    const sessionSnapshot = buildSessionSnapshot(newSessionId, createdSession)

    const host = latest.host ?? ''
    await mutateTaskRecord(host, {
      action: 'link',
      id: latest.id,
      version: latest.version,
      sessionId: newSessionId,
      ...(sessionSnapshot ? { sessionSnapshot } : {})
    })
  }

  async function handleSendTaskToSession(taskId: string, sessionId: string) {
    if (!mounted.current) return
    const latest = allRowsRef.current.find((r) => String(r.id) === String(taskId))
    if (!latest) return
    const prompt = computeTaskPrefillPrompt(latest, sessionId)
    setError('', String(taskId))
    const res = await taskApi.sendToSession(sessionId, prompt)
    if (!mounted.current) return
    if (!res.ok) {
      setError(res.error.message, String(taskId))
      return
    }
    onSessionPrefillRef.current?.(sessionId, prompt, { consume: true })
    if (sendTimerRef.current) window.clearTimeout(sendTimerRef.current)
    setSendToast(l('已将任务内容发送到会话', 'Sent task details to session'))
    sendTimerRef.current = window.setTimeout(() => setSendToast(null), 3500)
  }

  async function handleCompleteWithUndo(row: HostedTask) {
    const host = row.host ?? ''
    const wasRecurring = isRecurringSchedule(row.schedule)
    const ok = await mutateTask(host, {
      action: 'complete',
      id: row.id,
      version: row.version
    })
    if (!ok || !mounted.current) return
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    setUndoToast({ host, id: row.id, title: row.title, recurringCycle: wasRecurring })
    undoTimerRef.current = window.setTimeout(() => {
      setUndoToast(null)
    }, 5500)
  }

  async function handleUndoComplete() {
    if (!undoToast) return
    const { host, id } = undoToast
    setUndoToast(null)
    if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current)
    const latest = allRowsRef.current.find((r) => (r.host ?? '') === host && r.id === id)
    const reopened = await mutateTaskRecord(host, {
      action: 'reopen',
      id,
      ...(latest ? { version: latest.version } : {})
    })
    if (reopened && mounted.current) {
      openTaskRef.current({ ...reopened, id: String(reopened.id), host }, undefined, { replace: true })
    }
  }

  async function handleAddSubtaskInline(
    parentTask: HostedTask,
    mode: 'keep-open' | 'collapse' = 'keep-open'
  ) {
    if (subtaskSubmittingRef.current || subtaskClosingRef.current) return
    const clean = subtaskDraftRef.current.trim()
    if (!clean) {
      closeSubtaskInline(true)
      return
    }
    const parentHost = parentTask.host ?? ''
    const parentId = parentTask.id
    const parentKey = taskKey(parentTask)
    subtaskSubmittingRef.current = true
    subtaskBlurredDuringSubmitRef.current = false
    try {
      const created = await mutateTaskRecord(parentHost, {
        action: 'create',
        fields: {
          title: clean,
          parent: parentId,
          planned: null,
          priority: 2
        }
      })
      if (!created || !mounted.current) return
      if (selectedKeyRef.current !== parentKey || subtaskClosingRef.current) return
      updateSubtaskDraft('')
      if (mode === 'collapse' || subtaskBlurredDuringSubmitRef.current) {
        closeSubtaskInline()
      } else {
        queueMicrotask(() => subtaskInputRef.current?.focus())
      }
    } finally {
      subtaskSubmittingRef.current = false
    }
  }

  async function handleAddCommentInline(targetTask: HostedTask) {
    const clean = inlineComment.trim()
    if (!clean) {
      setAddingNote(false)
      return
    }
    const host = targetTask.host ?? ''
    const ok = await mutateTask(host, {
      action: 'comment',
      id: targetTask.id,
      version: targetTask.version,
      note: clean
    })
    if (ok && mounted.current) {
      notes.current.delete(host + ':' + targetTask.id)
      setInlineComment('')
      setAddingNote(false)
    }
  }

  const createCandidateBlockers = useMemo(
    () =>
      creating
        ? buildCandidateBlockers(
            allRows.filter((r) => (r.host ?? '') === ''),
            { parentId: creating.parent ?? null, selectedDepends: creating.depends }
          )
        : [],
    [allRows, creating]
  )

  const emptyTitle = hasCriteria ? l('没有匹配的任务', 'No matching tasks') : l('暂无待办任务', 'No open tasks')

  const overflowMenuItems: DropdownMenuItemSpec[] = [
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
    {
      id: 'layout-detail',
      label:
        layout === 'list'
          ? '✓ ' + l('任务与详情视图', 'Tasks & detail')
          : l('任务与详情视图', 'Tasks & detail'),
      onSelect: () => {
        setReturnToArchive(false)
        setLayout('list')
      }
    },
    {
      id: 'layout-board',
      label:
        layout === 'board'
          ? '✓ ' + l('三泳道看板', 'Kanban board')
          : l('三泳道看板', 'Kanban board'),
      onSelect: () => {
        if (selection?.sessionId) clearSelection(true)
        setViewingCreate(false)
        setReturnToArchive(false)
        setLayout('board')
      }
    },
    ...(allArchivedRoots.length > 0 || allClosedRoots.length > 0 || layout === 'archive'
      ? [
          {
            id: 'archived',
            label:
              layout === 'archive' && archiveViewState.segment === 'archived'
                ? '✓ ' + l('已归档任务', 'Archived tasks')
                : l('已归档任务…', 'Archived tasks…'),
            onSelect: () => openArchiveView({ segment: 'archived' })
          }
        ]
      : []),
    ...(selected && !isCreateCanvas && layout === 'list' && !stale(selected.host ?? '')
      ? [
          ...(!selected.archived && selected.schedule
            ? [
                {
                  id: 'task-run-now',
                  disabled: selected.status === 'in_progress' || !!selected.activeCycleRunId || selected.missedScheduleAtMs !== undefined,
                  label: l('立即运行一次', 'Run once now'),
                  onSelect: () =>
                    void mutateTask(selected.host ?? '', {
                      action: 'runNow',
                      id: selected.id,
                      version: selected.version
                    })
                },
                {
                  id: 'task-toggle-pause',
                  label: selected.schedule.paused
                    ? l('恢复定时', 'Resume schedule')
                    : l('暂停定时', 'Pause schedule'),
                  onSelect: () =>
                    void mutateTask(selected.host ?? '', {
                      action: selected.schedule?.paused ? 'resume' : 'pause',
                      id: selected.id,
                      version: selected.version
                    })
                },
                {
                  id: 'task-unschedule',
                  label: l('取消定时', 'Clear schedule'),
                  onSelect: () =>
                    void mutateTask(selected.host ?? '', {
                      action: 'unschedule',
                      id: selected.id,
                      version: selected.version
                    })
                },
                ...(isRecurringSchedule(selected.schedule)
                  ? [
                      {
                        id: 'task-end-recurrence',
                        label: l('结束循环并完成', 'End recurrence & complete'),
                        onSelect: () =>
                          void mutateTask(selected.host ?? '', {
                            action: 'complete',
                            id: selected.id,
                            version: selected.version,
                            endRecurrence: true
                          })
                      }
                    ]
                  : [])
              ]
            : []),
          {
            id: 'task-duplicate',
            label: l('复制当前任务', 'Duplicate task'),
            onSelect: () => startDraft(duplicateTaskFields(selected))
          },
          ...(selected.status === 'in_progress' && !selected.archived
            ? [
                {
                  id: 'task-backlog',
                  label: l('退回待办', 'Return to to-do'),
                  onSelect: () =>
                    void mutateTask(selected.host ?? '', {
                      action: 'backlog',
                      id: selected.id,
                      version: selected.version
                    })
                }
              ]
            : []),
          ...(!selected.archived
            ? [
                {
                  id: 'task-archive',
                  label: l('归档当前任务', 'Archive task'),
                  onSelect: () =>
                    void mutateTask(selected.host ?? '', {
                      action: 'archive',
                      id: selected.id,
                      version: selected.version
                    })
                }
              ]
            : []),
          ...(!selected.archived && selected.status !== 'done' && selected.status !== 'cancelled'
            ? [
                {
                  id: 'task-cancel',
                  danger: true,
                  label: l('取消当前任务', 'Cancel task'),
                  onSelect: () =>
                    void mutateTask(
                      selected.host ?? '',
                      { action: 'cancel', id: selected.id, version: selected.version },
                      { target: selected }
                    )
                }
              ]
            : [])
        ]
      : []),
    {
      id: 'sync-log',
      label: l('同步与合并记录…', 'Sync & merge log…'),
      onSelect: () => setSyncLogOpen(true)
    }
  ]

  const sortOptions: readonly { readonly id: TaskSortMode; readonly label: string }[] = [
    { id: 'smart', label: l('智能推荐', 'Smart') },
    { id: 'priority', label: l('按优先级', 'Priority') },
    { id: 'due', label: l('按计划 / 截止日', 'Planned / due date') },
    { id: 'created', label: l('按最近创建', 'Newest created') }
  ]
  const activeSortLabel = sortOptions.find((opt) => opt.id === sortMode)?.label ?? sortOptions[0]!.label
  const sortMenuItems: DropdownMenuItemSpec[] = sortOptions.map((opt) => ({
    id: opt.id,
    label: opt.label,
    icon: sortMode === opt.id ? <CheckIcon size={14} aria-hidden /> : null,
    onSelect: () => setSortMode(opt.id)
  }))

  const sidebarHeaderActions = (
    <div className="task-sidebar__header-actions">
      <DropdownMenu
        items={sortMenuItems}
        tooltip={l(`排序：${activeSortLabel}`, `Sort: ${activeSortLabel}`)}
        trigger={
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm task-sidebar__sort-btn"
            size="sm"
            data-active={sortMode !== 'smart' ? 'true' : undefined}
            aria-label={l('任务排序', 'Sort tasks')}
          >
            <SortIcon size={15} aria-hidden />
            {sortMode !== 'smart' && <span className="task-sidebar__sort-dot" aria-hidden />}
          </v-button>
        }
      />
      <Tooltip content={searchOpen ? l('收起搜索', 'Hide search') : l('搜索任务 (/)', 'Search tasks (/)')}>
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
          size="sm"
          data-active={searchOpen || query.length > 0 ? 'true' : undefined}
          aria-label={searchOpen ? l('收起搜索', 'Hide search') : l('搜索任务', 'Search tasks')}
          onClick={() => {
            const next = !(searchOpen || query.length > 0)
            setSearchOpen(next)
            if (next) queueMicrotask(() => searchInputRef.current?.focus())
            else search('')
          }}
        >
          <SearchIcon size={15} aria-hidden />
        </v-button>
      </Tooltip>
      <Tooltip content={layout === 'board' && !isCreateCanvas ? l('返回任务详情', 'Back to task detail') : l('看板总览', 'Board overview')}>
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
          size="sm"
          data-active={(layout === 'board' && !isCreateCanvas) ? 'true' : undefined}
          aria-label={l('看板视图', 'Board view')}
          onClick={() => {
            const next = isCreateCanvas ? 'board' : layout === 'board' ? 'list' : 'board'
            if (next === 'board' && selection?.sessionId) clearSelection(true)
            setViewingCreate(false)
            setReturnToArchive(false)
            setLayout(next)
            shellSlots?.onNavigate?.()
          }}
        >
          <BoardIcon size={15} aria-hidden />
        </v-button>
      </Tooltip>
      <Tooltip content={l('新建任务 (N)', 'New task (N)')}>
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
          size="sm"
          disabled={!!creationHint}
          aria-label={l('新建任务', 'New task')}
          onClick={() => {
            openCreateCard()
            shellSlots?.onNavigate?.()
          }}
        >
          <PlusIcon size={16} aria-hidden />
        </v-button>
      </Tooltip>
    </div>
  )

  const sidebarBodyContent = (
    <div className="task-sidebar">
      {!shellSlots && (
        <div className="task-sidebar__standalone-head">
          <strong>{l('任务中心', 'Tasks')}</strong>
          {sidebarHeaderActions}
        </div>
      )}

      {(searchOpen || query.length > 0) && (
        <div className="task-sidebar__controls">
          <div className="task-search">
            <SearchIcon size={14} aria-hidden />
            <v-input
              ref={searchInputRef}
              type="search"
              aria-label={l('搜索', 'Search')}
              placeholder={l('搜索任务、备注、已完成记录…', 'Search tasks, notes, history…')}
              value={query}
              oninput={(e) => {
                search(e.detail.value)
              }}
              onkeydown={(e) => {
                if (e.key === 'Escape') {
                  search('')
                  setSearchOpen(false)
                }
              }}
            />
            <v-button
              type="button"
              className="task-search__close"
              aria-label={l('关闭搜索', 'Close search')}
              onClick={() => {
                search('')
                setSearchOpen(false)
              }}
            >
              <CloseIcon size={12} />
            </v-button>
          </div>
        </div>
      )}

      <TaskTree
        allRows={allRows}
        inProgressRoots={inProgressRoots}
        upcomingRoots={upcomingRoots}
        todoRoots={todoRoots}
        today={today}
        searching={hasCriteria}
        matchedKeys={matchedKeys}
        archiveActive={layout === 'archive' && !isCreateCanvas}
        sessionsEntry={onOpenSession && (
          <v-button type="button" className="task-tree__archive-btn" data-sessions-entry="true"
            data-active={layout === 'sessions' && !isCreateCanvas ? 'true' : undefined}
            aria-current={layout === 'sessions' && !isCreateCanvas ? 'page' : undefined}
            onClick={() => {
              if (selection?.sessionId) clearSelection(true)
              setNavigationError('')
              setViewingCreate(false)
              setReturnToArchive(false)
              setLayout('sessions')
              shellSlots?.onNavigate?.()
            }}>
            <SessionKindIcon kind="project" size={13} />
            <span className="task-tree__archive-label">{l('全部会话', 'All sessions')}</span>
            <small className="task-tree__archive-count">{directory.length}</small>
          </v-button>
        )}
        matchedArchiveCount={matchedArchiveCount}
        creatingDraftTitle={isCreateCanvas ? draftTitlePreview : undefined}
        busy={pendingKeys.size > 0}
        relations={relations}
        progress={progress}
        progressByHost={progressByHost}
        attention={attention}
        error={selection?.sessionId ? navigationError || error : undefined}
        emptyText={emptyTitle}
        selection={effectiveSelection}
        sessionsById={sessionsById}
        botName={botName}
        resolveMirror={resolveSessionMirror}
        canChange={(row) => canEditTask(row) && !stale(row.host ?? '') && !pendingKeys.has(taskKey(row))}
        onFocusDraft={() => {
          document.querySelector<HTMLElementTagNameMap['v-input']>('.task-inline-card--create .task-inline-card__title')?.focus()
        }}
        onOpen={(row, sid) => openTask(row, sid, { fromArchive: false })}
        onComplete={(row) => void handleCompleteWithUndo(row)}
        onReopen={(row) => {
          void mutateTask(row.host ?? '', { action: 'reopen', id: row.id, version: row.version })
        }}
        onOpenArchiveView={() => openArchiveView({ transferSearch: hasCriteria && matchedArchiveCount > 0 })}
      />
    </div>
  )

  const headerOverflowMenu = (
    <DropdownMenu
      items={overflowMenuItems}
      tooltip={l('更多操作与视图', 'More actions & views')}
      trigger={
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" aria-label={l('视图与搜索', 'View & search')}>
          <MoreIcon size={17} />
        </v-button>
      }
    />
  )

  const topbarLeft = selection?.sessionId ? (
    <div className="task-path">
      {selected ? (
        <v-button
          type="button"
          className="task-path__back"
          aria-label={l('返回任务详情', 'Back to task detail') + ' · ' + selected.title}
          onClick={() => openTask(selected)}
        >
          <TaskIcon size={13} aria-hidden />
          <span>{path.map((r) => r.title).join(' › ')}</span>
        </v-button>
      ) : (
        <v-button type="button" className="task-path__back" onClick={() => clearSelection(true)}>
          ← {l('任务中心', 'Tasks')}
        </v-button>
      )}
    </div>
  ) : isCreateCanvas ? (
    <span className="task-topbar-title">
      <PlusIcon size={15} aria-hidden />
      <span>{creating?.parent ? l('新建子任务', 'New subtask') : l('新建任务', 'New task')}</span>
    </span>
  ) : layout === 'board' ? (
    <span className="task-topbar-title">
      <BoardIcon size={15} aria-hidden />
      <span>{l('看板总览', 'Board overview')}</span>
    </span>
  ) : layout === 'sessions' ? (
    <span className="task-topbar-title">
      <SessionKindIcon kind="project" size={15} />
      <span>{l('全部会话', 'All sessions')}</span>
    </span>
  ) : layout === 'archive' ? (
    <span className="task-topbar-title">
      <BoardIcon size={15} aria-hidden />
      <span>{l('全部任务', 'All tasks')}</span>
    </span>
  ) : returnToArchive ? (
    <div className="task-path">
      <v-button
        type="button"
        className="task-path__back"
        data-return-archive="true"
        onClick={() => {
          setReturnToArchive(false)
          setLayout('archive')
        }}
      >
        ← <span>{l('返回全部任务', 'All tasks')}</span>
      </v-button>
      {selected && (
        <span className="task-path__crumb">
          <span className="task-path__sep" aria-hidden>›</span>
          <span className="task-path__current">{selected.title}</span>
        </span>
      )}
    </div>
  ) : selected && path.length > 1 ? (
    <div className="task-path">
      {path.slice(0, -1).map((ancestor) => (
        <span key={taskKey(ancestor)} className="task-path__crumb">
          <v-button type="button" onClick={() => openTask(ancestor)}>
            {ancestor.title}
          </v-button>
          <span className="task-path__sep" aria-hidden>›</span>
        </span>
      ))}
      <span className="task-path__current">{selected.title}</span>
    </div>
  ) : selected ? (
    <span className="task-topbar-title">
      <span>{selected.archived ? l('已归档任务', 'Archived task') : selected.status === 'done' || selected.status === 'cancelled' ? l('已完成任务', 'Completed task') : l('任务详情', 'Task detail')}</span>
    </span>
  ) : (
    <span className="task-topbar-title">
      <span>{l('任务中心', 'Tasks')}</span>
    </span>
  )

  const selectedDeleteInfo = selected
    ? canPermanentlyDeleteTask(allRows, selected)
    : { allowed: false, descendantCount: 0 }

  const topbarRight = !selection?.sessionId ? (
    <div className="task-topbar-actions">
      {isCreateCanvas ? (
        <small className="task-topbar-hint">{l('Enter 创建 · ⌘Enter 连建 · Esc 取消', 'Enter add · ⌘Enter next · Esc cancel')}</small>
      ) : layout !== 'list' ? (
        <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
          size="sm"
          onClick={() => {
            setReturnToArchive(false)
            setLayout('list')
          }}
        >
          {l('返回详情视图', 'Detail view')}
        </v-button>
      ) : selected && !stale(selected.host ?? '') ? (
        <>
          {selected.archived ? (
            <>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={pendingKeys.has(taskKey(selected))}
                onClick={() =>
                  void mutateTask(selected.host ?? '', {
                    action: 'restore',
                    id: selected.id,
                    version: selected.version
                  })
                }
              >
                {l('恢复任务', 'Restore')}
              </v-button>
              {selectedDeleteInfo.allowed && (
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  disabled={pendingKeys.has(taskKey(selected))}
                  onClick={() =>
                    void mutateTask(
                      selected.host ?? '',
                      { action: 'delete', id: selected.id, version: selected.version },
                      { target: selected }
                    )
                  }
                >
                  <TrashIcon size={13} aria-hidden />
                  {l('永久删除', 'Delete permanently')}
                </v-button>
              )}
            </>
          ) : selected.status === 'done' || selected.status === 'cancelled' ? (
            <>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={pendingKeys.has(taskKey(selected))}
                onClick={() =>
                  void mutateTask(selected.host ?? '', {
                    action: 'reopen',
                    id: selected.id,
                    version: selected.version
                  })
                }
              >
                <RotateCcwIcon size={13} aria-hidden />
                {l('重新打开', 'Reopen')}
              </v-button>
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                size="sm"
                disabled={pendingKeys.has(taskKey(selected))}
                onClick={() =>
                  void mutateTask(selected.host ?? '', {
                    action: 'archive',
                    id: selected.id,
                    version: selected.version
                  })
                }
              >
                <ArchiveIcon size={13} aria-hidden />
                {l('归档', 'Archive')}
              </v-button>
            </>
          ) : null}
        </>
      ) : null}
      {headerOverflowMenu}
    </div>
  ) : null

  function renderTaskDetailCanvas(row: HostedTask) {
    const host = row.host ?? ''
    const rowRows = allRows.filter((r) => (r.host ?? '') === host)
    const blockers = dependenciesOf(rowRows, row)
    const isBlocked = blockers.length > 0
    const editable = !stale(host) && canEditTask(row)
    const isRule = isRecurringSchedule(row.schedule)
    const busy = pendingKeys.has(taskKey(row))
    const sortedRuns = [...(row.runs ?? [])].sort((a, b) => b.triggeredAtMs - a.triggeredAtMs)
    const showAllRuns = runsExpandedIds.has(taskKey(row))
    const visibleRuns = showAllRuns ? sortedRuns : sortedRuns.slice(0, 5)

    const eventsMap: Record<string, string> = {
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

    const parsedHistory = row.history
      .flatMap((event, index) => {
        const entry = taskOperation(event)
        return entry ? [{ entry, index }] : []
      })
      .reverse()

    const commentEntries = parsedHistory.filter(({ entry }) => entry.action === 'comment' && entry.note)

    const rowCandidateBlockers = buildCandidateBlockers(rowRows, {
      targetId: row.id,
      parentId: row.parent,
      selectedDepends: row.depends
    })
    const resolvedDependencies = new Map(
      rowRows.map((r) => [r.id, { id: r.id, title: r.title, status: r.status, archived: r.archived }])
    )
    const hasSubtasksSection = !isRule && (children.length > 0 || addingSubtask)
    const hasNotesSection = commentEntries.length > 0 || addingNote

    return (
      <div className="task-editor" ref={detail} tabIndex={-1}>
        <TaskInlineEditCard
          key={taskKey(row)}
          task={row}
          today={today}
          assignees={displayAssignees}
          workspaces={displayWorkspaces}
          sessions={displaySessions}
          sessionsById={sessionsById}
          candidateBlockers={rowCandidateBlockers}
          resolvedDependencies={resolvedDependencies}
          hasSubtasksSection={hasSubtasksSection}
          hasNotesSection={hasNotesSection}
          knownTags={knownTags}
          autostartState={autostartState}
          onOpenSettings={onOpenSettings}
          botName={botName}
          resolveSessionMirror={resolveSessionMirror}
          blocked={isBlocked}
          readOnly={stale(host)}
          busy={busy}
          error={errors.get(row.id) ?? ''}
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
            void mutateTask(host, { action, id: row.id, version: row.version, ...extra }, { target: row })
          }}
          onOpenSession={(id) => openTask(row, id)}
          onCreateSession={
            onCreateSession
              ? (targetType, targetId) => handleStartNewSessionForTask(row.id, targetType, targetId)
              : undefined
          }
          onSendToSession={(id) => handleSendTaskToSession(row.id, id)}
          onOpenDependency={(depId) => {
            const targetDep = rowRows.find((r) => r.id === depId)
            if (targetDep) openTask(targetDep)
          }}
          onStartAddSubtask={openSubtaskInline}
          onStartAddNote={() => {
            sectionOpenedAtRef.current = performance.now()
            setAddingNote(true)
            queueMicrotask(() => commentInputRef.current?.focus())
          }}
          onCollapse={() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur()
            }
          }}
          drafts={drafts.current}
        />

        {pendingSessions.length > 0 && (
          <section className="task-attention">
            <div className="task-session-list__head">
              <span className="task-session-list__title">
                <span>{l('待处理子任务会话', 'Sessions needing attention')}</span>
                <b>{pendingSessions.length}</b>
              </span>
            </div>
            <div className="task-attention__list">
              {pendingSessions.map((item) => (
                <v-button
                  type="button"
                  key={item.id}
                  className="task-attention__item"
                  data-heat={item.heat}
                  data-task-target={'attention:' + item.id}
                  onClick={() => openTask(item.owner, item.id)}
                >
                  <StatusIcon tone={item.tone} pulse={item.pulse} title={item.stateText}>
                    <SessionKindIcon kind={item.kind} size={15} />
                  </StatusIcon>
                  <span>{targetLabel(item)}</span>
                </v-button>
              ))}
            </div>
          </section>
        )}

        {hasSubtasksSection && (() => {
          const openChildren = children.filter((c) => c.status !== 'done' && c.status !== 'cancelled')
          const closedChildren = children.filter((c) => c.status === 'done' || c.status === 'cancelled')
          const isDetailClosedOpen = expandedDetailSubtasks.has(taskKey(row))
          const renderSubtaskRow = (child: HostedTask) => {
            const childClosed = child.status === 'done' || child.status === 'cancelled'
            const childKey = taskKey(child)
            const childBlocked = Boolean(relations.waiting.get(childKey)?.size)
            const childSummary = summarizeTaskSessions(child, mirrorOptions, attention.get(childKey))
            return (
              <div key={child.id} className="task-subtask-row" data-status={child.status}>
                <v-button
                  type="button"
                  className="task-checkbox"
                  data-checked={childClosed ? 'true' : undefined}
                  data-blocked={(!childClosed && childBlocked) ? 'true' : undefined}
                  disabled={!editable || (!childClosed && childBlocked) || pendingKeys.has(childKey)}
                  aria-label={(childClosed ? l('重新打开', 'Reopen') : l('标记完成', 'Mark done')) + ' ' + child.title}
                  onClick={() => {
                    if (childClosed) {
                      void mutateTask(child.host ?? '', { action: 'reopen', id: child.id, version: child.version })
                    } else {
                      void handleCompleteWithUndo(child)
                    }
                  }}
                >
                  {childClosed && <CheckIcon size={11} strokeWidth={3} />}
                </v-button>

                <v-button
                  type="button"
                  className="task-subtask-row__title"
                  data-task-target={'child:' + child.id}
                  onClick={() => openTask(child)}
                >
                  {child.title}
                </v-button>

                {childSummary && (
                  <v-button
                    type="button"
                    className="task-bot-pill"
                    data-heat={childSummary.heat}
                    onClick={() => {
                      if (childSummary.directSessionId) {
                        openTask(childSummary.directOwner ?? child, childSummary.directSessionId)
                      } else {
                        openTask(child)
                      }
                    }}
                  >
                    <StatusDot tone={childSummary.tone} pulse={childSummary.pulse} />
                    <span>{childSummary.label}</span>
                  </v-button>
                )}
              </div>
            )
          }
          return (
          <section className="task-subtasks-section" aria-label={l('子任务', 'Subtasks')}>
            <div className="task-session-list__head">
              <span className="task-session-list__title">
                <span>{l('子任务', 'Subtasks')}</span>
                {count && (
                  <b>
                    {count.done}/{count.total}
                  </b>
                )}
              </span>
              {editable && (
                <div className="task-session-list__actions">
                  <v-button
                    type="button"
                    className="task-session-list__add"
                    aria-label={l('添加子任务', 'Add subtask')}
                    onPointerDown={(e) => e.preventDefault()}
                    onClick={openSubtaskInline}
                  >
                    <PlusIcon size={12} aria-hidden />
                    <span>{l('添加', 'Add')}</span>
                  </v-button>
                </div>
              )}
            </div>

            <div className="task-subtasks-list">
              {openChildren.map(renderSubtaskRow)}

              {editable && addingSubtask && (
                <form ref={connectForm}
                  className="task-subtask-add task-subtask-add--active"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (!subtaskDraftRef.current.trim()) {
                      closeSubtaskInline(true)
                      return
                    }
                    void handleAddSubtaskInline(row, 'keep-open')
                  }}
                >
                  <span className="task-checkbox task-checkbox--draft" aria-hidden />
                  <v-input
                    ref={subtaskInputRef}
                    aria-label={l('添加子任务', 'Add subtask')}
                    placeholder={l('输入子任务标题，回车连建（Esc 收起）…', 'Subtask title, Enter to add (Esc to close)…')}
                    maxlength={160}
                    value={subtaskDraft}
                    onFocus={() => {
                      subtaskBlurredDuringSubmitRef.current = false
                    }}
                    oninput={(e) => updateSubtaskDraft(e.detail.value)}
                    onBlur={() => {
                      if (subtaskClosingRef.current) return
                      if (subtaskSubmittingRef.current) {
                        subtaskBlurredDuringSubmitRef.current = true
                        return
                      }
                      if (!subtaskDraftRef.current.trim()) {
                        if (performance.now() - sectionOpenedAtRef.current < 150) {
                          queueMicrotask(() => subtaskInputRef.current?.focus())
                          return
                        }
                        closeSubtaskInline(true)
                        return
                      }
                      void handleAddSubtaskInline(row, 'collapse')
                    }}
                    onkeydown={(e) => {
                      if (e.isComposing || e.keyCode === 229) return
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        e.stopPropagation()
                        closeSubtaskInline(true)
                      } else if (e.key === 'Enter') {
                        e.preventDefault()
                        e.stopPropagation()
                        if (!subtaskDraftRef.current.trim()) {
                          closeSubtaskInline(true)
                          return
                        }
                        void handleAddSubtaskInline(row, 'keep-open')
                      }
                    }}
                  />
                </form>
              )}

              {closedChildren.length > 0 && (
                <div className="task-subtasks-closed">
                  <v-button
                    type="button"
                    className="task-subtasks-closed-toggle"
                    aria-expanded={String(isDetailClosedOpen)}
                    onClick={() => {
                      const k = taskKey(row)
                      setExpandedDetailSubtasks((prev) => {
                        const next = new Set(prev)
                        if (next.has(k)) next.delete(k)
                        else next.add(k)
                        return next
                      })
                    }}
                  >
                    {isDetailClosedOpen ? (
                      <ChevronDownIcon size={12} aria-hidden />
                    ) : (
                      <ChevronRightIcon size={12} aria-hidden />
                    )}
                    <span>
                      {l(`已结束子任务 (${closedChildren.length})`, `Closed subtasks (${closedChildren.length})`)}
                    </span>
                  </v-button>
                  {isDetailClosedOpen && (
                    <div className="task-subtasks-closed-list">
                      {closedChildren.map(renderSubtaskRow)}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
          )
        })()}

        {sortedRuns.length > 0 && (
          <section className="task-runs-section" aria-label={l('历次运行', 'Run history')}>
            <Disclosure
              defaultOpen
              className="task-runs-disclosure"
              summary={`${l('历次运行', 'Run history')} (${sortedRuns.length})`}
            >
              <div className="task-runs-list">
                {visibleRuns.map((run) => {
                  const tone = runStatusTone(run.status)
                  const runTime = formatTaskDate(run.triggeredAtMs, locale)
                  const sessionMeta = run.sessionId ? sessionsById.get(run.sessionId) : undefined
                  const sessionLabel =
                    sessionMeta?.title ??
                    (run.sessionId ? row.sessionRefs?.[run.sessionId]?.title : undefined) ??
                    l('查看会话', 'Open session')
                  return (
                    <div key={run.runId} className="task-run-row" data-run-status={run.status}>
                      <StatusDot tone={tone} pulse={run.status === 'running'} />
                      <span className="task-run-row__time">{runTime}</span>
                      <span className="task-run-row__status" data-run-status={run.status}>
                        {runStatusLabel(run.status, locale)}
                      </span>
                      {run.error && (
                        <span className="task-run-row__error" title={run.error}>
                          {run.error}
                        </span>
                      )}
                      {run.sessionId && (
                        <v-button
                          type="button"
                          className="task-run-row__session"
                          onClick={() => openTask(row, run.sessionId)}
                        >
                          <SessionKindIcon
                            kind={
                              sessionMeta?.kind ??
                              (run.sessionId ? row.sessionRefs?.[run.sessionId]?.kind : undefined) ??
                              'bot'
                            }
                            size={13}
                          />
                          <span>{sessionLabel}</span>
                        </v-button>
                      )}
                    </div>
                  )
                })}
                {sortedRuns.length > 5 && (
                  <v-button
                    type="button"
                    className="task-runs-more"
                    onClick={() => {
                      const k = taskKey(row)
                      setRunsExpandedIds((prev) => {
                        const next = new Set(prev)
                        if (next.has(k)) next.delete(k)
                        else next.add(k)
                        return next
                      })
                    }}
                  >
                    {showAllRuns
                      ? l('收起历史记录', 'Show fewer runs')
                      : l(`展开其余 ${sortedRuns.length - 5} 条`, `Show ${sortedRuns.length - 5} more runs`)}
                  </v-button>
                )}
              </div>
            </Disclosure>
          </section>
        )}

        {(hasNotesSection || parsedHistory.length > 0) && (
          <section className="task-notes-section" aria-label={l('备注与动态', 'Notes & activity')}>
            {hasNotesSection && (
              <div className="task-session-list__head">
                <span className="task-session-list__title">
                  <span>{l('备注', 'Notes')}</span>
                  {commentEntries.length > 0 && <b>{commentEntries.length}</b>}
                </span>
                {editable && !addingNote && (
                  <div className="task-session-list__actions">
                    <v-button
                      type="button"
                      className="task-session-list__add"
                      aria-label={l('添加备注', 'Add note')}
                      onClick={() => {
                        sectionOpenedAtRef.current = performance.now()
                        setAddingNote(true)
                        queueMicrotask(() => commentInputRef.current?.focus())
                      }}
                    >
                      <PlusIcon size={12} aria-hidden />
                      <span>{l('备注', 'Note')}</span>
                    </v-button>
                  </div>
                )}
              </div>
            )}

            {editable && addingNote && (
              <form ref={connectForm}
                className="task-comment-inline"
                onSubmit={(e) => {
                  e.preventDefault()
                  void handleAddCommentInline(row)
                }}
              >
                <textarea
                  ref={commentInputRef}
                  rows={1}
                  aria-label={l('添加备注', 'Add a note')}
                  placeholder={l('写一句进展备注，回车发送（Shift+Enter 换行 · Esc 收起）…', 'Write a note, Enter to post (Shift+Enter newline · Esc close)…')}
                  value={inlineComment}
                  onChange={(e) => {
                    notes.current.set(host + ':' + row.id, e.target.value)
                    setInlineComment(e.target.value)
                  }}
                  onBlur={() => {
                    if (!inlineComment.trim()) {
                      if (performance.now() - sectionOpenedAtRef.current < 150) {
                        queueMicrotask(() => commentInputRef.current?.focus())
                        return
                      }
                      notes.current.delete(host + ':' + row.id)
                      setAddingNote(false)
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      if (!inlineComment.trim()) {
                        notes.current.delete(host + ':' + row.id)
                      }
                      setAddingNote(false)
                    } else if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handleAddCommentInline(row)
                    }
                  }}
                />
                {inlineComment.trim() && (
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" type="submit" disabled={busy}>
                    {l('发送', 'Post')}
                  </v-button>
                )}
              </form>
            )}

            {commentEntries.length > 0 && (
              <div className="task-comments-list">
                {commentEntries.map(({ entry, index }) => {
                  const authorInfo = formatTaskHistoryAuthor(entry.author, row, { sessionsById, botName, locale })
                  return (
                    <div key={index} className="task-comment-card">
                      <div className="task-comment-card__meta">
                        <strong
                          className={authorInfo.isSession ? 'task-author-pill' : undefined}
                          data-author-kind={authorInfo.isSession ? 'session' : undefined}
                        >
                          {authorInfo.label}
                        </strong>
                        <small>{formatTaskDate(entry.time, locale)}</small>
                      </div>
                      <div className="task-comment-card__body">
                        <MarkdownContent content={taskMarkdown(entry.note ?? '')} />
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {parsedHistory.length > 0 && (
              <Disclosure
                className="task-history"
                summary={`${l('动态记录', 'Activity log')} · ${parsedHistory.length}`}
              >
                <div className="task-history__list">
                  {parsedHistory.map(({ entry, index }) => {
                    const authorInfo = formatTaskHistoryAuthor(entry.author, row, { sessionsById, botName, locale })
                    return (
                      <div className="task-event" key={index}>
                        <div>
                          <strong
                            className={authorInfo.isSession ? 'task-author-pill' : undefined}
                            data-author-kind={authorInfo.isSession ? 'session' : undefined}
                          >
                            {authorInfo.label}
                          </strong>{' '}
                          {eventsMap[entry.action] ?? l('更新了任务', 'updated the task')}
                        </div>
                        <small>{formatTaskDate(entry.time, locale)}</small>
                        {entry.note && <p>{entry.note}</p>}
                      </div>
                    )
                  })}
                </div>
              </Disclosure>
            )}
          </section>
        )}
      </div>
    )
  }

  return (
    <>
      <section
        data-plugin-busy={pendingKeys.size > 0 || undefined}
        data-in-shell={shellSlots ? 'true' : undefined}
        hidden={!active}
        aria-label={l('任务中心', 'Tasks')}
        className="hb-tasks task-page"
      >
        {shellSlots && active ? (
          <FeatureContent explorer={sidebarBodyContent} toolbar={sidebarHeaderActions}
            title={topbarLeft} actions={topbarRight} />
        ) : (
          !shellSlots && sidebarBodyContent
        )}

        <div className="task-work">
          {!shellSlots && (
            <header className="task-standalone-topbar">
              <div className="task-standalone-topbar__left">{topbarLeft}</div>
              {topbarRight}
            </header>
          )}

          <div className="task-page-body" ref={body} tabIndex={-1}>
            {navigationError && <Banner variant="warning">{navigationError}</Banner>}
            {loadError && (
              <Banner variant="danger">{loadError.replaceAll('Task management is disabled', disabledText)}</Banner>
            )}
            {errors.get('') && <Banner variant="danger">{errors.get('')}</Banner>}
            {creationHint && !loadError && <Banner variant="warning">{creationHint}</Banner>}

            {creating && (
              <div className="task-create-canvas" hidden={!isCreateCanvas}>
                <TaskInlineCreateCard
                  key={createSeq}
                  initial={creating}
                  today={today}
                  assignees={displayAssignees}
                  workspaces={displayWorkspaces}
                  sessions={displaySessions}
                  sessionsById={sessionsById}
                  candidateBlockers={createCandidateBlockers}
                  knownTags={knownTags}
                  autostartState={autostartState}
                  onOpenSettings={onOpenSettings}
                  busy={pendingKeys.has(':create')}
                  error={errors.get(':create') ?? ''}
                  onTitleChange={setDraftTitlePreview}
                  onCancel={() => {
                    setViewingCreate(false)
                    setCreating(null)
                    setDraftTitlePreview('')
                    setError('', ':create')
                  }}
                  onCreate={async (fields, keepOpen, schedule) => {
                    const sessionRefs: Record<string, NonNullable<ReturnType<typeof buildSessionSnapshot>>> = {}
                    for (const sid of fields.sessionIds ?? []) {
                      const snap = buildSessionSnapshot(sid)
                      if (snap) sessionRefs[sid] = snap
                    }
                    const created = await mutateTaskRecord('', {
                      action: 'create',
                      fields: Object.keys(sessionRefs).length ? { ...fields, sessionRefs } : fields,
                      ...(schedule?.at !== undefined ? { at: schedule.at } : {}),
                      ...(schedule?.recurrence ? { recurrence: schedule.recurrence } : {})
                    })
                    if (!created) return false
                    if (!keepOpen) {
                      setCreating(null)
                      setViewingCreate(false)
                      setDraftTitlePreview('')
                      if (layoutRef.current !== 'board' && layoutRef.current !== 'archive') {
                        openTaskRef.current({ ...created, id: String(created.id), host: '' }, undefined, {
                          fromArchive: false
                        })
                      }
                    } else {
                      setDraftTitlePreview('')
                    }
                    return true
                  }}
                  onCreateAndStart={async (fields, schedule) => {
                    const sessionRefs: Record<string, NonNullable<ReturnType<typeof buildSessionSnapshot>>> = {}
                    for (const sid of fields.sessionIds ?? []) {
                      const snap = buildSessionSnapshot(sid)
                      if (snap) sessionRefs[sid] = snap
                    }
                    const created = await mutateTaskRecord('', {
                      action: 'create',
                      fields: Object.keys(sessionRefs).length ? { ...fields, sessionRefs } : fields,
                      ...(schedule?.at !== undefined ? { at: schedule.at } : {}),
                      ...(schedule?.recurrence ? { recurrence: schedule.recurrence } : {})
                    })
                    if (!created) return false
                    setCreating(null)
                    setViewingCreate(false)
                    setDraftTitlePreview('')
                    const started = await mutateTaskRecord('', {
                      action: 'start',
                      id: created.id,
                      version: created.version
                    })
                    const finalRecord = started ?? created
                    if (layoutRef.current !== 'board' && layoutRef.current !== 'archive') {
                      openTaskRef.current({ ...finalRecord, id: String(finalRecord.id), host: '' }, undefined, {
                        fromArchive: false
                      })
                    }
                    return true
                  }}
                  onCreateWithNewSession={
                    onCreateSession
                      ? async (fields, newSession, keepOpen, schedule) => {
                          const sessionRefs: Record<string, NonNullable<ReturnType<typeof buildSessionSnapshot>>> = {}
                          for (const sid of fields.sessionIds ?? []) {
                            const snap = buildSessionSnapshot(sid)
                            if (snap) sessionRefs[sid] = snap
                          }
                          const created = await mutateTaskRecord('', {
                            action: 'create',
                            fields: Object.keys(sessionRefs).length ? { ...fields, sessionRefs } : fields,
                            ...(schedule?.at !== undefined ? { at: schedule.at } : {}),
                            ...(schedule?.recurrence ? { recurrence: schedule.recurrence } : {})
                          })
                          if (!created) return false
                          if (!keepOpen) {
                            setCreating(null)
                            setViewingCreate(false)
                            setDraftTitlePreview('')
                            if (layoutRef.current !== 'board' && layoutRef.current !== 'archive') {
                              openTaskRef.current({ ...created, id: String(created.id), host: '' }, undefined, {
                                fromArchive: false
                              })
                            }
                          } else {
                            setDraftTitlePreview('')
                          }
                          await handleStartNewSessionForTask(
                            String(created.id),
                            newSession.targetType,
                            newSession.targetId
                          )
                          return true
                        }
                      : undefined
                  }
                />
              </div>
            )}

            {isCreateCanvas ? null : layout === 'sessions' ? (
              <AllSessions sessions={directory} hostName={hostName}
                offline={id => Boolean(hosts.find(h => h.id === id)?.offline)}
                open={id => {
                  setNavigationError('')
                  const outcome = onOpenSessionRef.current?.(id)
                  if (outcome?.status === 'unavailable') setNavigationError(unavailableSessionMessage(outcome.reason))
                  else if (outcome?.status === 'opened') shellSlots?.onNavigate?.()
                }} />
            ) : !loaded ? (
              !loadError && <p role="status">{l('正在加载任务…', 'Loading tasks…')}</p>
            ) : layout === 'board' ? (
              <TaskBoard
                key="unified-board"
                visible={boardVisible}
                today={today}
                onPlan={(row, planned) =>
                  void mutateTask(row.host ?? '', {
                    action: 'edit',
                    id: row.id,
                    version: row.version,
                    fields: { planned }
                  })
                }
                onPriority={(row, priority) =>
                  void mutateTask(row.host ?? '', {
                    action: 'edit',
                    id: row.id,
                    version: row.version,
                    fields: { priority }
                  })
                }
                onBacklog={(row) =>
                  void mutateTask(row.host ?? '', {
                    action: 'backlog',
                    id: row.id,
                    version: row.version
                  })
                }
                onArchive={(row) =>
                  void mutateTask(row.host ?? '', {
                    action: 'archive',
                    id: row.id,
                    version: row.version
                  })
                }
                onCancelTask={(row) =>
                  void mutateTask(
                    row.host ?? '',
                    { action: 'cancel', id: row.id, version: row.version },
                    { target: row }
                  )
                }
                onDuplicate={(row) => startDraft(duplicateTaskFields(row))}
                onAddSubtask={(row) => {
                  const rowKey = taskKey(row)
                  if (selected && taskKey(selected) === rowKey) {
                    openSubtaskInline()
                  } else {
                    pendingAddSubtaskKeyRef.current = rowKey
                  }
                  openTask(row)
                }}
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
                onOpenSession={(id, owner) => openTask(owner, id)}
                relations={relations}
                attention={attention}
                board={true}
                filter="anytime"
                progress={progress}
                progressByHost={progressByHost}
                hostName={hosts.length ? hostName : undefined}
                hostBadge={hosts.length ? hostBadge : undefined}
                onSelect={(id, host) => {
                  const row = relations.byKey.get(host + ':' + id)
                  if (row) openTask(row, undefined, { fromArchive: false })
                }}
              />
            ) : layout === 'archive' ? (
              <TaskArchiveView
                allRows={allRows}
                state={archiveViewState}
                onStateChange={(patch) => setArchiveViewState((prev) => ({ ...prev, ...patch }))}
                progress={progress}
                progressByHost={progressByHost}
                botName={botName}
                hostBadge={hosts.length ? hostBadge : undefined}
                readOnly={(host) => stale(host)}
                busy={pendingKeys.size > 0}
                onOpenTask={(row) => openTask(row, undefined, { fromArchive: true })}
                onReopen={(row) =>
                  void mutateTask(
                    row.host ?? '',
                    { action: 'reopen', id: row.id, version: row.version },
                    { skipAdvance: true }
                  )
                }
                onArchive={(row) =>
                  void mutateTask(
                    row.host ?? '',
                    { action: 'archive', id: row.id, version: row.version },
                    { skipAdvance: true }
                  )
                }
                onRestore={(row) =>
                  void mutateTask(
                    row.host ?? '',
                    { action: 'restore', id: row.id, version: row.version },
                    { skipAdvance: true }
                  )
                }
                onDelete={(row) =>
                  void mutateTask(
                    row.host ?? '',
                    { action: 'delete', id: row.id, version: row.version },
                    { target: row, skipAdvance: true }
                  )
                }
                onArchiveAllUnarchived={() => void runBatchCommands(allClosedRoots.filter(row => !stale(row.host ?? '')), 'archive')}
                onBatchArchive={(roots) => void runBatchCommands(roots, 'archive')}
                onBatchRestore={(roots) => void runBatchCommands(roots, 'restore')}
                onBatchDelete={(orderedRoots) => void runBatchCommands(orderedRoots, 'delete')}
              />
            ) : selected ? (
              renderTaskDetailCanvas(selected)
            ) : (
              <EmptyState
                icon={<LayersIcon size={28} />}
                title={emptyTitle}
                description={
                  !hasCriteria
                    ? l(
                        '按 N 或点击左栏右上角「＋」新建任务，回车 1 秒创建。',
                        'Press N or click "+" in the sidebar to capture a task in 1 second.'
                      )
                    : undefined
                }
                actions={
                  hasCriteria ? (
                    <v-button className="hb-btn hb-btn--secondary hb-btn--md"
                      onClick={() => {
                        search('')
                        setSearchOpen(false)
                      }}
                    >
                      {l('清除搜索', 'Clear search')}
                    </v-button>
                  ) : (
                    <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => openCreateCard()}>
                      <PlusIcon size={14} />
                      {l('新建任务', 'New task')}
                    </v-button>
                  )
                }
              />
            )}
          </div>

          {undoToast && (
            <div className="task-undo-toast" role="status" aria-live="polite">
              <span>
                {undoToast.recurringCycle
                  ? l('已完成本期', 'Completed this cycle')
                  : l('已完成', 'Completed')}{' '}
                · <strong>{undoToast.title}</strong>
              </span>
              <v-button type="button" onClick={() => void handleUndoComplete()}>
                {l('撤销', 'Undo')}
              </v-button>
            </div>
          )}
          {!undoToast && sendToast && (
            <div className="task-undo-toast" role="status" aria-live="polite">
              <span>{sendToast}</span>
            </div>
          )}

          {!isCreateCanvas && !selection?.sessionId && (
            <Tooltip content={l('新建任务', 'New task')} side="left">
              <v-button
                type="button"
                className="task-fab"
                disabled={!!creationHint}
                aria-label={l('新建任务', 'New task')}
                onClick={() => openCreateCard()}
              >
                <PlusIcon size={22} strokeWidth={2.4} aria-hidden />
              </v-button>
            </Tooltip>
          )}
        </div>

        {active && confirmation && (
          <ConfirmDialog
            title={
              confirmation.action === 'delete'
                ? l('永久删除任务', 'Delete task permanently')
                : l('取消任务', 'Cancel task')
            }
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
                {
                  confirmed: true,
                  target: pending.task,
                  skipAdvance: layoutRef.current === 'archive'
                }
              )
            }}
          >
            {confirmation.message}
          </ConfirmDialog>
        )}
        <TaskSyncLogDrawer open={syncLogOpen} onClose={() => setSyncLogOpen(false)} onRolledBack={() => void refresh('')} />
      </section>
    </>
  )
}
