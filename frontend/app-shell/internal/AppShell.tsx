import { lastProjectLaunch, rememberProjectLaunch } from './project-launch.js'
import { usePageHistory } from './page-history.js'
import { useSessionNavigation } from './session-navigation.js'
import { WorkspaceSearch } from './WorkspaceSearch.js'
import { readNavigation, saveNavigation } from './navigation.js'
import { buildDocumentTitle, formatRouteHash, parseRouteHash, type WorkbenchRoute } from './hash-route.js'
import {
  createHarborError,
  err,
  hostKey,
  MAX_SESSION_TITLE_LENGTH,
  ok,
  resourceHost,
  resolveDefaults,
  truncateUtf16Safe
} from '@harbor/contracts'
import type { AgentCatalogEntry, BotRecord, Result, SessionRecord, TaskSessionMirror, WorkspaceInfo } from '@harbor/contracts'
import { useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState, useTransition } from 'react'
import {
  PageShellSlotsContext,
  SessionHostStatusContext,
  SessionPresentation,
  WorkbenchPluginActionsContext,
  type ChatSessionPresentation,
  type OpenSessionOutcome,
  type OpenSessionUnavailableReason,
  type PageSelection,
  type PageShellSlots,
  type ShellComposerPerchItem,
  type ShellHostOption
} from '../../plugin-api/index.js'
import {
  Button, Field, Select, SearchIcon, SidebarIcon, ColumnResize, DropdownMenu, MenuIcon,
  PlusIcon, SettingsIcon, PluginBoundary,
  TooltipProvider,
  allocateHostTones,
  claimOverlayFrameForNavigation,
  consumeOverlayPopstate,
  hasActiveOverlays,
  resolveHostTone,
  useI18n,
  useOverlayHistory,
  type HostBadgeMeta,
  type I18nKey
} from '../../design-system/index.js'
import {
  buildLocalImagePreviewUrl,
  clientDiagnostics,
  fetchLocalImageBlobUrl,
  isHubClient,
  isLanClient,
  listStoredHubTargets,
  resolveHubEndpointConfig,
  saveStoredHubTarget,
  workbenchGrantKey,
  sharedProtocolClient,
  type ConnectionSnapshot
} from '../../protocol-client/index.js'
import {
  NodesContext,
  publishConnectionRuntime,
  resetConnectionRuntime,
  useNodeCatalog,
  useNodes,
  type NodeCatalogBridge
} from '../../state-connection/index.js'
import {
  consumeSessionTaskPrefill,
  removeTextDraft,
  setSessionTaskPrefill,
  useAgentsStore
} from '../../state-agents/index.js'
import { subscribeRemoteBotUpdated, useBotsStore } from '../../state-bots/index.js'
import { dispatchPtyData, subscribeRemoteSessionEvent, useTerminalsStore } from '../../state-terminals/index.js'
import { subscribeRemoteWorkspaceUpdated, useWorkspacesStore } from '../../state-workspaces/index.js'
import {
  layoutStorageKey, loadLayout,
  useWorkbench,
  type Resource
} from '../../workbench/index.js'
import { PluginPage, type ShellPlugin, type PagePlugin } from './PluginPage.js'
import { availableSettings, settingsPlugin, type SettingsLocation } from '../../feature-settings/index.js'
import { SettingsResources, DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { AddProjectModal, RemoveProjectModal } from './ProjectModals.js'
import { useSidebarOrder } from './sidebar-order.js'
import {
  RECONNECT_NOTICE_DELAY_MS,
  RECONNECT_STABLE_RESET_MS,
  RECONNECT_TRIGGER_COOLDOWN_MS,
  computeReconnectBackoffMs,
  computeTotalAttentionCount,
  delegationOrigin,
  deriveBotRailStatus,
  formatRelativeTime,
  isBotOutboundOrChildWorker,
  isUnrecoverableConnectionError,
  resolveParentSessionId
} from './app-shell-helpers.js'
import { WorkspaceSidebar } from './WorkspaceSidebar.js'
import { SessionGroupAction } from './SessionGroupAction.js'
import { SessionPicker, sessionsForPicker, type PickerState } from './SessionPicker.js'
import { ProjectSessionRow } from './ProjectSessionRow.js'
import { ProjectTree, projectMenu, projectSessionsByWorkspace } from './ProjectTree.js'
import { ScopeRail } from './ScopeRail.js'
import { SessionDetails } from './SessionDetails.js'
import { applySessionFact, reconcileAgentSessions } from './session-sync.js'
import {
  LeftSidebarToggle,
  ShellBanners,
  SidebarBrand,
  WorkspaceEmptyState
} from './ShellChrome.js'
import {
  agentStatusIndicator,
  agentStatusLabel,
  resolveInstantProjectLaunch,
  sessionAttentionCount,
  sessionPurpose
} from '../../agent-ui/index.js'
import './app-shell.css'

const BOT_INTERNAL_WORKSPACE_ID = '__harbor_bots__'
const BOT_STARTER_KEYS: readonly I18nKey[] = ['bot.starter1', 'bot.starter2', 'bot.starter3']
const NO_PLUGINS: readonly ShellPlugin[] = []

const botScope = (id: string) => 'bot:' + id
const projectScope = (id: string) => 'project:' + id

export function AppShell({ plugins = NO_PLUGINS }: { plugins?: readonly ShellPlugin[] }) {
  const { t, locale } = useI18n()
  const remote = isLanClient()
  const [conn, setConn] = useState<ConnectionSnapshot>(() =>
    sharedProtocolClient.getConnectionSnapshot()
  )
  // daemonIdentity tracks the authenticated daemon bootId (layoutStorageKey).
  // It stays stable across transient same-daemon disconnects and only changes
  // on initial sign-in, daemon switch (new bootId), or auth revocation.
  const [daemonIdentity, setDaemonIdentity] = useState('')
  const [reconnectEpoch, setReconnectEpoch] = useState(0)
  const [sessionServerInfo, setSessionServerInfo] = useState<Readonly<Record<string, unknown>> | null>(
    () => sharedProtocolClient.getConnectionSnapshot().serverInfo
  )
  const [showReconnectNotice, setShowReconnectNotice] = useState(false)
  const hasDaemonSession = Boolean(daemonIdentity)
  const isConnConnected = conn.state === 'connected'
  useEffect(() => {
    if (!hasDaemonSession || isConnConnected) {
      setShowReconnectNotice(false)
      return
    }
    const timer = window.setTimeout(() => setShowReconnectNotice(true), RECONNECT_NOTICE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [hasDaemonSession, isConnConnected])
  const connectionKey = daemonIdentity
  const activeServerInfo = conn.serverInfo ?? (daemonIdentity ? sessionServerInfo : null)
  const multiHost = remote && activeServerInfo?.multiHost === true
  const canManageLan = activeServerInfo?.canManageLan === true
  const nodes = useNodes(multiHost || (!remote && canManageLan) ? daemonIdentity : '', reconnectEpoch)
  const hubRemote = isHubClient()
  const currentHubNodeId = hubRemote ? resolveHubEndpointConfig().targetNodeId : null
  useEffect(() => {
    if (!hubRemote || !currentHubNodeId || !nodes.status?.name) return
    const existing = listStoredHubTargets().find((item) => item.nodeId === currentHubNodeId)
    if (existing && existing.name !== nodes.status.name) {
      saveStoredHubTarget({ ...existing, name: nodes.status.name })
    }
  }, [hubRemote, currentHubNodeId, nodes.status?.name])
  const catalogBridge = useMemo<NodeCatalogBridge>(() => ({
    subscribeBotUpdated: subscribeRemoteBotUpdated,
    subscribeWorkspaceUpdated: subscribeRemoteWorkspaceUpdated,
    subscribeSessionEvent: subscribeRemoteSessionEvent,
    onSessionsChanged: (incoming, { status, connection, items }) => {
      const store = useTerminalsStore.getState()
      const previous = store.sessions.filter((s) => resourceHost(s.sessionId))
      if (!incoming.length && !previous.length && !status) return
      const ids = new Set(incoming.map((s) => s.sessionId))
      const agents = useAgentsStore.getState()
      if (status && connection) {
        for (const id of Object.keys(agents.bySession)) {
          const host = resourceHost(id)
          if (!host || ids.has(id)) continue
          const peer = status.peers.find((p) => p.nodeId === host)
          if (
            !status.enabled ||
            !peer ||
            peer.paused ||
            (peer.online && (!peer.workbench || items[host]?.catalog))
          ) {
            agents.removeAgentSession(id)
          }
        }
      }
      useTerminalsStore.setState({
        sessions: [...store.sessions.filter((s) => !resourceHost(s.sessionId)), ...incoming]
      })
      agents.seedFromSessions(incoming)
    }
  }), [])
  const network = useNodeCatalog(nodes.status, daemonIdentity, reconnectEpoch, catalogBridge)
  const [creationHost,setCreationHost] = useState('')
  const localName = nodes.status?.name || t('sidebar.localHost')
  const localHostId = nodes.status?.nodeId || currentHubNodeId || 'local'
  const hostToneMap = useMemo(
    () =>
      allocateHostTones([
        localHostId,
        ...(nodes.status?.peers.map((p) => p.nodeId) ?? []),
        ...network.peerHosts.map((h) => h.id)
      ]),
    [localHostId, nodes.status?.peers, network.peerHosts]
  )
  const hostLabel = (id:string) => resourceHost(id)
    ? network.peerHosts.find(h=>h.id===resourceHost(id))?.name ?? t('sidebar.remoteOffline') : localName
  const hostBadge = useCallback(
    (id?: string | null): HostBadgeMeta => {
      const remoteId =
        resourceHost(id) ||
        (id && /^[a-f0-9]{64}$/i.test(id) && id !== localHostId ? id : '')
      if (!remoteId) {
        return {
          hostId: localHostId,
          name: localName,
          tone: resolveHostTone(localHostId, hostToneMap),
          offline: conn.state !== 'connected'
        }
      }
      const peer = network.peerHosts.find((h) => h.id === remoteId)
      const offline = Boolean(peer?.offline || !network.hosts.some((h) => h.id === remoteId))
      return {
        hostId: remoteId,
        name: peer?.name ?? t('sidebar.remoteOffline'),
        tone: resolveHostTone(remoteId, hostToneMap),
        offline
      }
    },
    [localHostId, localName, hostToneMap, conn.state, network.peerHosts, network.hosts, t]
  )
  const isHostOffline = useCallback((id?: string | null) => {
    const h = resourceHost(id)
    return Boolean(h && !network.hosts.some(peer => peer.id === h))
  }, [network.hosts])
  // Unified fail-closed mutation gate (M3):
  // canMutateHost = conn.state === 'connected' && (!isRemote || peer.linkState === 'connected')
  const canMutateHost = useCallback((id?: string | null) => {
    if (conn.state !== 'connected') return false
    const h = resourceHost(id)
    if (!h) return true
    const peer = nodes.status?.peers.find((p) => p.nodeId === h)
    if (!peer) return false
    return peer.linkState ? peer.linkState === 'connected' && !peer.paused : network.hosts.some((x) => x.id === h)
  }, [conn.state, nodes.status, network.hosts])
  const hasConfiguredPeers = network.peerHosts.length > 0
  const resourceLabel = hasConfiguredPeers ? hostLabel : undefined
  const resourceHostBadge = hasConfiguredPeers ? hostBadge : undefined
  const [syncFailed, setSyncFailed] = useState(false)
  const cancelPendingSessionRef = useRef<
    (matchSessionId?: string, notifyReason?: OpenSessionUnavailableReason) => void
  >(() => {})
  const [desktop, setDesktop] = useState(() => window.innerWidth > 760)
  const [collapsed, setCollapsed] = useState(
    () => window.innerWidth <= 760 || localStorage.getItem('harbor.sidebar.left') !== 'open'
  )
  const [narrowFullSidebar, setNarrowFullSidebar] = useState(false)
  const [searching, setSearching] = useState(false)
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (!connectionKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k' ||
        document.querySelector('[role="dialog"]') || e.defaultPrevented ||
        (e.target instanceof Element && e.target.closest('.xterm'))) return
      e.preventDefault()
      setSearching(true)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [connectionKey])
  const [focusMode, setFocusMode] = useState(false)
  const [overlaySessions, setOverlaySessions] = useState(() => window.innerWidth <= 960)
  const [sessionsOpen, setSessionsOpen] = useState(() =>
    window.innerWidth > 960 && localStorage.getItem('harbor.sidebar.sessions') !== 'closed')
  const [pageSidebarHeader, setPageSidebarHeader] = useState<HTMLDivElement | null>(null)
  const [pageSidebarBody, setPageSidebarBody] = useState<HTMLDivElement | null>(null)
  const [pageTopbarTitle, setPageTopbarTitle] = useState<HTMLDivElement | null>(null)
  const [pageTopbarActions, setPageTopbarActions] = useState<HTMLDivElement | null>(null)
  const pickerMemory = useMemo(() => new Map<string, PickerState>(), [connectionKey])
  const compact = desktop && collapsed && !overlaySessions && Boolean(connectionKey)
  useEffect(() => {
    const phone = window.matchMedia('(max-width: 760px)')
    const overlay = window.matchMedia('(max-width: 960px)')
    const updateLeft = () => {
      setDesktop(!phone.matches)
      setCollapsed(phone.matches || localStorage.getItem('harbor.sidebar.left') !== 'open')
    }
    const updateSessions = () => {
      setOverlaySessions(overlay.matches)
      if (!overlay.matches) setNarrowFullSidebar(false)
      setSessionsOpen(!overlay.matches && localStorage.getItem('harbor.sidebar.sessions') !== 'closed')
      setFocusMode(false)
    }
    phone.addEventListener('change', updateLeft)
    overlay.addEventListener('change', updateSessions)
    return () => {
      phone.removeEventListener('change', updateLeft)
      overlay.removeEventListener('change', updateSessions)
    }
  }, [])
  function toggleSessions() {
    if (window.innerWidth > 960) localStorage.setItem('harbor.sidebar.sessions', sessionsOpen ? 'closed' : 'open')
    setSessionsOpen(!sessionsOpen)
  }
  function toggleDesktopNav() {
    if (focusMode) {
      setFocusMode(false)
      if (!sessionsOpen) {
        if (window.innerWidth > 960) localStorage.setItem('harbor.sidebar.sessions', 'open')
        setSessionsOpen(true)
      }
      return
    }
    toggleSessions()
  }
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Modal & Popover UI state
  const [settings, openSettings] = useState<SettingsLocation | null>(null)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const navModeRef = useRef<'replace' | 'push' | 'pop'>('replace')
  const lastSyncedHashRef = useRef<string>('')
  const markPushNavigation = useCallback(() => {
    navModeRef.current = 'push'
  }, [])
  useOverlayHistory(!desktop && !collapsed, () => {
    setCollapsed(true)
    return true
  })
  useOverlayHistory(overlaySessions && narrowFullSidebar, () => {
    setNarrowFullSidebar(false)
    return true
  })
  useOverlayHistory(searching, () => {
    setSearching(false)
    return true
  })
  const defaults = useDefaults(daemonIdentity, '', reconnectEpoch)
  const rows = defaults.data?.rows ?? []
  const [showWsModal, setShowWsModal] = useState(false)
  const [workspaceToRemove, setWorkspaceToRemove] = useState<WorkspaceInfo | null>(null)
  const [pagePending, switchPage] = useTransition()
  const [pageAttention, setPageAttention] = useState<number>()
  const [activePage, setActivePage] = useState<PagePlugin | null>(null)
  useOverlayHistory(overlaySessions && sessionsOpen, () => {
    setSessionsOpen(false)
    return true
  })
  useLayoutEffect(() => setPageAttention(undefined), [activePage, connectionKey])
  const pageHistory = usePageHistory(connectionKey, activePage)
  const pageSession = pageHistory.frame?.selection.sessionId
  const [sessionLeading, setSessionLeading] = useState<HTMLDivElement | null>(null)
  const [pageRequest, requestPage] = useState<{ id: string; host?: string }>()
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const [bulkFailure, setBulkFailure] = useState(0)
  const [batchBusy, setBatchBusy] = useState(false)

  // Store selectors
  const localWorkspaces = useWorkspacesStore((s) => s.workspaces)
  const workspaces = useMemo(()=>[...localWorkspaces,...network.workspaces],[localWorkspaces,network.workspaces])
  const activeWorkspaceId = useWorkspacesStore((s) => s.activeWorkspaceId)
  const workspaceError = useWorkspacesStore((s) => s.error)
  const clearWorkspaceError = useWorkspacesStore((s) => s.clearError)
  const setActiveWorkspace = useWorkspacesStore((s) => s.setActiveWorkspace)
  const removeWorkspace = useWorkspacesStore((s) => s.removeWorkspace)

  const sessions = useTerminalsStore((s) => s.sessions)
  const terminalError = useTerminalsStore((s) => s.error)
  const clearTerminalError = useTerminalsStore((s) => s.clearError)
  const createTerminal = useTerminalsStore((s) => s.createTerminal)
  const manageSession = useTerminalsStore((s) => s.manageSession)

  const catalog = useAgentsStore((s) => s.catalog)
  const pluginsByHost = useAgentsStore((s) => s.pluginsByHost)

  const localBots = useBotsStore((s) => s.bots)
  const bots = useMemo(()=>[...localBots,...network.bots],[localBots,network.bots])
  const activeBotId = useBotsStore((s) => s.activeBotId)
  const setActiveBot = useBotsStore((s) => s.setActiveBot)
  const clearBotError = useBotsStore((s) => s.clearError)

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.sessionId, s])), [sessions])
  const inspected = detailsId ? sessionsById.get(detailsId) : undefined

  // Keep relative timestamps fresh
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, 30_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [])

  // Wire protocol client events and auto-connect on mount
  useEffect(() => {
    let currentIdentity: string | null = null
    let disposed = false
    const clearTransientShellUi = () => {
      setSyncFailed(false)
      cancelPendingSessionRef.current(undefined, 'host_not_ready')
      setSearching(false)
      setFocusMode(false)
      requestPage(undefined)
      setActivePage(null)
      setDetailsId(null)
      setBulkFailure(0)
    }
    const unsubConn = sharedProtocolClient.onConnectionState((snapshot) => {
      useAgentsStore.getState().setHistoryConnected(false)
      setConn(snapshot)
      if (snapshot.state !== 'connected') {
        // Fail-closed immediately: revoke terminal writable flags on disconnect
        // while preserving sessions, drafts, selection, and scrollback (M3).
        useTerminalsStore.getState().clearAllWritable()
        if (snapshot.revoked || snapshot.lanStopped || snapshot.needsLaunch) {
          currentIdentity = null
          setDaemonIdentity('')
          setSessionServerInfo(null)
          clearTransientShellUi()
        }
        return
      }
      setSyncFailed(false)
      const identity = layoutStorageKey(snapshot)
      if (!identity) {
        setSyncFailed(true)
        return
      }
      const switchedDaemon = Boolean(currentIdentity && currentIdentity !== identity)
      if (switchedDaemon) {
        clientDiagnostics.reset()
        useAgentsStore.getState().reset()
        useTerminalsStore.getState().reset()
        useWorkspacesStore.getState().reset()
        useBotsStore.getState().reset()
        setDaemonIdentity('')
        setSessionServerInfo(null)
        clearTransientShellUi()
        openSettings(null)
        setWorkspaceToRemove(null)
      }
      currentIdentity = identity
      void Promise.all([
        useWorkspacesStore.getState().loadWorkspaces(),
        useBotsStore.getState().loadBots(),
        useTerminalsStore.getState().loadSessions()
      ]).then((results) => {
        if (disposed || snapshot !== sharedProtocolClient.getConnectionSnapshot()) return
        if (!results.every(Boolean)) {
          setSyncFailed(true)
          return
        }
        reconcileAgentSessions()
        useAgentsStore.getState().setHistoryConnected(true)
        setSessionServerInfo(snapshot.serverInfo)
        setDaemonIdentity(identity)
        setReconnectEpoch((n) => n + 1)
      })
      void useAgentsStore.getState().loadCatalog()
      void useAgentsStore.getState().loadPlugins()
    })

    const unsubEvents = sharedProtocolClient.onServerEvent((event) => {
      if (event.kind === 'workspace') {
        useWorkspacesStore.getState().applyWorkspaceEvent(event.payload)
      } else if (event.kind === 'bot') {
        useBotsStore.getState().applyBotEvent(event.payload)
      } else if (event.kind === 'terminal') {
        useTerminalsStore.getState().applyTerminalControl(event.payload)
      } else if (event.kind === 'session') {
        const session = applySessionFact(event.payload)
        if (session) {
          if (
            event.payload.type === 'session.archived' ||
            event.payload.type === 'session.restored'
          ) {
            setDetailsId((previous) => (previous === session.sessionId ? null : previous))
          }
          if (session.management === 'archived') {
            cancelPendingSessionRef.current(session.sessionId)
          }
        } else if (event.payload.type === 'session.removed') {
          const { sessionId } = event.payload
          cancelPendingSessionRef.current(sessionId, 'not_found')
          setDetailsId((previous) => (previous === sessionId ? null : previous))
        }
      } else if (event.kind === 'agent.historyGap') {
        useAgentsStore.getState().notifyHistoryGap(event.payload.sessionId, event.payload.seq)
      } else if (event.kind === 'queue') {
        useAgentsStore.getState().applyQueueSnapshot(event.payload.sessionId, event.payload.queue)
      } else if (event.kind === 'quota') {
        useAgentsStore.getState().applyQuotaEvent(event.payload)
      } else if (event.kind === 'agent') {
        useAgentsStore.getState().applyAgentEvent(event.payload, event.trace)
        useTerminalsStore.getState().applyAgentSessionHint(event.payload)
      }
    })

    const unsubPty = sharedProtocolClient.onPtyData((msg) => {
      dispatchPtyData(msg)
    })

    // The LAN gate owns connection attempts and checks the device grant before each one.
    const grantKey = remote ? undefined : workbenchGrantKey()
    const renew = (event: StorageEvent) => {
      if (event.key === grantKey && event.newValue) void sharedProtocolClient.connect()
    }
    if (grantKey) window.addEventListener('storage', renew)
    if (!remote) void sharedProtocolClient.connect()

    return () => {
      if (grantKey) window.removeEventListener('storage', renew)
      disposed = true
      useAgentsStore.getState().setHistoryConnected(false)
      unsubConn()
      unsubEvents()
      unsubPty()
    }
  }, [remote])

  const settingsHost = resourceHost(activeBotId || activeWorkspaceId)
  const remoteDefaults = useDefaults(settingsHost && daemonIdentity, settingsHost, reconnectEpoch)
  const ptyOnlyAgents = useMemo(
    () => catalog.filter((entry) => !entry.supportsStructured && entry.supportsPty && entry.installed),
    [catalog]
  )
  const writableHosts = network.hosts
  const hostField = (
    <Field label={t('botModal.hostLabel')}>
      <Select
        ariaLabel={t('botModal.hostLabel')}
        value={creationHost || 'local'}
        onValueChange={v => setCreationHost(v === 'local' ? '' : v)}
        options={[
          { value: 'local', label: localName },
          ...writableHosts.map(h => ({ value: h.id, label: h.name })),
          ...(creationHost && !writableHosts.some(h => h.id === creationHost)
            ? [{ value: creationHost, label: t('botModal.hostUnavailable'), disabled: true }]
            : [])
        ]}
      />
    </Field>
  )
  const defaultCreation = nodes.preferred
  const projectSessions = useMemo(
    () =>
      sessions.filter(
        (s) => s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !s.botId && !s.sideOfSessionId
      ),
    [sessions]
  )

  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.botId, bot])), [bots])
  const botsBySession = useMemo(() => {
    const map = new Map<string, BotRecord>()
    for (const session of sessions) {
      const bot = session.botId && botsById.get(session.botId)
      if (bot) map.set(session.sessionId, bot)
    }
    return map
  }, [bots, botsById, sessions])

  const localNodeId = nodes.status?.nodeId
  const chatsByBot = useMemo(() => {
    const map = new Map<string, SessionRecord[]>()
    for (const s of sessions) {
      const owner = botsBySession.get(s.sessionId)
      if (
        !owner ||
        s.management === 'archived' ||
        s.sideOfSessionId ||
        isBotOutboundOrChildWorker(s, owner.botId, localNodeId)
      ) {
        continue
      }
      const list = map.get(owner.botId) ?? []
      list.push(s)
      map.set(owner.botId, list)
    }
    return map
  }, [sessions, botsBySession, localNodeId])

  const conversations = (id: string) => chatsByBot.get(id) ?? []
  const workspacesById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.workspaceId, ws])),
    [workspaces]
  )
  const activeWorkspace = activeWorkspaceId ? workspacesById.get(activeWorkspaceId) : undefined

  const { workersByParentSessionId, outboundWorkersByBot, orphanParentByWorkerId } = useMemo(() => {
    const byParent = new Map<string, SessionRecord[]>()
    const outboundByBot = new Map<string, SessionRecord[]>()
    const orphanParent = new Map<string, string>()

    for (const s of sessions) {
      if (s.management === 'archived' || s.sideOfSessionId) continue
      const orig = delegationOrigin(s, localNodeId)
      if (orig && isBotOutboundOrChildWorker(s, orig.parentBotId, localNodeId)) {
        const botList = outboundByBot.get(orig.parentBotId) ?? []
        botList.push(s)
        outboundByBot.set(orig.parentBotId, botList)
      }
      const parentId = resolveParentSessionId(s, localNodeId)
      if (parentId && parentId !== s.sessionId) {
        const list = byParent.get(parentId) ?? []
        list.push(s)
        byParent.set(parentId, list)
      } else if (orig && isBotOutboundOrChildWorker(s, orig.parentBotId, localNodeId)) {
        const botChats = chatsByBot.get(orig.parentBotId)
        if (botChats && botChats.length > 0) {
          const fallbackParent = [...botChats].sort(
            (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)
          )[0]!
          orphanParent.set(s.sessionId, fallbackParent.sessionId)
          const list = byParent.get(fallbackParent.sessionId) ?? []
          list.push(s)
          byParent.set(fallbackParent.sessionId, list)
        }
      }
    }
    return {
      workersByParentSessionId: byParent,
      outboundWorkersByBot: outboundByBot,
      orphanParentByWorkerId: orphanParent
    }
  }, [sessions, localNodeId, chatsByBot])

  const resources = useMemo<readonly Resource[]>(() => {
    const list: Resource[] = workspaces.map((ws) => ({
      kind: 'workspace',
      tabScope: projectScope(ws.workspaceId),
      workspaceId: ws.workspaceId,
      title: ws.name
    }))
    for (const session of sessions) {
      if (session.management === 'archived') continue
      const { workspaceId, sessionId } = session
      const bot = botsBySession.get(sessionId)
      const orig = delegationOrigin(session, localNodeId)
      const inBot = activeBotId && orig?.parentBotId === activeBotId ? botsById.get(activeBotId) : bot
      const workspace = workspacesById.get(workspaceId)
      if (!workspace && !bot) continue
      const dot = agentStatusIndicator(session.execution?.status ?? session.status)
      list.push({
        kind: session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty'),
        workspaceId,
        sessionId,
        tabScope: inBot ? botScope(inBot.botId) : projectScope(workspaceId),
        scopeLabel: (bot ? bot.name : workspace!.name)+(hasConfiguredPeers && resourceHost(sessionId)?' · '+hostLabel(sessionId):''),
        title: session.title || session.agentKind || sessionId,
        statusDot: {
          ...dot,
          label: agentStatusLabel(session.execution?.status ?? session.status, t)
        },
        closable: true
      })
    }
    // Several PTYs can have the default title "Terminal". Disambiguate only collisions.
    const counts = new Map<string, number>()
    const key = (r: Resource) => JSON.stringify([r.tabScope, r.title])
    for (const r of list) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1)
    return list.map((r) =>
      counts.get(key(r))! > 1
        ? { ...r, title: r.title + ' · ' + (r.sessionId ?? r.workspaceId).slice(-6) }
        : r
    )
  }, [sessions, workspaces, workspacesById, botsBySession, botsById, activeBotId, localNodeId, t])

  const configuredPlugins = useMemo(() => plugins.map<ShellPlugin>(plugin =>
    plugin.id === settingsPlugin.id ? {
      ...plugin,
      allowedCallers: { 'settings.open': plugins.filter(p => p.settings?.length).map(p => p.id) },
      handlers: { 'settings.open': input => {
        openSettings(input)
        return { instanceId: settingsPlugin.id }
      } }
    } : plugin), [plugins])
  const pendingTotal = useMemo(
    () => computeTotalAttentionCount(sessions, localNodeId),
    [sessions, localNodeId]
  )
  const leftToggle = (
    <LeftSidebarToggle collapsed={overlaySessions ? !narrowFullSidebar : collapsed} pendingTotal={pendingTotal}
      onToggleSidebar={() => {
        if (overlaySessions) {
          setNarrowFullSidebar(prev => !prev)
          return
        }
        if (desktop) localStorage.setItem('harbor.sidebar.left', collapsed ? 'open' : 'closed')
        setCollapsed(!collapsed)
      }} />
  )
  const layoutKey = daemonIdentity || null
  const [restored, setRestored] = useState('')
  const saved = useMemo(() => {
    if (!layoutKey) return
    const navigation = readNavigation(layoutKey)
    const layout = loadLayout(layoutKey, () => true, () => false)
    const hosts = new Set(layout?.instances.map(ref => resourceHost(ref.sessionId || ref.workspaceId)))
    hosts.add(resourceHost(navigation.scope?.replace(/^(bot|project):/, '')))
    hosts.add(resourceHost(navigation.settings?.target))
    hosts.delete('')
    return { navigation, hosts }
  }, [layoutKey, connectionKey])
  // Layout restoration prunes unknown resources. Wait for the saved peers' first catalog,
  // including publication of their sessions into the combined session store.
  const waiting = restored !== connectionKey && (multiHost || canManageLan) &&
    !nodes.error && saved && [...saved.hosts].some(host => !nodes.status ||
      (network.hosts.some(h => h.id === host) && (!network.items[host] ||
        network.items[host]?.catalog?.sessions.some(s => !sessionsById.has(s.sessionId)))))
  const activeScopeLabel = activePage
    ? t(activePage.label)
    : activeBotId
      ? botsById.get(activeBotId)?.name
      : activeWorkspace?.name
  const mobileNavTrigger = (
    <Button
      size="sm"
      variant="ghost"
      className="hb-mobile-nav-trigger"
      aria-expanded={sessionsOpen}
      aria-controls="hb-workspace-sidebar"
      aria-label={activeScopeLabel ? `${t('tools.name')} · ${activeScopeLabel}` : t('tools.name')}
      title={activeScopeLabel ?? t('tools.name')}
      onClick={() => setSessionsOpen(!sessionsOpen)}
    >
      <MenuIcon size={16} aria-hidden />
      <span>{activeScopeLabel ?? t('nav.allScopes')}</span>
    </Button>
  )
  const desktopNavLabel = t(focusMode || !sessionsOpen ? 'tools.expand' : 'tools.collapse')
  const desktopNavTrigger = (
    <Button
      size="sm"
      variant="ghost"
      aria-expanded={!focusMode && sessionsOpen}
      aria-label={desktopNavLabel}
      title={desktopNavLabel}
      onClick={toggleDesktopNav}
    >
      <SidebarIcon size={16} aria-hidden />
    </Button>
  )
  const pageTarget = pageSession ? sessionsById.get(pageSession) : undefined
  const presenting = !!pageTarget && pageTarget.management !== 'archived' &&
    pageTarget.dispatchStatus !== 'uncertain' && resources.some(r => r.sessionId === pageSession)
  const tools = useWorkbench(configuredPlugins, {
    hidden: !!activePage && !presenting,
    onOpenView: () => setActivePage(null),
    trustedLocal: !remote && canManageLan,
    diagnostics: clientDiagnostics,
    resources,
    tabScope: activeBotId ? botScope(activeBotId) : activeWorkspace ? projectScope(activeWorkspace.workspaceId) : undefined,
    tabLeading: presenting ? <>
      {overlaySessions ? mobileNavTrigger : desktopNavTrigger}
      <div ref={setSessionLeading} />
    </> : overlaySessions
      ? (connectionKey && (activeBotId || activeWorkspace) ? mobileNavTrigger : null)
      : (connectionKey ? desktopNavTrigger : null),
    tabHeaderLeading: (resource) => {
      if (!resource.sessionId) return null
      const worker = sessionsById.get(resource.sessionId)
      if (!worker) return null
      const parentId =
        resolveParentSessionId(worker, localNodeId) ?? orphanParentByWorkerId.get(worker.sessionId)
      const parent = parentId ? sessionsById.get(parentId) : undefined
      if (!parent) return null
      const parentTitle =
        parent.title?.trim() || botsBySession.get(parent.sessionId)?.name || parent.sessionId
      const pillTitle = t('worker.backToMainPillTitle', { title: parentTitle })
      return (
        <button
          type="button"
          className="hb-back-parent-pill"
          title={pillTitle}
          aria-label={pillTitle}
          onClick={() =>
            parent.management === 'archived'
              ? setDetailsId(parent.sessionId)
              : handleNavigateRelatedSession(parent.sessionId)
          }
        >
          {t('worker.backToMainPill')}
        </button>
      )
    },
    tabSubtitle: resource => {
      if (presenting) return resource.scopeLabel
      if (activeBotId) {
        const bot = botsById.get(activeBotId)
        if (!bot) return undefined
        return [bot.name, hasConfiguredPeers ? hostLabel(bot.botId) : undefined].filter(Boolean).join(' · ')
      }
      const ws = workspacesById.get(resource.workspaceId)
      if (!ws) return undefined
      return [ws.name, ws.branch, hasConfiguredPeers ? hostLabel(ws.workspaceId) : undefined]
        .filter(Boolean)
        .join(' · ')
    },
    tabMenuItems: (resource) => {
      if (!resource.sessionId) return []
      const worker = sessionsById.get(resource.sessionId)
      const parentId = worker
        ? resolveParentSessionId(worker, localNodeId) ?? orphanParentByWorkerId.get(worker.sessionId)
        : undefined
      const parent = parentId ? sessionsById.get(parentId) : undefined
      return [
        ...(parent
          ? [{
              id: 'parent',
              label: t('tools.parent'),
              onSelect: () => parent.management === 'archived' ? setDetailsId(parent.sessionId) : handleNavigateRelatedSession(parent.sessionId)
            }]
          : []),
        {
          id: 'details',
          label: t('session.details'),
          onSelect: () => setDetailsId(resource.sessionId!)
        },
        ...(resource.kind === 'pty' ? [{
          id: 'preferences', label: t('settings.title')+' · '+t('nav.terminal'),
          onSelect: () => { void tools.requestSettings('harbor.terminal', { section: 'terminal' }).catch(() => {}) }
        }] : [])
      ]
    },
    workspaceId: activeBotId ? BOT_INTERNAL_WORKSPACE_ID : activeWorkspace?.workspaceId ?? null,
    storageKey: waiting ? null : layoutKey,
    connectionKey,
    reconnectEpoch
  })

  const activeShellPlugins = useMemo(
    () => plugins.filter(plugin => tools.activePlugins.includes(plugin)),
    [plugins, tools.activePlugins]
  )
  const botEnabled = useMemo(
    () => activeShellPlugins.some(plugin => plugin.id === 'harbor.bot'),
    [activeShellPlugins]
  )

  const agentBySession = useAgentsStore((s) => s.bySession)
  const taskAssignees = useMemo(
    () =>
      botEnabled
        ? bots.map((b) => { const host = resourceHost(b.botId); const adapters = host ? pluginsByHost[host]?.snapshot?.catalog ?? [] : catalog; const adapter = adapters.find(a => a.kind === b.agentKind); return { id: b.botId, name: b.name, host, icon: b.icon, agentKind: b.agentKind, supportedSafetyModes: adapter?.supportedSafetyModes, nativeLaunchModes: adapter?.nativeLaunchModes } })
        : [],
    [bots, botEnabled, catalog, pluginsByHost]
  )
  const taskWorkspaces = useMemo(
    () =>
      workspaces
        .filter((w) => w.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !isHostOffline(w.workspaceId))
        .map((w) => ({
          id: w.workspaceId,
          name: w.name,
          host: resourceHost(w.workspaceId),
          icon: w.icon
        })),
    [workspaces, network.peerHosts]
  )
  const handleCreateTaskSession = useCallback(
    async (req: {
      readonly targetType: 'bot' | 'project' | 'terminal'
      readonly targetId: string
      readonly title: string
      readonly prefillPrompt?: string
    }): Promise<Result<SessionRecord>> => {
      const fail = (
        code: 'UNAVAILABLE' | 'NOT_FOUND' | 'INTERNAL',
        message: string
      ): Result<SessionRecord> => err(createHarborError(code, message))
      if (!connectionKey) {
        return fail('UNAVAILABLE', t('pageSession.notConnected'))
      }
      if (isHostOffline(req.targetId)) {
        return fail('UNAVAILABLE', t('pageSession.hostOffline'))
      }
      const cleanTitle = truncateUtf16Safe(req.title.trim(), MAX_SESSION_TITLE_LENGTH)
      if (req.targetType === 'bot') {
        if (!botsById.has(req.targetId)) {
          return fail('NOT_FOUND', t('pageSession.botUnavailable'))
        }
        if (!tools.supports('structured')) {
          return fail('UNAVAILABLE', t('pageSession.chatUnavailable'))
        }
        clearBotError()
        const created = await useBotsStore.getState().createConversation(req.targetId, cleanTitle)
        if (!created) {
          return fail(
            'INTERNAL',
            useBotsStore.getState().error || t('pageSession.createBotChatFailed')
          )
        }
        if (req.prefillPrompt) setSessionTaskPrefill(created.sessionId, req.prefillPrompt)
        useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
        return ok(created)
      }
      if (!workspacesById.has(req.targetId)) {
        return fail('NOT_FOUND', t('pageSession.projectUnavailable'))
      }
      if (req.targetType === 'terminal') {
        if (!tools.supports('pty')) {
          return fail('UNAVAILABLE', t('pageSession.terminalUnavailable'))
        }
        const created = await createTerminal({
          workspaceId: req.targetId,
          ...(cleanTitle ? { title: cleanTitle } : {})
        })
        if (!created) {
          return fail(
            'INTERNAL',
            useTerminalsStore.getState().error || t('pageSession.createTerminalFailed')
          )
        }
        return ok(created)
      }
      if (!tools.supports('structured')) {
        return fail('UNAVAILABLE', t('pageSession.chatUnavailable'))
      }
      useAgentsStore.getState().clearError()
      const targetHost = resourceHost(req.targetId)
      const hasTargetDefaults = !targetHost || targetHost === settingsHost
      const targetCatalog = targetHost && targetHost === settingsHost ? remoteDefaults.catalog : catalog
      const targetRows = targetHost ? (targetHost === settingsHost ? remoteDefaults.data?.rows ?? [] : []) : rows
      const previous = hasTargetDefaults ? lastProjectLaunch(req.targetId, targetCatalog) : undefined
      const globalPref = resolveDefaults(targetRows, { selected: previous?.agent })
      const launch = resolveInstantProjectLaunch(targetCatalog, { ...globalPref, ...previous })
      const created = await useAgentsStore.getState().createAgent({
        workspaceId: req.targetId,
        agentKind: launch?.agentKind ?? 'codex',
        ...(!hasTargetDefaults || !globalPref.agent ? { useDefaultAgent: true } : {}),
        mode: 'structured',
        ...(launch?.model ? { model: launch.model } : {}),
        ...(launch?.effort ? { effort: launch.effort } : {}),
        ...(launch?.safetyMode ? { defaultSafetyMode: launch.safetyMode } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
        lazy: true
      })
      if (!created) {
        return fail(
          'INTERNAL',
          useAgentsStore.getState().error || t('pageSession.createProjectChatFailed')
        )
      }
      if (req.prefillPrompt) setSessionTaskPrefill(created.sessionId, req.prefillPrompt)
      useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
      return ok(created)
    },
    [
      connectionKey,
      t,
      isHostOffline,
      botsById,
      workspacesById,
      tools,
      clearBotError,
      createTerminal,
      settingsHost,
      remoteDefaults,
      catalog,
      rows
    ]
  )
  const handleSessionTaskPrefill = useCallback(
    (sessionId: string, prompt: string | null, options?: { readonly consume?: boolean }) => {
      if (options?.consume) {
        consumeSessionTaskPrefill(sessionId, prompt ?? undefined)
      } else {
        setSessionTaskPrefill(sessionId, prompt)
      }
    },
    []
  )
  const resolveTaskSessionMirror = useCallback(
    (sessionId: string): TaskSessionMirror | undefined => {
      const session = sessionsById.get(sessionId)
      const live = agentBySession[sessionId]
      if (!session && !live) return undefined
      const pendingApprovals =
        session?.execution?.pendingApprovalCount ??
        session?.pendingApprovalCount ??
        live?.approvals.filter((a) => a.status === 'pending').length ??
        0
      const rawStatus = session?.execution?.status ?? session?.status ?? live?.status ?? 'idle'
      const state: TaskSessionMirror['state'] =
        pendingApprovals > 0 || rawStatus === 'waiting_approval'
          ? 'waiting_approval'
          : rawStatus === 'waiting_input'
            ? 'waiting_input'
            : rawStatus === 'running'
              ? 'running'
              : rawStatus === 'error'
                ? 'error'
                : rawStatus === 'exited' || session?.management === 'archived'
                  ? 'exited'
                  : 'idle'
      let preview: string | undefined
      if (live?.turns.length) {
        for (let i = live.turns.length - 1; i >= 0; i--) {
          const turn = live.turns[i]!
          const assistantText = turn.messages
            .filter((m) => m.role === 'assistant')
            .map((m) => m.text)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
          if (assistantText) {
            preview = assistantText.length > 140 ? assistantText.slice(0, 139) + '…' : assistantText
            break
          }
        }
      }
      return preview ? { state, preview } : { state }
    },
    [sessionsById, agentBySession]
  )

  const taskSessions = useMemo(() => {
    return sessions
      .filter((s) => s.management !== 'archived' && !s.sideOfSessionId)
      .flatMap((s) => {
        const kind: 'project' | 'bot' | 'worker' | 'terminal' =
          s.sessionKind === 'terminal'
            ? 'terminal'
            : s.createdByBotId || s.createdBySessionId || s.delegatedFrom
              ? 'worker'
              : s.botId
                ? 'bot'
                : 'project'
        if (!botEnabled && (kind === 'bot' || kind === 'worker')) return []
        const wsName =
          s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID
            ? workspacesById.get(s.workspaceId)?.name
            : undefined
        const bName =
          (s.botId ? botsById.get(s.botId)?.name : undefined) ??
          (s.createdByBotId ? botsById.get(s.createdByBotId)?.name : undefined)
        const scopeName =
          kind === 'bot'
            ? (bName ?? s.botId ?? '')
            : kind === 'worker'
              ? (wsName ?? bName ?? '')
              : (wsName ?? '')
        const title = s.title?.trim() || (kind === 'terminal' ? 'Terminal' : scopeName || s.sessionId)
        const mirror = resolveTaskSessionMirror(s.sessionId) ?? { state: 'idle' as const }
        const dormant = (s.execution?.status ?? s.status) === 'dormant'
        const parentSessionId =
          resolveParentSessionId(s, localNodeId) ?? orphanParentByWorkerId.get(s.sessionId)
        return [
          {
            id: s.sessionId,
            host: resourceHost(s.sessionId),
            title,
            scopeName,
            kind,
            updatedAtMs: s.updatedAtMs ?? s.createdAtMs ?? 0,
            mirror,
            ...(dormant ? { dormant: true } : {}),
            ...(parentSessionId ? { parentSessionId } : {})
          }
        ]
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  }, [
    sessions,
    workspacesById,
    botsById,
    botEnabled,
    resolveTaskSessionMirror,
    localNodeId,
    orphanParentByWorkerId
  ])

  const pages = configuredPlugins.filter((plugin): plugin is PagePlugin => !!plugin.page && tools.activePlugins.includes(plugin))
  useLayoutEffect(() => {
    pageHistory.retireMissing(pages)
    if (activePage && !pages.includes(activePage)) {
      requestPage(undefined)
      setActivePage(null)
    }
  }, [activePage, tools.activePlugins])

  useLayoutEffect(() => {
    if (!saved || !connectionKey || waiting || restored === connectionKey) return
    const {page,scope,settings} = saved.navigation
    setRestored(connectionKey)

    const hashRoute = typeof window !== 'undefined' ? parseRouteHash(window.location.hash) : null
    let appliedHash = false
    if (hashRoute?.kind === 'plugin') {
      const targetPage = pages.find(plugin => plugin.id === hashRoute.pluginId)
      if (targetPage) {
        setActivePage(targetPage)
        appliedHash = true
      }
    } else if (hashRoute?.kind === 'bot' && botsById.has(hashRoute.botId)) {
      setActivePage(null)
      setActiveBot(hashRoute.botId)
      const targetSession = hashRoute.sessionId ? sessionsById.get(hashRoute.sessionId) : undefined
      const preferred =
        targetSession && targetSession.management !== 'archived'
          ? targetSession.sessionId
          : undefined
      navigate({ scope: botScope(hashRoute.botId), preferred })
      appliedHash = true
    } else if (hashRoute?.kind === 'project' && workspacesById.has(hashRoute.workspaceId)) {
      setActivePage(null)
      setActiveBot(null)
      setActiveWorkspace(hashRoute.workspaceId)
      const targetSession = hashRoute.sessionId ? sessionsById.get(hashRoute.sessionId) : undefined
      const preferred =
        targetSession && targetSession.management !== 'archived'
          ? targetSession.sessionId
          : undefined
      navigate({ scope: projectScope(hashRoute.workspaceId), preferred })
      appliedHash = true
    }

    if (!appliedHash) {
      setActivePage(pages.find(plugin => plugin.id === page) ?? null)
      if (settings) openSettings(settings)
      if (scope?.startsWith('bot:') && botsById.has(scope.slice(4))) setActiveBot(scope.slice(4))
      if (scope?.startsWith('project:') && workspacesById.has(scope.slice(8))) {
        setActiveBot(null)
        setActiveWorkspace(scope.slice(8))
      }
    }
  }, [connectionKey, waiting, saved, restored, pages, botsById, workspacesById, sessionsById, setActiveBot, setActiveWorkspace])

  const currentRoute: WorkbenchRoute | null = useMemo(() => {
    if (activePage) return { kind: 'plugin', pluginId: activePage.id, view: pageHistory.frame?.view }
    const focusedId = tools.focusedResource?.sessionId
    if (activeBotId) return { kind: 'bot', botId: activeBotId, ...(focusedId ? { sessionId: focusedId } : {}) }
    if (activeWorkspaceId) {
      return { kind: 'project', workspaceId: activeWorkspaceId, ...(focusedId ? { sessionId: focusedId } : {}) }
    }
    return null
  }, [activePage, pageHistory.frame?.view, activeBotId, activeWorkspaceId, tools.focusedResource?.sessionId])

  useLayoutEffect(() => {
    if (typeof window === 'undefined' || !connectionKey || restored !== connectionKey || !currentRoute) return
    const nextHash = formatRouteHash(currentRoute)
    if (!nextHash) return
    if (nextHash === lastSyncedHashRef.current && window.location.hash === nextHash) {
      navModeRef.current = 'replace'
      return
    }
    const mode = navModeRef.current
    navModeRef.current = 'replace'
    lastSyncedHashRef.current = nextHash
    if (mode === 'pop') return
    const nextUrl = window.location.pathname + window.location.search + nextHash
    if (mode === 'push') {
      if (claimOverlayFrameForNavigation()) {
        window.history.replaceState({ hbRoute: nextHash }, '', nextUrl)
      } else {
        window.history.pushState({ hbRoute: nextHash }, '', nextUrl)
      }
    } else if (!hasActiveOverlays()) {
      window.history.replaceState({ hbRoute: nextHash }, '', nextUrl)
    }
  }, [connectionKey, restored, currentRoute])

  const overlaySessionsRef = useRef(overlaySessions)
  overlaySessionsRef.current = overlaySessions

  const sessionNav = useSessionNavigation({
    connectionKey,
    waiting: Boolean(waiting),
    resources,
    sessionsById,
    botsBySession,
    activeBotId,
    localNodeId,
    isHostOffline,
    openWorkbenchSession: tools.openSessionOutcome,
    pageHistoryOpen: pageHistory.open,
    onMarkPushNavigation: markPushNavigation,
    onSetActivePageNull: () => setActivePage(null),
    onSetActiveBot: setActiveBot,
    onSetActiveWorkspace: setActiveWorkspace,
    onInspectSession: setDetailsId,
    onSessionOpenedInWorkspace: (fromPending) => {
      if (fromPending && window.innerWidth <= 960) setSessionsOpen(false)
      if (window.innerWidth <= 760) setCollapsed(true)
    },
    onPageNavigated: (replace) => {
      if (!replace) markPushNavigation()
      if (overlaySessionsRef.current && !replace) setSessionsOpen(false)
    }
  })
  const {
    pendingSessionId: pendingSession,
    openPageSession,
    openPageNavigation,
    requestOpenSession,
    cancelPendingSession
  } = sessionNav
  cancelPendingSessionRef.current = cancelPendingSession

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = () => {
      if (consumeOverlayPopstate()) return
      if (!connectionKey || restored !== connectionKey) return
      const target = parseRouteHash(window.location.hash)
      if (!target) return
      navModeRef.current = 'pop'
      lastSyncedHashRef.current = window.location.hash
      if (target.kind === 'plugin') {
        const page = pages.find(p => p.id === target.pluginId)
        if (page) {
          setFocusMode(false)
          requestPage(undefined)
          pageHistory.restore(page, target.view, openPageSession)
          setActivePage(page)
        }
        return
      }
      if (target.kind === 'bot' && botsById.has(target.botId)) {
        setActivePage(null)
        setActiveBot(target.botId)
        if (target.sessionId && sessionsById.get(target.sessionId)?.management !== 'archived') {
          if (tools.openSessionOutcome(target.sessionId).status !== 'opened') {
            navigate({ scope: botScope(target.botId) })
          }
        } else {
          navigate({ scope: botScope(target.botId) })
        }
        return
      }
      if (target.kind === 'project' && workspacesById.has(target.workspaceId)) {
        setActivePage(null)
        setActiveBot(null)
        setActiveWorkspace(target.workspaceId)
        if (target.sessionId && sessionsById.get(target.sessionId)?.management !== 'archived') {
          if (tools.openSessionOutcome(target.sessionId).status !== 'opened') {
            navigate({ scope: projectScope(target.workspaceId) })
          }
        } else {
          navigate({ scope: projectScope(target.workspaceId) })
        }
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [connectionKey, restored, pages, botsById, workspacesById, sessionsById, setActiveBot, setActiveWorkspace, tools.openSessionOutcome, pageHistory, openPageSession])

  const hasUploadingAttachments = useAgentsStore((s) =>
    Object.values(s.draftsBySession).some((list) => list.some((item) => item.status === 'uploading'))
  )
  const shouldWarnBeforeUnload = settingsDirty || hasUploadingAttachments
  useEffect(() => {
    if (typeof window === 'undefined' || !shouldWarnBeforeUnload) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [shouldWarnBeforeUnload])

  const pendingApprovalTotal = pendingTotal
  const activeFocusedSession = tools.focusedResource?.sessionId
    ? sessionsById.get(tools.focusedResource.sessionId)
    : undefined
  const activeTitleLabel = activePage
    ? t(activePage.label)
    : activeFocusedSession?.title?.trim() ||
      (activeBotId ? botsById.get(activeBotId)?.name : undefined) ||
      (activeWorkspaceId ? workspacesById.get(activeWorkspaceId)?.name : undefined)
  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = buildDocumentTitle({
      pendingCount: pendingApprovalTotal,
      title: activeTitleLabel,
      locale
    })
  }, [pendingApprovalTotal, activeTitleLabel, locale])

  const scope = activeBotId ? botScope(activeBotId) : activeWorkspaceId ? projectScope(activeWorkspaceId) : undefined
  useLayoutEffect(() => {
    if (layoutKey && restored === connectionKey) {
      saveNavigation(layoutKey, {page:activePage?.id, scope, settings:settings ?? undefined})
    }
  }, [layoutKey, restored, connectionKey, activePage, scope, settings])

  useLayoutEffect(() => {
    if (!tools.hasSelection || activePage || !desktop) setFocusMode(false)
  }, [tools.hasSelection, activePage, desktop])

  // Resolve the target after the new scope has assigned its Worker tabs.
  const [destination, navigate] = useState<{scope: string; preferred?: string}>()
  useLayoutEffect(() => {
    if (!destination) return
    if (destination.scope === scope && connectionKey) tools.selectScope(scope, destination.preferred)
    navigate(undefined)
  }, [destination, scope, connectionKey, tools.selectScope])

  // Restoring a tab or following a link also selects its owner in the sidebar.
  const focusedScope = tools.focusedResource?.tabScope
  useLayoutEffect(() => {
    if (!connectionKey || restored !== connectionKey || !focusedScope || destination || pendingSession) return
    if (focusedScope.startsWith('bot:')) setActiveBot(focusedScope.slice(4))
    else {
      setActiveBot(null)
      setActiveWorkspace(focusedScope.slice('project:'.length))
    }
  }, [connectionKey, restored, focusedScope, destination, pendingSession, setActiveBot, setActiveWorkspace])

  const handleOpenProjectModal = () => {
    clearWorkspaceError()
    setCreationHost(defaultCreation)
    setShowWsModal(true)
  }

  const handleOpenCreateBotModal = () => {
    useBotsStore.getState().openCreateModal()
  }

  const showPage = (plugin: PagePlugin, id?: string, host?: string, keepDrawer = false) => {
    cancelPendingSession()
    markPushNavigation()
    setNarrowFullSidebar(false)
    setFocusMode(false)
    switchPage(() => {
      if (plugin !== activePage) pageHistory.reset()
      setActivePage(plugin)
      requestPage(id === undefined ? undefined : { id, host })
    })
    if (window.innerWidth <= 760) setCollapsed(true)
    if (window.innerWidth <= 960 && !keepDrawer) {
      setSessionsOpen(false)
    } else if (window.innerWidth > 960 && !sessionsOpen) {
      localStorage.setItem('harbor.sidebar.sessions', 'open')
      setSessionsOpen(true)
    }
  }

  const handleSelectBot = (botId: string) => {
    cancelPendingSession()
    markPushNavigation()
    setNarrowFullSidebar(false)
    setActivePage(null)
    setActiveBot(botId)
    const chats = [...conversations(botId)].sort((a,b) => b.updatedAtMs - a.updatedAtMs)
    const pending = chats.find(s => s.execution?.pendingApprovalCount || s.pendingApprovalCount ||
      s.execution?.status === 'waiting_input' ||
      s.status === 'waiting_input' || s.status === 'waiting_approval')
    navigate({ scope: botScope(botId), preferred: pending?.sessionId ?? chats[0]?.sessionId })
    if (window.innerWidth <= 960) {
      setSessionsOpen(true)
    }
    if (window.innerWidth <= 760) setCollapsed(true)
  }

  const handleSelectWorkspace = (workspaceId: string) => {
    cancelPendingSession()
    markPushNavigation()
    setNarrowFullSidebar(false)
    setActivePage(null)
    setActiveBot(null)
    setActiveWorkspace(workspaceId)
    const recent = projectSessions.filter(s => s.workspaceId === workspaceId && s.management !== 'archived')
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const preferred = recent.find(s => sessionAttentionCount(s)) ?? recent[0]
    navigate({ scope: projectScope(workspaceId), preferred: preferred?.sessionId })
    if (window.innerWidth <= 960) {
      setSessionsOpen(true)
    }
  }

  const handleOpenImportExternal = (target = activeWorkspaceId) => {
    if (!target || !workspacesById.has(target) || !connectionKey || isHostOffline(target)) return
    useAgentsStore.getState().openExternalImport(target)
  }

  const handleNewProjectChat = async (target = activeWorkspaceId) => {
    if (!target || !workspacesById.has(target) || !connectionKey || !tools.supports('structured') || isHostOffline(target)) return
    useAgentsStore.getState().clearError()
    const targetHost = resourceHost(target)
    const hasTargetDefaults = !targetHost || targetHost === settingsHost
    const targetCatalog = targetHost && targetHost === settingsHost ? remoteDefaults.catalog : catalog
    const targetRows = targetHost ? (targetHost === settingsHost ? remoteDefaults.data?.rows ?? [] : []) : rows
    const previous = hasTargetDefaults ? lastProjectLaunch(target, targetCatalog) : undefined
    const globalPref = resolveDefaults(targetRows, { selected: previous?.agent })
    const launch = resolveInstantProjectLaunch(targetCatalog, { ...globalPref, ...previous })
    const created = await useAgentsStore.getState().createAgent({
      workspaceId: target,
      agentKind: launch?.agentKind ?? 'codex',
      ...(!hasTargetDefaults || !globalPref.agent ? { useDefaultAgent: true } : {}),
      mode: 'structured',
      ...(launch?.model ? { model: launch.model } : {}),
      ...(launch?.effort ? { effort: launch.effort } : {}),
      ...(launch?.safetyMode ? { defaultSafetyMode: launch.safetyMode } : {}),
      lazy: true
    })
    if (created) {
      useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
      setActiveBot(null)
      setActiveWorkspace(created.workspaceId)
      requestOpenSession(created.sessionId, { mode: 'workspace', waitIfPending: true })
    }
  }

  const handleNewBotChat = async (botId: string) => {
    if (!botId || !botsById.has(botId) || !connectionKey || !tools.supports('structured') || isHostOffline(botId)) return
    clearBotError()
    const created = await useBotsStore.getState().createConversation(botId, '')
    if (created) {
      useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
      setActiveBot(botId)
      requestOpenSession(created.sessionId, { mode: 'workspace', waitIfPending: true })
    }
  }

  const handleLaunchPtyPlugin = async (target: string, entry: AgentCatalogEntry) => {
    if (!target || !workspacesById.has(target) || !connectionKey || !tools.supports('pty') || isHostOffline(target)) return
    handleSelectWorkspace(target)
    const created = await createTerminal({
      workspaceId: target,
      command: entry.resolvedBinaryPath || entry.defaultCommand || entry.kind,
      title: entry.displayName
    })
    if (created) {
      requestOpenSession(created.sessionId, { mode: 'workspace', waitIfPending: true })
    }
  }

  const handleAgentCreated = (session: SessionRecord) => {
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session })
    setActiveBot(null)
    setActiveWorkspace(session.workspaceId)
    requestOpenSession(session.sessionId, { mode: 'workspace', waitIfPending: true })
  }

  const handleBotSessionCreated = (botId: string, session: SessionRecord) => {
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session })
    setActiveBot(botId)
    requestOpenSession(session.sessionId, { mode: 'workspace', waitIfPending: true })
  }

  const handleSelectSession = useCallback(
    (sessionId: string): OpenSessionOutcome =>
      requestOpenSession(sessionId, { mode: 'workspace', waitIfPending: false }),
    [requestOpenSession]
  )

  const activeBot = activeBotId ? botsById.get(activeBotId) : undefined
  const selectedResource = activeBotId ? activeBot : activeWorkspace
  const projectOrder = useSidebarOrder('project')
  const sessionOrder = useSidebarOrder('session')
  const pickerRows = useMemo(
    () => selectedResource && sessionsForPicker(sessions, selectedResource, localNodeId),
    [sessions, selectedResource, localNodeId]
  )

  const showingSession = presenting && tools.focusedResource?.sessionId === pageSession
  const embeddedPageContextRef = useRef<{
    readonly active: boolean
    readonly selection: PageSelection | undefined
  }>({ active: false, selection: undefined })
  embeddedPageContextRef.current = {
    active: Boolean(activePage && showingSession && pageHistory.frame?.selection?.id),
    selection: pageHistory.frame?.selection
  }

  const handleNavigateRelatedSession = useCallback(
    (targetSessionId: string): OpenSessionOutcome => {
      const ctx = embeddedPageContextRef.current
      if (ctx.active && ctx.selection?.id) {
        return openPageNavigation({
          ...ctx.selection,
          sessionId: targetSessionId
        })
      }
      return handleSelectSession(targetSessionId)
    },
    [openPageNavigation, handleSelectSession]
  )
  const pageShellSlots: PageShellSlots = {
    active: Boolean(activePage),
    overlay: overlaySessions,
    sidebarHeader: pageSidebarHeader,
    sidebarBody: pageSidebarBody,
    topbarTitle: showingSession ? sessionLeading : pageTopbarTitle,
    topbarActions: showingSession ? null : pageTopbarActions,
    onNavigate: overlaySessions ? () => setSessionsOpen(false) : undefined,
    navigation: {
      selection: pageHistory.frame?.selection,
      depth: pageHistory.frame?.depth ?? 0,
      open: openPageNavigation,
      clear(options) {
        cancelPendingSession()
        pageHistory.reset()
        if (options?.push) markPushNavigation()
      },
      back(steps) {
        cancelPendingSession()
        pageHistory.back(steps)
        if (overlaySessionsRef.current) setSessionsOpen(false)
      }
    }
  }

  const sections = availableSettings(tools.settings, { remote })

  const pluginSidebarSections = useMemo(
    () => activeShellPlugins.flatMap(plugin => plugin.sidebar ?? []).sort((a, b) => a.order - b.order),
    [activeShellPlugins]
  )
  const pluginFooterWidgets = useMemo(
    () =>
      activeShellPlugins
        .flatMap(plugin => plugin.chromeWidgets ?? [])
        .filter(widget => widget.area === 'footer')
        .sort((a, b) => a.order - b.order),
    [activeShellPlugins]
  )
  const pluginTopbarWidgets = useMemo(
    () =>
      activeShellPlugins
        .flatMap(plugin => plugin.chromeWidgets ?? [])
        .filter(widget => widget.area === 'topbar')
        .sort((a, b) => a.order - b.order),
    [activeShellPlugins]
  )
  const pluginOverlays = useMemo(
    () => activeShellPlugins.flatMap(plugin => plugin.overlays ?? []),
    [activeShellPlugins]
  )
  const pluginSessionDetails = useMemo(
    () => activeShellPlugins.flatMap(plugin => plugin.sessionDetails ?? []).sort((a, b) => a.order - b.order),
    [activeShellPlugins]
  )

  const renderPluginEntries = (isCompact: boolean) => connectionKey ? pages.map(plugin => {
    const Entry = plugin.page.Entry
    return (
      <Entry
        key={connectionKey + plugin.id}
        compact={isCompact}
        attentionCount={activePage === plugin ? pageAttention : undefined}
        hosts={network.peerHosts}
        active={activePage === plugin}
        onSelect={() => {
          if (overlaySessions && isCompact && activePage === plugin) {
            setSessionsOpen(false)
            return
          }
          showPage(plugin, undefined, undefined, overlaySessions && isCompact)
        }}
      />
    )
  }) : null

  const projectRailStats = useMemo(
    () => projectSessionsByWorkspace(projectSessions),
    [projectSessions]
  )

  const quotaHosts = useMemo<readonly ShellHostOption[]>(
    () => [
      { id: '', name: localName },
      ...network.peerHosts.map((peer) => ({
        id: peer.id,
        name: peer.name,
        ...(peer.offline ? { offline: true } : {})
      }))
    ],
    [localName, network.peerHosts]
  )
  const activeQuotaHost =
    resourceHost(tools.focusedSessionId) ||
    resourceHost(activeBotId) ||
    resourceHost(activeWorkspaceId) ||
    ''

  const scopeRail = (
    <ScopeRail
      bots={bots}
      showBots={botEnabled}
      workspaces={workspaces}
      activePageActive={Boolean(activePage)}
      activeBotId={activeBotId}
      activeWorkspaceId={activeWorkspaceId}
      hostLabel={hasConfiguredPeers ? hostLabel : undefined}
      getBotStatus={(botId) =>
        deriveBotRailStatus(conversations(botId), outboundWorkersByBot.get(botId), localNodeId)
      }
      getWorkspaceStatus={(wsId) => {
        const stat = projectRailStats.get(wsId)
        return {
          pending: Boolean(stat && (stat.attention || stat.pending > 0)),
          running: Boolean(stat?.running),
          error: Boolean(stat?.error)
        }
      }}
      pluginEntries={renderPluginEntries(true)}
      extraFooterActions={pluginFooterWidgets.length > 0 ? pluginFooterWidgets.map(widget => (
        <PluginBoundary key={widget.id} fallback={null}>
          {widget.render({
            compact: true,
            connected: conn.state === 'connected',
            connectionKey,
            remote,
            localName,
            activeHost: activeQuotaHost,
            hosts: quotaHosts,
            openSettings: location => {
              if (overlaySessions) {
                setNarrowFullSidebar(false)
                setSessionsOpen(false)
              }
              openSettings(location)
            }
          })}
        </PluginBoundary>
      )) : undefined}
      onExpandSidebar={() => {
        if (overlaySessions) {
          setNarrowFullSidebar(true)
          return
        }
        localStorage.setItem('harbor.sidebar.left', 'open')
        setCollapsed(false)
      }}
      onSearch={() => {
        if (overlaySessions) {
          setNarrowFullSidebar(false)
          setSessionsOpen(false)
        }
        setSearching(true)
      }}
      onSelectBot={(botId, alreadySelected) => {
        if (overlaySessions && alreadySelected) {
          setSessionsOpen(false)
          return
        }
        if (!overlaySessions && !sessionsOpen) {
          localStorage.setItem('harbor.sidebar.sessions', 'open')
          setSessionsOpen(true)
        }
        handleSelectBot(botId)
      }}
      onSelectWorkspace={(wsId, alreadySelected) => {
        if (overlaySessions && alreadySelected) {
          setSessionsOpen(false)
          return
        }
        if (!overlaySessions && !sessionsOpen) {
          localStorage.setItem('harbor.sidebar.sessions', 'open')
          setSessionsOpen(true)
        }
        handleSelectWorkspace(wsId)
      }}
      onOpenSettings={() => {
        if (overlaySessions) {
          setNarrowFullSidebar(false)
          setSessionsOpen(false)
        }
        openSettings({ section: 'appearance', browse: true })
      }}
    />
  )

  function renderSessions() {
    if (activePage) {
      return (
        <WorkspaceSidebar
          key={overlaySessions ? 'dual-drawer' : 'page:' + activePage.id}
          open={sessionsOpen && !focusMode}
          toggle={() => {
            if (overlaySessions) {
              setNarrowFullSidebar(false)
              setSessionsOpen(false)
            } else {
              toggleSessions()
            }
          }}
          overlay={overlaySessions}
          rail={overlaySessions ? scopeRail : undefined}
          headerSlotRef={setPageSidebarHeader}
          name={t(activePage.label)}
        >
          <div className="hb-workspace-sidebar__page-body" ref={setPageSidebarBody} />
        </WorkspaceSidebar>
      )
    }
    if (!selectedResource || !pickerRows || !scope) return null
    const isBot = 'botId' in selectedResource
    const id = isBot ? selectedResource.botId : selectedResource.workspaceId
    const host = resourceHost(id)
    if (!pickerMemory.has(scope)) pickerMemory.set(scope, {})
    const focusedRecord = tools.focusedSessionId
      ? sessionsById.get(tools.focusedSessionId)
      : undefined
    const focusedParentId = focusedRecord
      ? resolveParentSessionId(focusedRecord, localNodeId) ??
        orphanParentByWorkerId.get(focusedRecord.sessionId)
      : undefined
    const effectiveActiveSessionId =
      isBot &&
      focusedRecord &&
      isBotOutboundOrChildWorker(focusedRecord, id, localNodeId) &&
      focusedParentId &&
      sessionsById.has(focusedParentId)
        ? focusedParentId
        : tools.focusedSessionId
    const renderRow = (session: SessionRecord) => (
          <ProjectSessionRow
            key={session.sessionId}
            session={session}
            localNodeId={localNodeId}
            hostLabel={hostLabel}
            active={session.sessionId === effectiveActiveSessionId}
            workspaceName={workspacesById.get(session.workspaceId)?.name ?? t('tools.unavailableProject')}
            available={tools.supports(
              session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty')
            )}
            nowMs={nowMs}
            sessionsById={sessionsById}
            botsById={botsById}
            childWorkers={isBot ? workersByParentSessionId.get(session.sessionId) : undefined}
            onSelect={(id) => {
              if (!session.botId && session.createdByBotId && !workspacesById.has(session.workspaceId)) {
                setDetailsId(id)
                return
              }
              handleSelectSession(id)
              if (window.innerWidth <= 960) setSessionsOpen(false)
            }}
            pinned={sessionOrder.isPinned(session.sessionId)}
            pinItem={sessionOrder.pinItem(session.sessionId)}
            onArchive={!batchBusy && canMutateHost(session.sessionId)
              ? () => void runSessionBatch([session.sessionId], 'archive') : undefined}
            onInspect={setDetailsId}
          />
    )
    const scopeOffline = !canMutateHost(id)
    const parent = effectiveActiveSessionId
    const addLabel = isBot ? t('bot.newChat') : t('sidebar.addAgent') + ' / ' + t('sidebar.addTerm')
    const hostPtyOnly = host
      ? (host === settingsHost ? remoteDefaults.catalog : []).filter(
          (entry) => !entry.supportsStructured && entry.supportsPty && entry.installed
        )
      : ptyOnlyAgents
    const add = <Button size="sm" variant="ghost" title={addLabel} aria-label={addLabel}
      disabled={scopeOffline || (isBot && !tools.supports('structured'))}
      onClick={isBot ? () => { void handleNewBotChat(id) } : undefined}><PlusIcon size={16} /></Button>
    const actions = isBot || scopeOffline ? add : <DropdownMenu trigger={add} items={projectMenu(id, {
      canCreateTerminal: tools.supports('pty'),
      canCreateAgent: tools.supports('structured'),
      ptyOnlyAgents: hostPtyOnly,
      onAgent: target => { void handleNewProjectChat(target) },
      onTerminal: target => { void handleNewTerminal(target) },
      onImportExternal: target => handleOpenImportExternal(target),
      onPtyAgent: (target, entry) => { void handleLaunchPtyPlugin(target, entry) }
    }, t)} />
    return <WorkspaceSidebar
      key={overlaySessions ? 'dual-drawer' : scope}
      open={sessionsOpen && !focusMode}
      toggle={() => {
        if (overlaySessions) {
          setNarrowFullSidebar(false)
          setSessionsOpen(false)
        } else {
          toggleSessions()
        }
      }}
      overlay={overlaySessions}
      rail={overlaySessions ? scopeRail : undefined}
      name={[selectedResource.name, resourceLabel?.(id)].filter(Boolean).join(' · ')}
      actions={actions}>
      <SessionPicker key={scope} {...pickerRows} bot={isBot} name={selectedResource.name} memory={pickerMemory.get(scope)}
        groupAction={(rows, action) => (
          <SessionGroupAction rows={rows} action={action} name={selectedResource.name}
            busy={batchBusy} canMutate={canMutateHost} run={runSessionBatch} />
        )}
        localNodeId={localNodeId} pinnedIds={sessionOrder.pins} activeId={parent} nowMs={nowMs} render={renderRow} />
    </WorkspaceSidebar>
  }

  const runSessionBatch = async (ids: readonly string[], action: 'archive' | 'delete') => {
    if (batchBusy) return
    setBatchBusy(true)
    setBulkFailure(0)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    let failures = 0
    try {
      for (const id of new Set(ids)) {
        if (sharedProtocolClient.getConnectionSnapshot() !== connection) return
        try {
          const result = await manageSession(id, action === 'delete' ? { action, confirm: true } : { action })
          if (sharedProtocolClient.getConnectionSnapshot() !== connection) return
          if (!result.ok) failures++
          else if (action === 'delete') removeTextDraft(id)
        } catch {
          failures++
        }
      }
      if (sharedProtocolClient.getConnectionSnapshot() === connection) setBulkFailure(failures)
    } finally {
      setBatchBusy(false)
    }
  }

  const handleRequestRemoveWorkspace = (ws: WorkspaceInfo) => {
    clearWorkspaceError()
    setWorkspaceToRemove(ws)
  }

  const handleConfirmRemoveWorkspace = async () => {
    if (!workspaceToRemove) return
    const ok = await removeWorkspace(workspaceToRemove.workspaceId)
    if (ok) {
      setWorkspaceToRemove(null)
    }
  }

  const handleNewTerminal = async (target = activeWorkspaceId) => {
    if (!target || !workspacesById.has(target) || !connectionKey || !tools.supports('pty') || isHostOffline(target)) return
    handleSelectWorkspace(target)
    const created = await createTerminal({ workspaceId: target })
    if (created) {
      requestOpenSession(created.sessionId, { mode: 'workspace', waitIfPending: true })
    }
  }

  const localWorkbench = typeof document !== 'undefined' && !!document.querySelector('meta[name="harbor-local"]')

  const [autoReconnecting, setAutoReconnecting] = useState(false)
  const reconnectAttemptRef = useRef(0)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastReconnectTriggerAtRef = useRef<number | null>(null)
  const reconnectInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  const scheduleNextAutoReconnect = useCallback(() => {
    if (remote || !mountedRef.current) return
    const snap = sharedProtocolClient.getConnectionSnapshot()
    if (
      snap.state === 'connected' ||
      snap.state === 'connecting' ||
      snap.state === 'authenticating'
    ) {
      return
    }
    if (!sharedProtocolClient.getConfig().token || isUnrecoverableConnectionError(snap)) {
      clearReconnectTimer()
      setAutoReconnecting(false)
      return
    }
    setAutoReconnecting(true)
    if (typeof document !== 'undefined' && document.hidden) {
      clearReconnectTimer()
      return
    }
    if (reconnectTimerRef.current !== null || reconnectInFlightRef.current) return
    const delayMs = computeReconnectBackoffMs(reconnectAttemptRef.current)
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null
      if (!mountedRef.current || remote) return
      if (typeof document !== 'undefined' && document.hidden) return
      const current = sharedProtocolClient.getConnectionSnapshot()
      if (
        current.state === 'connected' ||
        !sharedProtocolClient.getConfig().token ||
        isUnrecoverableConnectionError(current)
      ) {
        setAutoReconnecting(false)
        return
      }
      reconnectInFlightRef.current = true
      void sharedProtocolClient.connect({ reconnecting: true }).then((res) => {
        reconnectInFlightRef.current = false
        if (!mountedRef.current || remote) return
        const after = sharedProtocolClient.getConnectionSnapshot()
        if (res.ok || after.state === 'connected') return
        if (!sharedProtocolClient.getConfig().token || isUnrecoverableConnectionError(after)) {
          setAutoReconnecting(false)
          return
        }
        reconnectAttemptRef.current += 1
        scheduleNextAutoReconnect()
      })
    }, delayMs)
  }, [remote, clearReconnectTimer])

  const triggerImmediateReconnect = useCallback(
    (source: 'manual' | 'wake') => {
      if (remote || !mountedRef.current) return
      const snap = sharedProtocolClient.getConnectionSnapshot()
      if (snap.state === 'connected' || snap.revoked || snap.needsLaunch) return
      if (!sharedProtocolClient.getConfig().token) return
      if (source === 'wake' && isUnrecoverableConnectionError(snap)) return
      const now = Date.now()
      if (
        lastReconnectTriggerAtRef.current !== null &&
        now - lastReconnectTriggerAtRef.current < RECONNECT_TRIGGER_COOLDOWN_MS
      ) {
        return
      }
      lastReconnectTriggerAtRef.current = now
      reconnectAttemptRef.current = 0
      clearReconnectTimer()
      if (!isUnrecoverableConnectionError(snap)) {
        setAutoReconnecting(true)
      }
      if (reconnectInFlightRef.current) return
      reconnectInFlightRef.current = true
      void sharedProtocolClient
        .connect({ reconnecting: true, manual: source === 'manual' })
        .then((res) => {
          reconnectInFlightRef.current = false
          if (!mountedRef.current || remote) return
          const after = sharedProtocolClient.getConnectionSnapshot()
          if (res.ok || after.state === 'connected') return
          if (!sharedProtocolClient.getConfig().token || isUnrecoverableConnectionError(after)) {
            setAutoReconnecting(false)
            return
          }
          reconnectAttemptRef.current = 1
          scheduleNextAutoReconnect()
        })
    },
    [remote, clearReconnectTimer, scheduleNextAutoReconnect]
  )

  useEffect(() => {
    if (remote) return
    if (conn.state === 'connected') {
      clearReconnectTimer()
      setAutoReconnecting(false)
      lastReconnectTriggerAtRef.current = null
      const stableTimer = setTimeout(() => {
        reconnectAttemptRef.current = 0
      }, RECONNECT_STABLE_RESET_MS)
      return () => clearTimeout(stableTimer)
    }
    if (!sharedProtocolClient.getConfig().token || isUnrecoverableConnectionError(conn)) {
      clearReconnectTimer()
      setAutoReconnecting(false)
      return
    }
    if (
      conn.state === 'disconnected' ||
      conn.state === 'error' ||
      conn.state === 'host_offline'
    ) {
      scheduleNextAutoReconnect()
    }
  }, [
    remote,
    conn.state,
    conn.needsLaunch,
    conn.revoked,
    conn.lanStopped,
    conn.authFailed,
    conn.versionMismatch,
    conn.compatError,
    clearReconnectTimer,
    scheduleNextAutoReconnect
  ])

  useEffect(() => clearReconnectTimer, [clearReconnectTimer])

  useEffect(() => {
    if (remote) return
    return sharedProtocolClient.onManualConnect(() => {
      reconnectAttemptRef.current = 0
      clearReconnectTimer()
    })
  }, [remote, clearReconnectTimer])

  // Direct/local mode foreground wakeup: pause background timers when hidden,
  // reconnect immediately if already dropped, or probe lightly to catch silently dead sockets.
  useEffect(() => {
    if (remote) return
    let probing = false
    const wake = () => {
      if (document.hidden) {
        clearReconnectTimer()
        return
      }
      const snap = sharedProtocolClient.getConnectionSnapshot()
      if (snap.needsLaunch || !sharedProtocolClient.getConfig().token) return
      if (snap.state !== 'connected') {
        if (!isUnrecoverableConnectionError(snap)) {
          triggerImmediateReconnect('wake')
        }
      } else if (!probing) {
        probing = true
        void sharedProtocolClient.probe(5000).then((alive) => {
          probing = false
          if (!alive && snap === sharedProtocolClient.getConnectionSnapshot()) {
            sharedProtocolClient.disconnect()
            triggerImmediateReconnect('wake')
          }
        })
      }
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
    }
  }, [remote, clearReconnectTimer, triggerImmediateReconnect])

  const resolveLocalImageUrl = useCallback(
    (localPath: string): string | null => {
      if (hubRemote || (!remote && !localWorkbench)) return null
      const cfg = sharedProtocolClient.getConfig()
      return buildLocalImagePreviewUrl(
        { wsUrl: conn.wsUrl || cfg.wsUrl, token: cfg.token },
        localPath
      )
    },
    [hubRemote, remote, localWorkbench, conn.wsUrl, conn.state]
  )

  const loadLocalImageUrl = useCallback(
    (localPath: string, signal: AbortSignal): Promise<string | null> => {
      if (hubRemote || conn.state !== 'connected') return Promise.resolve(null)
      const cfg = sharedProtocolClient.getConfig()
      return fetchLocalImageBlobUrl(
        { wsUrl: conn.wsUrl || cfg.wsUrl, token: cfg.token },
        localPath,
        { signal }
      )
    },
    [hubRemote, conn.wsUrl, conn.state]
  )

  const presentation = (sessionId: string): Partial<ChatSessionPresentation> => {
    const selectedBot = botsBySession.get(sessionId)
    const session = sessionsById.get(sessionId)
    const host=resourceHost(sessionId)
    const offline = isHostOffline(sessionId)
    const snapshot = host ? host === settingsHost && remoteDefaults.data : defaults.data
    const runDefaults = session && snapshot && resolveDefaults(snapshot.rows, {
      ...session,
      botAgent: selectedBot?.agentKind,
      botSafetyMode: selectedBot?.safetyMode,
      selected: session.agentKind ?? undefined
    })
    const sideSessions = sessions
      .filter((s) => s.sideOfSessionId === sessionId && s.management !== 'archived')
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    const sideChatProps: Partial<ChatSessionPresentation> =
      session && !session.sideOfSessionId
        ? {
            sideSessions,
            onCreateSideChat: async (input) => {
              if (offline) return null
              let created: SessionRecord | null = null
              if (selectedBot) {
                created = await useBotsStore.getState().createConversation(
                  selectedBot.botId,
                  input.title || t('chat.sideChatTitle'),
                  {
                    sideOfSessionId: sessionId,
                    ...(input.agentKind ? { agentKind: input.agentKind } : {}),
                    ...(input.model ? { model: input.model } : {}),
                    ...(input.effort ? { effort: input.effort } : {})
                  }
                )
              } else {
                created = await useAgentsStore.getState().createAgent({
                  workspaceId: session.workspaceId,
                  sideOfSessionId: sessionId,
                  agentKind: input.agentKind ?? session.agentKind ?? 'codex',
                  mode: 'structured',
                  ...(input.model ? { model: input.model } : {}),
                  ...(input.effort ? { effort: input.effort } : {}),
                  defaultSafetyMode: 'plan',
                  lazy: true,
                  title: input.title || t('chat.sideChatTitle')
                })
              }
              if (created) {
                useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: created })
              }
              return created
            },
            onPromoteSideChat: async (sideSessionId) => {
              const promoted = await useAgentsStore.getState().promoteSideChat(sideSessionId)
              if (promoted) {
                useTerminalsStore.getState().applySessionEvent({ type: 'session.updated', session: promoted })
                requestOpenSession(promoted.sessionId, { mode: 'workspace', waitIfPending: true })
              }
            },
            onDeleteSideChat: async (sideSessionId) => {
              await manageSession(sideSessionId, { action: 'delete', confirm: true })
            }
          }
        : {}

    const openFromMascot = (targetSessionId: string) => {
      const target = sessionsById.get(targetSessionId)
      if (!target) return
      if (
        target.management === 'archived' ||
        target.dispatchStatus === 'uncertain' ||
        (!target.botId && target.createdByBotId && !workspacesById.has(target.workspaceId))
      ) {
        setDetailsId(targetSessionId)
        return
      }
      handleNavigateRelatedSession(targetSessionId)
    }

    const toMascotItem = (w: SessionRecord): ShellComposerPerchItem => {
      const wHost = resourceHost(w.sessionId)
      const wBot = w.botId ? botsById.get(w.botId) : undefined
      const wWs = !w.botId ? workspacesById.get(w.workspaceId) : undefined
      const scopeKind: 'project' | 'bot' = w.botId ? 'bot' : 'project'
      let scopeLabel: string
      if (w.botId) {
        const botName = wBot?.name ?? w.botId
        const showHost = Boolean((hasConfiguredPeers && wHost) || (wHost && wHost !== host))
        scopeLabel = showHost ? `${botName} · ${hostLabel(w.sessionId)}` : botName
      } else {
        const wsName = wWs?.name ?? t('tools.unavailableProject')
        const showHost = Boolean(hasConfiguredPeers && wHost)
        scopeLabel = showHost ? `${wsName} · ${hostLabel(w.sessionId)}` : wsName
      }
      const scopeIcon = w.botId ? wBot?.icon : wWs?.icon
      const scopeSeed = w.botId
        ? wBot
          ? wBot.name || wBot.botId
          : undefined
        : wWs
          ? wWs.name || wWs.workspaceId
          : undefined
      return {
        sessionId: w.sessionId,
        title: w.title?.trim() || scopeLabel || w.sessionId,
        status: w.execution?.status ?? w.status,
        dispatchStatus: w.dispatchStatus,
        pendingApprovalCount: sessionAttentionCount(w),
        updatedAtMs: w.updatedAtMs || w.createdAtMs || 0,
        scopeKind,
        scopeLabel,
        scopeIcon,
        scopeSeed,
        agentKind: w.agentKind,
        relativeTime: formatRelativeTime(w.updatedAtMs || w.createdAtMs || 0, nowMs, locale),
        archived: w.management === 'archived'
      }
    }

    let composerPerch: ChatSessionPresentation['composerPerch']
    const perchPlugin = activeShellPlugins.find((p) => p.renderComposerPerch)
    if (session && !session.sideOfSessionId && perchPlugin?.renderComposerPerch) {
      const ownChildWorkers = workersByParentSessionId.get(sessionId) ?? []
      const parentId =
        resolveParentSessionId(session, localNodeId) ?? orphanParentByWorkerId.get(sessionId)
      const orig = delegationOrigin(session, localNodeId)
      const isChildWorker = Boolean(parentId || orig)
      const parentRecord = parentId ? sessionsById.get(parentId) : undefined
      const parentRef = parentRecord
        ? {
            sessionId: parentRecord.sessionId,
            title:
              parentRecord.title?.trim() ||
              botsBySession.get(parentRecord.sessionId)?.name ||
              parentRecord.sessionId
          }
        : undefined

      if (ownChildWorkers.length > 0) {
        composerPerch = (
          <PluginBoundary fallback={null}>
            {perchPlugin.renderComposerPerch({
              workers: ownChildWorkers.map(toMascotItem),
              currentSessionId: sessionId,
              isInsideChildWorker: false,
              parentSession: parentRef,
              onOpenSession: openFromMascot
            })}
          </PluginBoundary>
        )
      } else if (isChildWorker) {
        const rawSiblings = parentId ? (workersByParentSessionId.get(parentId) ?? []) : []
        const groupList = rawSiblings.some((w) => w.sessionId === sessionId)
          ? rawSiblings
          : [session, ...rawSiblings]
        composerPerch = (
          <PluginBoundary fallback={null}>
            {perchPlugin.renderComposerPerch({
              workers: groupList.map(toMascotItem),
              currentSessionId: sessionId,
              isInsideChildWorker: true,
              parentSession: parentRef,
              onOpenSession: openFromMascot
            })}
          </PluginBoundary>
        )
      }
    }

    if (!selectedBot) {
      const ws = session && workspacesById.get(session.workspaceId)
      return {
        ...sideChatProps,
        composerPerch,
        record: session,
        hostOffline: !canMutateHost(sessionId),
        runDefaults: runDefaults || undefined,
        remoteCatalog: host ? (host === settingsHost ? remoteDefaults.catalog : undefined) : undefined,
        modelOptions: snapshot ? snapshot.modelOptions : undefined,
        sessionTitle: session?.title,
        onProjectStarted: rememberProjectLaunch,
        workspaceName: ws && ws.name + (host ? ' · ' + hostLabel(sessionId) : ''),
        resolveLocalImageUrl: host || hubRemote ? undefined : resolveLocalImageUrl,
        loadLocalImageUrl: host || hubRemote ? undefined : loadLocalImageUrl,
        onContinueInterrupted: session?.createdByBotId ? () => setDetailsId(sessionId) : undefined,
        onLaunchAgent: ws && canMutateHost(ws.workspaceId) ? () => { void handleNewProjectChat(ws.workspaceId) } : undefined,
        onImportExternal:
          ws && canMutateHost(ws.workspaceId) && !session?.createdByBotId && !session?.delegatedFrom
            ? () => handleOpenImportExternal(ws.workspaceId)
            : undefined
      }
    }
    return {
      ...sideChatProps,
      composerPerch,
      record: session,
      hostOffline: !canMutateHost(sessionId),
      runDefaults: runDefaults || undefined,
      remoteCatalog: host ? (host === settingsHost ? remoteDefaults.catalog : undefined) : undefined,
      modelOptions: snapshot ? snapshot.modelOptions : undefined,
      sessionTitle: selectedBot.name + (host ? ' · ' + hostLabel(sessionId) : ''),
      sessionSubtitle: (session?.agentKind ?? selectedBot.agentKind) + ' · ' + session?.title,
      botMentionTargets: [
        ...workspaces
          .filter((w) => w.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && resourceHost(w.workspaceId) === host)
          .map((w) => ({
            kind: 'project' as const,
            id: w.workspaceId,
            name: w.name,
            path: w.path,
            detail: w.path
          })),
        ...bots
          .filter((b) => b.botId !== selectedBot.botId)
          .map((b) => ({
            kind: 'bot' as const,
            id: b.botId,
            name: b.name,
            detail:
              (resourceHost(b.botId) !== host ? `@${hostLabel(b.botId)} · ` : '') +
              (b.purpose || b.agentKind)
          }))
      ],
      workerAction: worker => {
        const id = resourceHost(worker) ? worker : hostKey(host, worker)
        const source = sessionsById.get(id)
        if (
          !source ||
          (source.createdByBotId !== selectedBot.botId &&
            delegationOrigin(source, localNodeId)?.parentBotId !== selectedBot.botId)
        ) {
          return
        }
        return () => (source.management === 'archived' ? setDetailsId(id) : handleNavigateRelatedSession(id))
      },
      onLaunchAgent: !offline ? () => { void handleNewBotChat(selectedBot.botId) } : undefined,
      emptyDescription: t('bot.emptyDesc'),
      starterPromptKeys: BOT_STARTER_KEYS,
      resolveLocalImageUrl: host || hubRemote ? undefined : resolveLocalImageUrl,
      loadLocalImageUrl: host || hubRemote ? undefined : loadLocalImageUrl
    }
  }

  // Keep connection controls outside the inert sidebar during sign-in.
  const hasTabBar = Boolean(activePage) || tools.hasSelection || Boolean(selectedResource)
  const inlineNavigation = Boolean(connectionKey) && (!collapsed || compact || hasTabBar)
  const brand = <SidebarBrand collapsed={overlaySessions ? !narrowFullSidebar : collapsed}>{leftToggle}</SidebarBrand>
  const openConnection = () => openSettings({ section: 'connection' })
  // Never mask a disconnected/failed connection as 'connected' (M3).
  const displayConn: ConnectionSnapshot = { ...conn, serverInfo: activeServerInfo }
  const effectiveConn: ConnectionSnapshot =
    !remote &&
    autoReconnecting &&
    displayConn.state !== 'connected' &&
    !isUnrecoverableConnectionError(displayConn)
      ? { ...displayConn, state: 'reconnecting' }
      : displayConn
  useLayoutEffect(() => {
    publishConnectionRuntime({
      conn: effectiveConn,
      remote,
      canManageLan,
      multiHost,
      connectionKey,
      localName,
      writableHosts,
      nodes,
      catalogItems: network.items
    })
  })
  useEffect(() => () => resetConnectionRuntime(), [])

  const renderTopbarActions = (closeSidebarOnOpen: boolean) =>
    pluginTopbarWidgets.length > 0 ? (
      <div className="hb-topbar__right">
        {pluginTopbarWidgets.map(widget => (
          <PluginBoundary key={widget.id} fallback={null}>
            {widget.render({
              compact: false,
              connected: conn.state === 'connected',
              connectionKey,
              remote,
              localName,
              activeHost: activeQuotaHost,
              hosts: quotaHosts,
              openSettings: location => {
                if (closeSidebarOnOpen) setNarrowFullSidebar(false)
                openSettings(location)
              }
            })}
          </PluginBoundary>
        ))}
      </div>
    ) : null
  const localConnected = conn.state === 'connected'
  const botEmptyPlugin = activeShellPlugins.find((p) => p.renderBotEmptyState)
  const resolveSessionHostStatus = useCallback(
    (sessionId: string) => ({ hostOffline: !canMutateHost(sessionId) }),
    [canMutateHost]
  )
  const projectSectionContent = (
    <ProjectTree
      workspaces={workspaces}
      hostLabel={resourceLabel}
      hostBadge={resourceHostBadge}
      sessions={projectSessions}
      selectedId={!activePage && activeBotId === null ? activeWorkspaceId : null}
      canCreateTerminal={Boolean(connectionKey) && localConnected && tools.supports('pty')}
      canCreateAgent={Boolean(connectionKey) && localConnected && tools.supports('structured')}
      ptyOnlyAgents={ptyOnlyAgents}
      {...projectOrder}
      onAdd={handleOpenProjectModal}
      onSelect={id => {
        handleSelectWorkspace(id)
        if (window.innerWidth <= 760) setCollapsed(true)
      }}
      onChangeIcon={(ws, nextIcon) => {
        if (!canMutateHost(ws.workspaceId)) return
        void useWorkspacesStore.getState().updateWorkspace(ws.workspaceId, nextIcon)
      }}
      onRemove={handleRequestRemoveWorkspace}
      onTerminal={id => { void handleNewTerminal(id) }}
      onAgent={id => { void handleNewProjectChat(id) }}
      onImportExternal={id => handleOpenImportExternal(id)}
      onPtyAgent={(id, entry) => { void handleLaunchPtyPlugin(id, entry) }}
    />
  )
  const searchHostStatuses = useMemo(() => {
    if (!nodes.status?.enabled) return []
    const statuses: { id: string; name: string; state: 'loading' | 'offline' }[] = []
    for (const peer of nodes.status.peers) {
      if (peer.paused) continue
      const entry = network.items[peer.nodeId]
      const name = peer.name || peer.alias || peer.nodeId
      if (peer.online && peer.workbench === true && !entry?.catalog && !entry?.error) {
        statuses.push({ id: peer.nodeId, name, state: 'loading' })
      } else if (!peer.online && !entry?.catalog) {
        statuses.push({ id: peer.nodeId, name, state: 'offline' })
      }
    }
    return statuses
  }, [nodes.status, network.items])
  const searchOfflineSuffix = (id: string) => {
    const h = resourceHost(id)
    if (!h) return undefined
    return isHostOffline(id) ? t('search.offlineReadonly') : undefined
  }

  return (
    <TooltipProvider>
      <div className="hb-shell">
        <header className="hb-topbar" inert={inlineNavigation} aria-hidden={inlineNavigation} data-folded={inlineNavigation}>
          {brand}{renderTopbarActions(false)}
        </header>
        <ShellBanners
          remote={remote}
          conn={effectiveConn}
          connectionKey={connectionKey}
          showReconnectNotice={showReconnectNotice}
          syncFailed={syncFailed}
          terminalError={terminalError}
          bulkFailure={bulkFailure}
          onOpenConnection={openConnection}
          onReconnect={() => triggerImmediateReconnect('manual')}
          onClearTerminalError={clearTerminalError}
          onClearBulkFailure={() => setBulkFailure(0)}
        />

        <div className="hb-workspace-body" data-focus={focusMode}
          data-unified-drawer={overlaySessions && !narrowFullSidebar && (Boolean(activePage) || Boolean(selectedResource))}>
          {((!desktop && !collapsed) || (overlaySessions && narrowFullSidebar)) && (
            <button
              type="button"
              className="hb-sidebar-scrim"
              data-narrow-expanded={overlaySessions && narrowFullSidebar ? 'true' : undefined}
              aria-label={t('layout.collapse')}
              onClick={() => {
                if (overlaySessions && narrowFullSidebar) setNarrowFullSidebar(false)
                else setCollapsed(true)
              }}
            />
          )}
          <aside
            id="hb-sidebar"
            className="hb-sidebar"
            data-compact={compact}
            data-narrow-expanded={overlaySessions && narrowFullSidebar ? 'true' : undefined}
            data-folded={!overlaySessions && collapsed && !compact}
            aria-hidden={!connectionKey || (overlaySessions ? !narrowFullSidebar : (collapsed && !compact))}
            inert={!connectionKey || (overlaySessions ? !narrowFullSidebar : (collapsed && !compact))}
          >
            {compact ? (
              scopeRail
            ) : (
              <>
                {connectionKey && brand}
                {connectionKey && <Button size="sm" variant="ghost" className="hb-quick-search"
                  title={t('tools.search')} aria-label={t('tools.search')} onClick={() => setSearching(true)}>
                  <SearchIcon size={16} />{t('tools.search')}<kbd>⌘ K</kbd>
                </Button>}
                {renderPluginEntries(false)}
                {pluginSidebarSections.map(section => (
                  <PluginBoundary key={section.id} fallback={null}>
                    {section.render({
                      connectionKey,
                      connected: localConnected,
                      compact: false,
                      bots,
                      activeBotId: activePage ? null : activeBotId,
                      supportsStructured: localConnected && tools.supports('structured'),
                      hostLabel: resourceLabel,
                      hostBadge: resourceHostBadge,
                      canMutateHost,
                      conversations,
                      onSelectBot: handleSelectBot,
                      onNewBotChat: id => { void handleNewBotChat(id) },
                      openSettings: location => {
                        setNarrowFullSidebar(false)
                        if (overlaySessions) setSessionsOpen(false)
                        openSettings(location)
                      }
                    })}
                  </PluginBoundary>
                ))}
                <div className="hb-sidebar__divider" />
                {projectSectionContent}
                <div className="hb-sidebar__footer">
                  <Button variant="ghost" size="sm" title={t('settings.title')} aria-label={t('settings.title')}
                    onClick={() => {
                      setNarrowFullSidebar(false)
                      openSettings({ section: 'appearance', browse: true })
                    }}>
                    <SettingsIcon size={16} aria-hidden />
                    <span className="hb-settings-label">{t('settings.title')}</span>
                  </Button>
                  {pluginFooterWidgets.map(widget => (
                    <PluginBoundary key={widget.id} fallback={null}>
                      {widget.render({
                        compact: false,
                        connected: localConnected,
                        connectionKey,
                        remote,
                        localName,
                        activeHost: activeQuotaHost,
                        hosts: quotaHosts,
                        openSettings: location => {
                          setNarrowFullSidebar(false)
                          openSettings(location)
                        }
                      })}
                    </PluginBoundary>
                  ))}
                  {connectionKey && renderTopbarActions(true)}
                </div>
              </>
            )}
          </aside>

          {desktop && !collapsed && !focusMode && <ColumnResize name="global" label={t('layout.collapse')} initial={220} min={196} max={310} />}
          <main className="hb-main" inert={!connectionKey || !!waiting} aria-busy={pagePending || !!waiting}>
            <PageShellSlotsContext.Provider value={pageShellSlots}>
              <SessionHostStatusContext.Provider value={resolveSessionHostStatus}>
              <SessionPresentation.Provider value={presentation}>
                <div className="hb-session-area">
                  {renderSessions()}
                  <div className="hb-page-frame" hidden={!activePage || showingSession}>
                    <div className="hb-dock-bar hb-page-topbar" data-focused="true">
                      <div className="hb-dock-bar__leading">
                        {overlaySessions ? mobileNavTrigger : desktopNavTrigger}
                      </div>
                      <span className="hb-dock-bar__divider" aria-hidden="true" />
                      <div className="hb-dock-header" ref={setPageTopbarTitle} />
                      <div className="hb-dock-bar__right" ref={setPageTopbarActions} />
                    </div>
                    <div className="hb-page-frame__body">
                      {connectionKey && pages.map(plugin => <PluginPage key={connectionKey + plugin.id}
                        onAttentionChange={setPageAttention}
                        plugin={plugin} storageKey={layoutKey ? layoutKey + "." + plugin.id : undefined} localName={localName} localNodeId={localHostId} hosts={network.peerHosts} defaultHost={nodes.preferred} active={activePage === plugin}
                        assignees={taskAssignees}
                        workspaces={taskWorkspaces}
                        sessions={taskSessions}
                        onOpenSession={handleSelectSession}
                        onCreateSession={handleCreateTaskSession}
                        onSessionPrefill={handleSessionTaskPrefill}
                        onOpenSettings={(section) => openSettings({ section })}
                        resolveSessionMirror={resolveTaskSessionMirror}
                        request={activePage === plugin ? pageRequest : undefined} />)}
                    </div>
                  </div>
                  <div className="hb-session-canvas" hidden={!!activePage && !showingSession}>
                    {tools.panel}
                    {!activePage && !tools.hasSelection && <>
                <div className="hb-session-area__empty">
                {activeBotId && botEmptyPlugin?.renderBotEmptyState ? (
                  <PluginBoundary fallback={null}>
                    {botEmptyPlugin.renderBotEmptyState({
                      bot: activeBot,
                      hostLabel: resourceLabel?.(activeBotId),
                      leading: overlaySessions ? mobileNavTrigger : desktopNavTrigger,
                      hideTitle: overlaySessions,
                      hasSessions: !!pickerRows && pickerRows.chats.length + pickerRows.workers.length > 0,
                      hostOffline: isHostOffline(activeBotId),
                      canCreate: canMutateHost(activeBotId) && tools.supports('structured'),
                      onNewChat: () => { void handleNewBotChat(activeBotId) }
                    })}
                  </PluginBoundary>
                ) : (
                  <WorkspaceEmptyState
                    sidebarToggle={selectedResource && (overlaySessions ? mobileNavTrigger : desktopNavTrigger)}
                    hideTitle={overlaySessions}
                    hasSessions={!!pickerRows && pickerRows.chats.length + pickerRows.workers.length > 0}
                    hasWorkspaces={workspaces.length > 0}
                    activeWorkspace={activeWorkspace}
                    hostOffline={!canMutateHost(activeWorkspace?.workspaceId)}
                    connected={conn.state === 'connected'}
                    hasConnectionKey={Boolean(connectionKey)}
                    supportsStructured={tools.supports('structured')}
                    supportsPty={tools.supports('pty')}
                    onOpenProject={handleOpenProjectModal}
                    onCreateBot={botEnabled ? handleOpenCreateBotModal : undefined}
                    onAddAgent={() => { void handleNewProjectChat() }}
                    onAddTerminal={() => void handleNewTerminal()}
                    onImportExternal={() => handleOpenImportExternal()}
                  />
                )}
                </div>

              </>}
                  </div>
                </div>
              </SessionPresentation.Provider>
              </SessionHostStatusContext.Provider>
            </PageShellSlotsContext.Provider>
          </main>
        </div>

        {connectionKey && searching && <WorkspaceSearch pages={pages} hosts={network.peerHosts}
          hostStatuses={searchHostStatuses}
          prioritizePages={Boolean(activePage)}
          close={() => setSearching(false)} show={showPage} items={[
            ...pages.map(page => ({
              label: t(page.label),
              context: 'Harbors',
              priority: activePage === page,
              open: () => showPage(page)
            })),
            ...bots.filter(() => botEnabled).map(bot => ({
              label: bot.name,
              context: ['Bot', !hasConfiguredPeers ? hostLabel(bot.botId) : undefined, searchOfflineSuffix(bot.botId)].filter(Boolean).join(' · '),
              hostBadge: resourceHostBadge?.(bot.botId),
              priority: !activePage && activeBotId === bot.botId,
              open: () => handleSelectBot(bot.botId)
            })),
            ...workspaces.filter(ws => ws.workspaceId !== BOT_INTERNAL_WORKSPACE_ID).map(ws => ({
              label: ws.name,
              context: [t('sidebar.projects'), !hasConfiguredPeers ? hostLabel(ws.workspaceId) : undefined, searchOfflineSuffix(ws.workspaceId)].filter(Boolean).join(' · '),
              hostBadge: resourceHostBadge?.(ws.workspaceId),
              priority: !activePage && !activeBotId && activeWorkspaceId === ws.workspaceId,
              open: () => { handleSelectWorkspace(ws.workspaceId); if (!desktop) setCollapsed(true) }
            })),
            ...sessions.filter(session => !session.sideOfSessionId).map(session => {
              const ownerBot = botsBySession.get(session.sessionId)
              const orig = delegationOrigin(session, localNodeId)
              const inCurrentScope = !activePage && (
                activeBotId
                  ? ownerBot?.botId === activeBotId || orig?.parentBotId === activeBotId
                  : activeWorkspaceId
                    ? !ownerBot && session.workspaceId === activeWorkspaceId
                    : false
              )
              return {
                label: session.title || session.sessionId,
                context: [session.createdByBotId || session.delegatedFrom ? 'Worker' : sessionPurpose(session) === 'terminal' ? t('nav.terminal') : t('tools.sessions'),
                  ownerBot?.name ?? workspacesById.get(session.workspaceId)?.name,
                  !hasConfiguredPeers ? hostLabel(session.sessionId) : undefined, searchOfflineSuffix(session.sessionId)].filter(Boolean).join(' · '),
                hostBadge: resourceHostBadge?.(session.sessionId),
                priority: inCurrentScope,
                open: () => {
                  if (window.innerWidth <= 960) setSessionsOpen(false)
                  handleSelectSession(session.sessionId)
                }
              }
            })
          ]} />}

        {connectionKey && inspected && (() => {
          const orig = delegationOrigin(inspected, localNodeId)
          const origHost =
            orig?.hostName ||
            (orig && resourceHost(orig.parentBotId) ? hostLabel(orig.parentBotId) : undefined)
          const origBotName = orig
            ? botsById.get(orig.parentBotId)?.name ?? orig.botName ?? orig.parentBotId
            : undefined
          const origLabel = orig
            ? [
                origHost && orig.hostId ? `@${origHost} / ${origBotName}` : origBotName,
                orig.parentSessionId
                  ? sessionsById.get(orig.parentSessionId)?.title ?? orig.parentSessionId
                  : undefined
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined
          return (
            <SessionDetails
              key={inspected.sessionId + inspected.management}
              session={inspected}
              canMutate={canMutateHost(inspected.sessionId)}
              parentSessionId={orig?.parentSessionId}
              extraSections={pluginSessionDetails.length > 0 ? pluginSessionDetails : undefined}
              onOpen={id=>{
                const target=sessionsById.get(id)
                if(!target)return
                if(target.management==='archived')return setDetailsId(id)
                setDetailsId(null)
                handleNavigateRelatedSession(id)
              }}
              origin={origLabel}
              workspace={
                botsBySession.get(inspected.sessionId)?.name ??
                workspacesById.get(inspected.workspaceId)?.name ??
                t('tools.unavailableProject')
              }
              onClose={() =>
                setDetailsId((previous) => (previous === inspected.sessionId ? null : previous))
              }
            />
          )
        })()}

        {settings && <NodesContext.Provider value={nodes}><SettingsResources.Provider value={{bots, projects:workspaces, hostLabel, openSession: (sessionId) => {
          const outcome = handleSelectSession(sessionId)
          if (outcome.status === 'unavailable') return outcome
          clearBotError()
          setSettingsDirty(false)
          openSettings(null)
          return outcome
        }}}><DefaultsContext.Provider value={defaults}><WorkbenchPluginActionsContext.Provider value={{ actions: tools.pluginActions, disabled: settingsDirty }}>
          <settingsPlugin.Center initial={settings} onLocation={openSettings} onDirtyChange={setSettingsDirty} sections={sections}
            workbenchActions={tools.workbenchActions}
            conn={effectiveConn}
            sources={{
              bot: { placeholder: 'prefs.chooseBot', current: activeBotId ?? undefined,
                options: bots.map(b => ({ value: b.botId, label: hasConfiguredPeers ? b.name + ' · ' + hostLabel(b.botId) : b.name })) },
              host: {
                placeholder: 'prefs.targetHost',
                current: '',
                hideWhenSingle: !remote,
                options: [{ value: '', label: localName }, ...writableHosts.map(h => ({ value: h.id, label: h.name }))]
              }
            }}
            onClose={() => { clearBotError(); setSettingsDirty(false); openSettings(null) }} />
        </WorkbenchPluginActionsContext.Provider></DefaultsContext.Provider></SettingsResources.Provider></NodesContext.Provider>}

        <AddProjectModal key={creationHost} host={creationHost} hostField={hostField}
          open={showWsModal}
          canBrowse={multiHost || (!remote && canManageLan)}
          onClose={() => setShowWsModal(false)}
          onCreated={() => {
            const id = useWorkspacesStore.getState().activeWorkspaceId
            if (id) handleSelectWorkspace(id)
            setShowWsModal(false)
          }}
        />

        <RemoveProjectModal
          workspace={workspaceToRemove && {...workspaceToRemove,name: workspaceToRemove.name+' · '+hostLabel(workspaceToRemove.workspaceId)}}
          error={workspaceError}
          onClose={() => {
            clearWorkspaceError()
            setWorkspaceToRemove(null)
          }}
          onConfirm={handleConfirmRemoveWorkspace}
        />

        <DefaultsContext.Provider value={defaults}>
          {pluginOverlays.map(overlay => (
            <PluginBoundary key={overlay.id} fallback={null}>
              {overlay.render({
                connectionKey,
                connected: localConnected,
                remote,
                nowMs,
                localName,
                defaultHost: defaultCreation,
                writableHosts,
                hasConfiguredPeers,
                hostLabel,
                bots,
                workspaces,
                conversations,
                supports: tools.supports,
                openSettings,
                onSelectBot: handleSelectBot,
                onInspectSession: setDetailsId,
                onBotSessionCreated: handleBotSessionCreated,
                onProjectSessionCreated: handleAgentCreated
              })}
            </PluginBoundary>
          ))}
        </DefaultsContext.Provider>
      </div>
    </TooltipProvider>
  )
}
