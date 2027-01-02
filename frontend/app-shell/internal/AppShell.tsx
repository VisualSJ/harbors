import { temporaryGroup, temporaryProjects } from './temporary-project.js'
import { useSessionMirrors } from './session-mirrors.js'
import { createPortal } from 'react-dom'
import { NavigationMemory } from '../../design-system/index.js'
import { useExplorerState, useShellLayout } from './use-shell-layout.js'
import { SessionBrowser, ResourceExplorer, ResourceRow, explorerSummaries, resourceSummary } from './ResourceExplorer.js'
import { ProjectExplorerAdapter, workbenchPlugin } from './workbench-plugin.js'
import { useSessionCommands } from './use-session-commands.js'
import { rememberProjectLaunch } from './project-launch.js'
import { usePageHistory } from './page-history.js'
import { useSessionNavigation } from './session-navigation.js'
import { botHomeLink, readNavigation, saveNavigation } from './navigation.js'
import { buildDocumentTitle, formatRouteHash, parseRouteHash, type WorkbenchRoute } from './hash-route.js'
import {
  DEFAULT_HOST_BUSINESS_MODULES,
  projectHostBusinessModules,
  subscribeLocalHostModules,
  type HostBusinessModules
} from './HostModulesPage.js'
import {
  acceptsTaskDelivery,
  hostKey,
  isTemporaryOrigin,
  RPC_METHOD,
  resourceHost,
  resolveDefaults
} from '@harbor/contracts'
import type { DefaultsRow, BotRecord, PluginStatus, SessionRecord, TaskSessionMirror, WorkspaceInfo } from '@harbor/contracts'
import { useCallback, useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react'
import {
  BotExplorerAdapter,
  type SessionExplorerContext,
  type ResourceBranch,
  type SessionFeature,
  PageShellSlotsContext,
  SubpageLeaveContext,
  type SubpageLeave,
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
  useUnloadProtection,
  Banner, Field, installVitePreloadErrorRecovery, SidebarIcon, MenuIcon,
  PluginBoundary,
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
  foreground,
  RetryBudget,
  RECONNECT_TRIGGER_COOLDOWN_MS,
  wakeGate,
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
  removeTextDraft,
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
import { bindFeature, PluginPage, type ShellPlugin, type PagePlugin } from './PluginPage.js'
import { availableSettings, settingsPlugin, type SettingsLocation } from '../../feature-settings/index.js'
import { RunDefaultsForm } from '../../agent-ui/index.js'
import { settings as settingsApi, SettingsResources, DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { RegisterSessionModal, AddProjectModal, RemoveProjectModal } from './ProjectModals.js'
import { useSidebarOrder } from './sidebar-order.js'
import {
  RECONNECT_NOTICE_DELAY_MS,
  RECONNECT_STABLE_RESET_MS,
  computeReconnectBackoffMs,
  computeTotalAttentionCount,
  delegationOrigin,
  directComposerWorkers,
  formatRelativeTime,
  isBotOutboundOrChildWorker,
  isUnrecoverableConnectionError,
  resolveParentSessionId
} from './app-shell-helpers.js'
import { WorkspaceSidebar } from './WorkspaceSidebar.js'
import { SessionBranch } from './SessionBranch.js'
import type { PickerState } from './SessionPicker.js'
import { ScopeRail, type RailEntry } from './ScopeRail.js'
import { SessionDetails } from './SessionDetails.js'
import { applySessionFact, reconcileAgentSessions } from './session-sync.js'
import {
  ShellBanners,
  SidebarBrand,
  WorkspaceEmptyState
} from './ShellChrome.js'
import {
  agentStatusIndicator,
  agentStatusLabel,
  sessionAttentionCount,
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
  const deferredStart = useRef(false)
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
  const localConnected = !!daemonIdentity && layoutStorageKey(conn) === daemonIdentity
  const isConnConnected = conn.state === 'connected'
  useEffect(() => {
    if (!hasDaemonSession || isConnConnected || window.__harborSession?.onTransport) {
      setShowReconnectNotice(false)
      return
    }
    const timer = window.setTimeout(() => setShowReconnectNotice(true), RECONNECT_NOTICE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [hasDaemonSession, isConnConnected])
  const connectionKey = daemonIdentity
  const activeServerInfo = conn.serverInfo ?? (daemonIdentity ? sessionServerInfo : null)
  const nodes = useNodes(daemonIdentity, reconnectEpoch)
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
            (peer.online && (!peer.workbench || items[host]?.settled?.sessions === 'ready'))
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
  // Retained catalogs remain browsable after writes become unavailable.
  const canMutateHost = useCallback((id?: string | null) => {
    if (!daemonIdentity || layoutStorageKey(conn) !== daemonIdentity ||
        layoutStorageKey(sharedProtocolClient.getConnectionSnapshot()) !== daemonIdentity) return false
    const h = resourceHost(id)
    if (!h) return true
    const peer = nodes.status?.peers.find((p) => p.nodeId === h)
    if (!peer || peer.workbench === false) return false
    return peer.linkState ? peer.linkState === 'connected' && !peer.paused : network.hosts.some((x) => x.id === h)
  }, [conn, daemonIdentity, nodes.status, network.hosts])
  const hasConfiguredPeers = network.peerHosts.length > 0
  const resourceLabel = hasConfiguredPeers ? hostLabel : undefined
  const resourceHostBadge = hasConfiguredPeers ? hostBadge : undefined
  const retrySync = useRef<(() => void) | null>(null)
  const [syncFailed, setSyncFailed] = useState(false)
  const cancelPendingSessionRef = useRef<
    (matchSessionId?: string, notifyReason?: OpenSessionUnavailableReason) => void
  >(() => {})
  const { focusMode, toggleFocus, sessionsOpen, overlaySessions, setSessionsOpen, showSessions, toggleSessions } = useShellLayout()
  const [settings, openSettings] = useState<SettingsLocation | null>(null)
  const botLink = botHomeLink(settings)
  const settingsOpen = !!settings && !botLink
  const settingsLeave = useRef<((resume?: () => void) => boolean) | null>(null)
  const subpageLeave = useRef<SubpageLeave | null>(null)
  const [pageSidebarHeader, setPageSidebarHeader] = useState<HTMLDivElement | null>(null)
  const [pageSidebarBody, setPageSidebarBody] = useState<HTMLDivElement | null>(null)
  const [creationPane, setCreationPane] = useState<HTMLDivElement | null>(null)
  const [pageTopbarTitle, setPageTopbarTitle] = useState<HTMLDivElement | null>(null)
  const [pageTopbarActions, setPageTopbarActions] = useState<HTMLDivElement | null>(null)
  const pickerMemory = useMemo(() => new Map<string, PickerState>(), [connectionKey])
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Modal & ActionSurface UI state
  const [settingsDirty, setSettingsDirty] = useState(false)
  const navModeRef = useRef<'replace' | 'push' | 'pop'>('replace')
  const lastSyncedHashRef = useRef<string>('')
  const markPushNavigation = useCallback(() => {
    navModeRef.current = 'push'
  }, [])
  // A drawer can hand off its history entry to settings. A drawer
  // opened inside settings gets its own entry above the unsaved-change guard.
  const drawerOpen = overlaySessions && sessionsOpen
  useOverlayHistory(settingsOpen || drawerOpen, () => {
    if (settingsOpen) return settingsLeave.current?.() ?? false
    setSessionsOpen(false)
    return true
  })
  useOverlayHistory(settingsOpen && drawerOpen, () => {
    setSessionsOpen(false)
    return true
  })
  useEffect(() => {
    if (!settingsOpen || drawerOpen) return
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
          document.querySelector('[role="dialog"], [role="alertdialog"], v-popup[open]')) return
      settingsLeave.current?.()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [settingsOpen, drawerOpen])
  const defaults = useDefaults(daemonIdentity, '', reconnectEpoch)
  const rows = defaults.data?.rows
  const [showWsModal, setShowWsModal] = useState(false)
  const [promotion, setPromotion] = useState<SessionRecord | null>(null)
  const [workspaceToRemove, setWorkspaceToRemove] = useState<WorkspaceInfo | null>(null)
  const [pageAttention, setPageAttention] = useState<number>()
  const [activePage, setActivePage] = useState<PagePlugin | null>(null)
  useLayoutEffect(() => setPageAttention(undefined), [activePage, connectionKey])
  const pageHistory = usePageHistory(connectionKey, activePage)
  const pageSession = pageHistory.frame?.selection.sessionId
  const [sessionLeading, setSessionLeading] = useState<HTMLDivElement | null>(null)
  const [pageRequest, requestPage] = useState<{ id: string; host?: string }>()
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const [bulkFailure, setBulkFailure] = useState(0)
  const [batchBusy, setBatchBusy] = useState(false)
  const [hostModules, setHostModules] = useState<HostBusinessModules>(
    window.__harborSession ? { task: false, bot: false } : DEFAULT_HOST_BUSINESS_MODULES
  )
  const hostModulesSeqRef = useRef(0)

  const [modulesResolved, setModulesResolved] = useState(false)
  const botAvailable = useRef(hostModules.bot)
  const applyModules = useCallback((modules: HostBusinessModules) => {
    if (botAvailable.current !== modules.bot) {
      botAvailable.current = modules.bot
      if (modules.bot) void useBotsStore.getState().loadBots()
      else useBotsStore.getState().reset()
    }
    setHostModules(modules)
    setModulesResolved(true)
  }, [])
  const refreshLocalHostModules = useCallback(async () => {
    if (sharedProtocolClient.getConnectionSnapshot().state !== 'connected') return
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const seq = ++hostModulesSeqRef.current
    const res = await sharedProtocolClient.call<PluginStatus[]>(RPC_METHOD.DAEMON_PLUGINS, {
      action: 'status',
      businessVersion: 1
    })
    if (seq !== hostModulesSeqRef.current || connection !== sharedProtocolClient.getConnectionSnapshot()) return
    if (res.ok) {
      applyModules(projectHostBusinessModules(res.value))
    } else if (window.__harborSession) {
      applyModules({ task: false, bot: false })
    } else {
      setModulesResolved(true)
    }
  }, [applyModules])

  useEffect(() => subscribeLocalHostModules(modules => {
    hostModulesSeqRef.current++
    applyModules(modules)
  }), [applyModules])

  // Store selectors
  const localWorkspaces = useWorkspacesStore((s) => s.workspaces)
  const workspaces = useMemo(() =>
    [...localWorkspaces, ...network.workspaces].filter(ws => ws.workspaceId !== BOT_INTERNAL_WORKSPACE_ID),
    [localWorkspaces, network.workspaces])
  const activeWorkspaceId = useWorkspacesStore((s) => s.activeWorkspaceId)
  const workspaceError = useWorkspacesStore((s) => s.error)
  const clearWorkspaceError = useWorkspacesStore((s) => s.clearError)
  const setActiveWorkspace = useWorkspacesStore((s) => s.setActiveWorkspace)
  const removeWorkspace = useWorkspacesStore((s) => s.removeWorkspace)

  const sessions = useTerminalsStore((s) => s.sessions)
  const terminalError = useTerminalsStore((s) => s.error)
  const clearTerminalError = useTerminalsStore((s) => s.clearError)
  const manageSession = useTerminalsStore((s) => s.manageSession)

  const catalog = useAgentsStore((s) => s.catalog)

  const loadingBots = useBotsStore((s) => s.loadingBots)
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
    let identityRetryUntil = 0
    let disposed = false
    const clearTransientShellUi = () => {
      setSyncFailed(false)
      cancelPendingSessionRef.current(undefined, 'host_not_ready')
      requestPage(undefined)
      setActivePage(null)
      setDetailsId(null)
      setBulkFailure(0)
    }
    const unsubConn = sharedProtocolClient.onConnectionState((snapshot) => {
      retrySync.current = null
      setSyncFailed(false)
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
      const identity = layoutStorageKey(snapshot)
      if (!identity) {
        useTerminalsStore.getState().clearAllWritable()
        retrySync.current = () => {
          if (disposed || snapshot !== sharedProtocolClient.getConnectionSnapshot() || Date.now() < identityRetryUntil) return
          identityRetryUntil = Date.now() + RECONNECT_TRIGGER_COOLDOWN_MS
          retrySync.current = null
          void sharedProtocolClient.connect({ manual: true, reconnecting: true })
        }
        setSyncFailed(true)
        return
      }
      identityRetryUntil = 0
      const switchedDaemon = Boolean(currentIdentity && currentIdentity !== identity)
      if (switchedDaemon) {
        clientDiagnostics.reset()
        useAgentsStore.getState().reset()
        useTerminalsStore.getState().reset()
        useWorkspacesStore.getState().reset()
        useBotsStore.getState().reset()
        hostModulesSeqRef.current += 1
        setModulesResolved(false)
        botAvailable.current = !window.__harborSession
        setHostModules(window.__harborSession ? { task: false, bot: false } : DEFAULT_HOST_BUSINESS_MODULES)
        setDaemonIdentity('')
        setSessionServerInfo(null)
        clearTransientShellUi()
        openSettings(null)
        setWorkspaceToRemove(null)
      }
      currentIdentity = identity
      const synchronize = () => {
        if (disposed || snapshot !== sharedProtocolClient.getConnectionSnapshot()) return
        retrySync.current = null
        setSyncFailed(false)
        void Promise.all([
          useWorkspacesStore.getState().loadWorkspaces(),
          useTerminalsStore.getState().loadSessions()
        ]).then((results) => {
          if (disposed || snapshot !== sharedProtocolClient.getConnectionSnapshot()) return
          if (!results.every(Boolean)) {
            retrySync.current = synchronize
            setSyncFailed(true)
            return
          }
          reconcileAgentSessions()
          useAgentsStore.getState().setHistoryConnected(true)
          setSessionServerInfo(snapshot.serverInfo)
          setDaemonIdentity(identity)
          setReconnectEpoch((n) => n + 1)
        })
      }
      if (botAvailable.current) void useBotsStore.getState().loadBots()
      synchronize()
      void useAgentsStore.getState().loadCatalog()
      void useAgentsStore.getState().loadPlugins()
      void refreshLocalHostModules()
    })

    let localPluginRefreshTimer: ReturnType<typeof setTimeout> | null = null
    const peerPluginRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>()

    const scheduleLocalCatalogAndModulesRefresh = () => {
      if (localPluginRefreshTimer !== null) return
      localPluginRefreshTimer = setTimeout(() => {
        localPluginRefreshTimer = null
        if (disposed || sharedProtocolClient.getConnectionSnapshot().state !== 'connected') return
        void useAgentsStore.getState().loadCatalog()
        void useAgentsStore.getState().loadPlugins()
        void refreshLocalHostModules()
      }, 100)
    }

    const schedulePeerPluginRefresh = (peerHost: string) => {
      if (!peerHost || peerPluginRefreshTimers.has(peerHost)) return
      const timer = setTimeout(() => {
        peerPluginRefreshTimers.delete(peerHost)
        if (disposed || sharedProtocolClient.getConnectionSnapshot().state !== 'connected') return
        const store = useAgentsStore.getState()
        if (store.pluginsByHost[peerHost]) {
          void store.loadPlugins(peerHost)
        }
      }, 150)
      peerPluginRefreshTimers.set(peerHost, timer)
    }

    const unsubEvents = sharedProtocolClient.onServerEvent((event) => {
      if (event.kind === 'workspace') {
        useWorkspacesStore.getState().applyWorkspaceEvent(event.payload)
      } else if (event.kind === 'bot') {
        useBotsStore.getState().applyBotEvent(event.payload)
      } else if (event.kind === 'settings') {
        scheduleLocalCatalogAndModulesRefresh()
      } else if (event.kind === 'node') {
        const peerHost = event.payload.host
        const topic = event.payload.topic
        if (!peerHost && (!topic || topic === 'catalog')) {
          scheduleLocalCatalogAndModulesRefresh()
        } else if (peerHost && (!topic || topic === 'catalog' || topic === 'settings')) {
          schedulePeerPluginRefresh(peerHost)
        }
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
      if (event.key !== grantKey || !event.newValue || !sharedProtocolClient.getConnectionSnapshot().needsLaunch) return
      deferredStart.current = !foreground()
      if (!deferredStart.current) void sharedProtocolClient.connect()
    }
    if (grantKey) window.addEventListener('storage', renew)
    deferredStart.current = !remote && !foreground()
    if (!remote && !deferredStart.current) void sharedProtocolClient.connect()

    return () => {
      if (grantKey) window.removeEventListener('storage', renew)
      disposed = true
      hostModulesSeqRef.current++
      if (localPluginRefreshTimer !== null) {
        clearTimeout(localPluginRefreshTimer)
        localPluginRefreshTimer = null
      }
      for (const timer of peerPluginRefreshTimers.values()) {
        clearTimeout(timer)
      }
      peerPluginRefreshTimers.clear()
      useAgentsStore.getState().setHistoryConnected(false)
      retrySync.current = null
      unsubConn()
      unsubEvents()
      unsubPty()
    }
  }, [remote, refreshLocalHostModules])

  const settingsHost = resourceHost(activeBotId || activeWorkspaceId)
  const remoteDefaults = useDefaults(settingsHost && daemonIdentity, settingsHost, reconnectEpoch)
  const projectDrafts = useMemo(() => new Map<string, DefaultsRow>(), [daemonIdentity])
  const projectDefaults = settingsHost ? remoteDefaults : defaults
  const discoverProjectModels = useCallback(
    (kind: string, signal: AbortSignal) => settingsApi.discoverModels(settingsHost, kind, signal),
    [settingsHost]
  )
  const writableHosts = useMemo(() => network.hosts.filter(host => {
    const peer = nodes.status?.peers.find(p => p.nodeId === host.id)
    return Boolean(peer && peer.workbench !== false && !peer.paused)
  }).map((host, _, available) => {
    const duplicate = host.name === localName || available.some(other => other.id !== host.id && other.name === host.name)
    return duplicate ? { ...host, name: host.name + ' · ' + host.id.slice(0, 12) } : host
  }), [network.hosts, nodes.status, localName])
  const hostField = (
    <Field label={t('botModal.hostLabel')}>
      <v-select className="hb-select hb-select--default"
        aria-label={t('botModal.hostLabel')}
        value={creationHost || 'local'}
        onchange={({ detail: { value: v } }) => setCreationHost(v === 'local' ? '' : v)}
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
  const defaultCreation = writableHosts.some(host => host.id === nodes.preferred) ? nodes.preferred : ''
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
  const registered = useMemo(
    () => new Map(workspaces.map((ws) => [ws.workspaceId, ws])),
    [workspaces]
  )
  const temporary = useMemo(() => temporaryProjects(projectSessions, registered, t('projectModal.noProject')),
    [projectSessions, registered, t])
  const temporaryGroups = [...new Set([...temporary.keys()].map(temporaryGroup))]
  const workspacesById = useMemo(() => new Map([...temporary, ...registered]), [temporary, registered])
  const activeTemporary = !!activeWorkspaceId && temporary.has(activeWorkspaceId)
  const activeWorkspace = activeWorkspaceId ? workspacesById.get(activeWorkspaceId) : undefined

  const { workersByParentSessionId, orphanParentByWorkerId } = useMemo(() => {
    const byParent = new Map<string, SessionRecord[]>()
    const orphanParent = new Map<string, string>()

    for (const s of sessions) {
      if (s.management === 'archived' || s.sideOfSessionId) continue
      const orig = delegationOrigin(s, localNodeId)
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
      if (temporary.has(workspaceId) && !isTemporaryOrigin(session)) continue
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
  }, [sessions, workspaces, workspacesById, temporary, botsBySession, botsById, activeBotId, localNodeId, t])

  const configuredPlugins = useMemo(() => {
    const filtered = plugins.filter((plugin) => {
      if (plugin.id === 'harbor.tasks' && !hostModules.task) return false
      if (plugin.id === 'harbor.bot' && !hostModules.bot) return false
      return true
    })
    const manifest = filtered.some(plugin => plugin.id === workbenchPlugin.id)
      ? filtered : [workbenchPlugin, ...filtered]
    return manifest.map(bindFeature).map<ShellPlugin>(plugin =>
      plugin.id === settingsPlugin.id ? {
        ...plugin,
        allowedCallers: { 'settings.open': manifest.filter(p => p.settings?.length).map(p => p.id) },
        handlers: { 'settings.open': input => {
          openSettings(input)
          return { instanceId: settingsPlugin.id }
        } }
      } : plugin)
  }, [plugins, hostModules.task, hostModules.bot])
  const pendingTotal = useMemo(
    () => computeTotalAttentionCount(sessions, localNodeId),
    [sessions, localNodeId]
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
    const route = parseRouteHash(window.location.hash)
    const needsBot = route?.kind === 'bot' || (!route && navigation.scope?.startsWith('bot:'))
    const needsModules = needsBot || (route?.kind === 'plugin' ? route.pluginId : navigation.page) === 'harbor.tasks'
    return { navigation, hosts, needsBot, needsModules }
  }, [layoutKey, connectionKey])
  // Layout restoration prunes unknown resources. Wait for the saved peers' first catalog,
  // including publication of their sessions into the combined session store.
  const waitingForPeers =
    !nodes.error && saved && [...saved.hosts].some(host => !nodes.status ||
      (network.hosts.some(h => h.id === host) && (!network.items[host]?.settled?.sessions ||
        !network.items[host]?.settled?.workspaces || !network.items[host]?.settled?.bots ||
        network.items[host]?.catalog?.sessions.some(s => !sessionsById.has(s.sessionId)))))
  // Restore Bot navigation only after its directory settles. Project startup
  // must remain independent of slow or unavailable optional plugins.
  const waiting = restored !== connectionKey && (waitingForPeers ||
    (saved?.needsModules && !modulesResolved) || (saved?.needsBot && loadingBots))
  const pageExplorer = activePage?.feature?.kind === 'sessions' ? activePage.feature : undefined
  const activeScopeLabel = settingsOpen ? t('settings.title') : activePage
    ? t(pageExplorer?.label ?? activePage.label)
    : activeBotId
      ? botsById.get(activeBotId)?.name
      : activeWorkspace?.name
  const mobileNavTrigger = (
    <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-mobile-nav-trigger"
      size="sm"
      aria-expanded={String(sessionsOpen)}
      aria-controls="hb-workspace-sidebar"
      aria-label={activeScopeLabel ? `${t('tools.name')} · ${activeScopeLabel}` : t('tools.name')}
      title={activeScopeLabel ?? t('tools.name')}
      onClick={() => setSessionsOpen(!sessionsOpen)}
    >
      <MenuIcon size={16} aria-hidden />
      <span>{activeScopeLabel ?? t('nav.allScopes')}</span>
    </v-button>
  )
  const focusLabel = t(focusMode ? 'tools.restore' : 'tools.focus')
  const desktopNavTrigger = (
    <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" aria-label={focusLabel} title={focusLabel}
      aria-pressed={String(focusMode)} onClick={toggleFocus}>
      <SidebarIcon size={16} aria-hidden />
    </v-button>
  )
  const pageTarget = pageSession ? sessionsById.get(pageSession) : undefined
  const presenting = !!pageTarget && pageTarget.management !== 'archived' &&
    pageTarget.dispatchStatus !== 'uncertain' && resources.some(r => r.sessionId === pageSession)
  const tools = useWorkbench(configuredPlugins, {
    hidden: settingsOpen || (!!activePage && !presenting),
    onOpenView: () => setActivePage(null),
    diagnostics: clientDiagnostics,
    resources,
    tabScope: activeBotId ? botScope(activeBotId) : activeWorkspace ? projectScope(activeWorkspace.workspaceId) : undefined,
    tabLeading: presenting ? <>
      {overlaySessions ? mobileNavTrigger : desktopNavTrigger}
      <div ref={setSessionLeading} />
    </> : overlaySessions
      ? (connectionKey ? mobileNavTrigger : null)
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
        <v-button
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
        </v-button>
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
    () => configuredPlugins.filter(plugin => tools.activePlugins.includes(plugin)),
    [configuredPlugins, tools.activePlugins]
  )
  const features: SessionFeature[] = activeShellPlugins.flatMap(plugin =>
    plugin.feature?.kind === 'sessions' ? [plugin.feature] : [])
  features.sort((a, b) => a.order - b.order)
  const botEnabled = activeShellPlugins.some(plugin => plugin.id === 'harbor.bot')
  useLayoutEffect(() => {
    if (!botEnabled && activeBotId) {
      setActiveBot(null)
    }
  }, [botEnabled, activeBotId, setActiveBot])

  const sessionMirrors = useSessionMirrors()
  const taskAssignees = useMemo(
    () =>
      bots.filter(b => resourceHost(b.botId) ? !isHostOffline(b.botId) : botEnabled)
        .map((b) => ({ id: b.botId, name: b.name, host: resourceHost(b.botId), icon: b.icon, agentKind: b.agentKind })),
    [bots, botEnabled, isHostOffline]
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
  const resolveTaskSessionMirror = useCallback(
    (sessionId: string): TaskSessionMirror | undefined => {
      const session = sessionsById.get(sessionId)
      const live = sessionMirrors.get(sessionId)
      if (!session && !live) return undefined
      const pendingApprovals =
        session?.execution?.pendingApprovalCount ??
        session?.pendingApprovalCount ??
        live?.pending ??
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
      const preview = live?.preview
      return preview ? { state, preview } : { state }
    },
    [sessionsById, sessionMirrors]
  )

  const pageSessions = useMemo(() => {
    return sessions
      .filter((s) => !s.sideOfSessionId)
      .flatMap((s) => {
        const kind: 'project' | 'bot' | 'worker' | 'terminal' =
          s.sessionKind === 'terminal'
            ? 'terminal'
            : s.createdByBotId || s.createdBySessionId || s.delegatedFrom
              ? 'worker'
              : s.botId
                ? 'bot'
                : 'project'
        if (!botEnabled && !resourceHost(s.sessionId) && (kind === 'bot' || kind === 'worker')) return []
        const botId = s.botId ?? s.createdByBotId
        const wsName =
          s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID
            ? registered.get(s.workspaceId)?.name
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
            archived: s.management === 'archived',
            ...(botId ? { bot: { id: botId, name: bName ?? botId } } : {}),
            ...(wsName ? { project: { id: s.workspaceId, name: wsName } } : {}),
            ...(s.agentKind ? { agentKind: s.agentKind } : {}),
            updatedAtMs: s.updatedAtMs ?? s.createdAtMs ?? 0,
            mirror,
            acceptsTaskDelivery: acceptsTaskDelivery(s),
            ...(dormant ? { dormant: true } : {}),
            ...(parentSessionId ? { parentSessionId } : {})
          }
        ]
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  }, [
    sessions,
    registered,
    botsById,
    botEnabled,
    resolveTaskSessionMirror,
    localNodeId,
    orphanParentByWorkerId
  ])

  const pageOrder = (plugin: PagePlugin) => plugin.feature?.kind === 'collection' ? plugin.feature.order : 0
  const pages = activeShellPlugins.filter((plugin): plugin is PagePlugin => !!plugin.page)
    .sort((a, b) => pageOrder(a) - pageOrder(b))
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
    if (settings && botHomeLink(settings)) {
      openSettings(settings)
      appliedHash = true
    } else if (hashRoute?.kind === 'plugin') {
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
      navigate({ scope: botScope(hashRoute.botId), priority: preferred })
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
      navigate({ scope: projectScope(hashRoute.workspaceId), priority: preferred })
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
    const nextUrl = (window.location.protocol === 'about:' ? 'about:srcdoc' :
      window.location.pathname + window.location.search) + nextHash
    if (mode === 'push') {
      if (claimOverlayFrameForNavigation()) {
        window.history.replaceState({ hbRoute: nextHash }, '', nextUrl)
      } else {
        window.history.pushState({ hbRoute: nextHash }, '', nextUrl)
      }
    } else if (!hasActiveOverlays()) {
      window.history.replaceState({ hbRoute: nextHash }, '', nextUrl)
    }
    window.__harborSession?.syncTab?.()
  }, [connectionKey, restored, currentRoute])

  const overlaySessionsRef = useRef(overlaySessions)
  overlaySessionsRef.current = overlaySessions

  const scope = activeBotId ? botScope(activeBotId) : activeWorkspaceId ? projectScope(activeWorkspaceId) : undefined
  const explorer = useExplorerState(connectionKey, activePage?.id, scope)
  const sessionNav = useSessionNavigation({
    connectionKey,
    waiting: Boolean(waiting),
    resources,
    sessionsById,
    botsBySession,
    activeBotId,
    localNodeId,
    isHostOffline,
    sessionCatalogState: id => {
      const host = resourceHost(id)
      return host ? network.items[host]?.settled?.sessions ?? 'loading' : 'ready'
    },
    openWorkbenchSession: tools.openSessionOutcome,
    pageHistoryOpen: pageHistory.open,
    onMarkPushNavigation: markPushNavigation,
    onSetActivePageNull: () => setActivePage(null),
    onSetActiveBot: setActiveBot,
    onSetActiveWorkspace: setActiveWorkspace,
    onInspectSession: setDetailsId,
    onSessionOpenedInWorkspace: () => {
      explorer.align()
      if (overlaySessionsRef.current) setSessionsOpen(false)
    },
    onPageNavigated: (replace) => {
      if (!replace) explorer.align()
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
      explorer.align()
      navModeRef.current = 'pop'
      lastSyncedHashRef.current = window.location.hash
      window.__harborSession?.syncTab?.()
      if (target.kind === 'plugin') {
        const page = pages.find(p => p.id === target.pluginId)
        if (page) {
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
    if (typeof window === 'undefined') return
    return installVitePreloadErrorRecovery(window)
  }, [])
  useUnloadProtection(shouldWarnBeforeUnload)

  const activeFocusedSession = tools.focusedResource?.sessionId
    ? sessionsById.get(tools.focusedResource.sessionId)
    : undefined
  const hostName = nodes.status?.name
  useEffect(() => {
    if (typeof document === 'undefined') return
    document.title = buildDocumentTitle({
      pendingCount: pendingTotal,
      hostName,
      locale
    })
    window.__harborSession?.syncTab?.()
  }, [pendingTotal, hostName, locale])

  useLayoutEffect(() => {
    if (layoutKey && restored === connectionKey) {
      saveNavigation(layoutKey, {page:activePage?.id, scope, settings:settings ?? undefined})
    }
  }, [layoutKey, restored, connectionKey, activePage, scope, settings])

  const activeResource = (feature: SessionFeature) => {
    const id = activePage ? undefined : feature.activeResource(scope, activeFocusedSession)
    return feature.root === 'project' && id && temporary.has(id) ? temporaryGroup(id) : id
  }
  const browsing = features.find(feature => feature.root === explorer.browse)
    ?? (activePage ? pageExplorer
      : features.find(feature => activeResource(feature) !== undefined)
      ?? features.find(feature => feature.fallback) ?? features[0])

  // Reveal a newly opened session without coupling home-page selection to disclosure.
  const focusedFeature = !activePage && activeFocusedSession
    ? features.find(feature => activeResource(feature) !== undefined) : undefined
  const focusedBranch = focusedFeature && focusedFeature.root + ':' + activeResource(focusedFeature)
  useLayoutEffect(() => {
    if (focusedBranch) explorer.expand(focusedBranch, true)
  }, [focusedBranch, activeFocusedSession?.sessionId, connectionKey, explorer.reveal])

  // Load each visible peer's adapters once. The store scopes requests by host,
  // connection and generation, so a late response cannot replace another host.
  const peerProjects = browsing?.loadPeerAgents && sessionsOpen && connectionKey
    ? JSON.stringify([...new Set(workspaces.map(ws => resourceHost(ws.workspaceId))
      .filter(host => host && canMutateHost(host)))].sort())
    : ''
  useEffect(() => {
    if (!peerProjects) return
    for (const host of JSON.parse(peerProjects) as string[]) {
      const state = useAgentsStore.getState()
      if (!state.pluginsByHost[host]?.loading) void state.loadPlugins(host)
    }
  }, [connectionKey, peerProjects, reconnectEpoch])

  // Resolve session deep links after Worker tabs have been assigned to their new scope.
  const [destination, navigate] = useState<{scope: string; priority?: string}>()
  useLayoutEffect(() => {
    if (!destination) return
    if (destination.scope === scope && connectionKey) {
      if (destination.priority) tools.selectScope(scope, undefined, destination.priority)
      else tools.showScopeHome(scope)
    }
    navigate(undefined)
  }, [destination, scope, connectionKey, tools.selectScope, tools.showScopeHome])

  // Restoring a tab or following a link also selects its owner in the sidebar.
  const focusedScope = tools.focusedResource?.tabScope
  useLayoutEffect(() => {
    if (!connectionKey || restored !== connectionKey || !focusedScope || destination || pendingSession || activePage) return
    if (focusedScope.startsWith('bot:')) setActiveBot(focusedScope.slice(4))
    else {
      setActiveBot(null)
      setActiveWorkspace(focusedScope.slice('project:'.length))
    }
  }, [connectionKey, restored, focusedScope, destination, pendingSession, setActiveBot, setActiveWorkspace, activePage])

  const handleOpenProjectModal = () => {
    clearWorkspaceError()
    setCreationHost(defaultCreation)
    setShowWsModal(true)
  }

  const creatingBotPage = useBotsStore(s => s.createModalOpen) && botEnabled
  useEffect(() => {
    if (creatingBotPage && overlaySessions) setSessionsOpen(false)
  }, [creatingBotPage, overlaySessions, setSessionsOpen])

  const handleOpenCreateBotModal = () => {
    useBotsStore.getState().openCreateModal()
  }

  const showPage = (plugin: PagePlugin, id?: string, host?: string, keepDrawer = false) => {
    cancelPendingSession()
    markPushNavigation()
    // Clear the previous explorer and select the page in the same render as closing settings.
    explorer.setBrowse(undefined)
    if (plugin !== activePage) pageHistory.reset()
    setActivePage(plugin)
    requestPage(id === undefined ? undefined : { id, host })
    if (window.innerWidth <= 960 && !keepDrawer) {
      setSessionsOpen(false)
    } else if (!sessionsOpen) {
      showSessions()
    }
  }

  const handleSelectBot = (botId: string) => {
    cancelPendingSession()
    markPushNavigation()
    setActivePage(null)
    explorer.align()
    setActiveBot(botId)
    tools.showScopeHome(botScope(botId))
    if (overlaySessions) setSessionsOpen(false)
  }

  const handleSelectWorkspace = (workspaceId: string) => {
    cancelPendingSession()
    markPushNavigation()
    setActivePage(null)
    setActiveBot(null)
    explorer.align()
    setActiveWorkspace(workspaceId)
    tools.showScopeHome(projectScope(workspaceId))
    if (overlaySessions) setSessionsOpen(false)
  }

  const linkTarget = botLink?.target ?? activeBotId
  useLayoutEffect(() => {
    if (!botLink || !connectionKey || restored !== connectionKey) return
    if (!botEnabled || !linkTarget || !botsById.has(linkTarget)) {
      openSettings(null)
      return
    }
    if (activePage || activeBotId !== linkTarget || tools.hasSelection) handleSelectBot(linkTarget)
    if (!canMutateHost(linkTarget)) openSettings(null)
  }, [settings, connectionKey, restored, botEnabled, linkTarget, botsById, activePage, activeBotId, tools.hasSelection])

  const handleOpenImportExternal = (target = activeWorkspaceId) => {
    if (!target || !registered.has(target) || !connectionKey || !canMutateHost(target)) return
    useAgentsStore.getState().openExternalImport(target)
  }

  const commands = useSessionCommands({
    connectionKey, activeWorkspaceId, botsById, workspacesById: registered, supports: tools.supports,
    canMutateHost, isHostOffline, settingsHost, remoteDefaults, catalog, rows, requestOpenSession,
    targetKey: JSON.stringify([scope, activePage?.id, tools.focusedSessionId, pageHistory.frame?.view])
  })
  const { handleCreateTaskSession, handleNewProjectChat, handleNewBotChat,
    handleNewTerminal } = commands
  const handleAgentCreated = (session: SessionRecord) => {
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session })
    commands.open(session.sessionId)
  }

  const handleSelectSession = useCallback(
    (sessionId: string): OpenSessionOutcome =>
      requestOpenSession(sessionId, { mode: 'workspace', waitIfPending: false }),
    [requestOpenSession]
  )

  const activeBot = activeBotId ? botsById.get(activeBotId) : undefined
  const sessionOrder = useSidebarOrder('session')
  const showingSession = !settingsOpen && presenting && tools.focusedResource?.sessionId === pageSession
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
    active: settingsOpen || Boolean(activePage),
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

  const pluginFooterWidgets = useMemo(
    () =>
      activeShellPlugins
        .flatMap(plugin => plugin.chromeWidgets ?? [])
        .filter(widget => widget.purpose === 'global')
        .sort((a, b) => a.order - b.order),
    [activeShellPlugins]
  )
  const pluginTopbarWidgets = useMemo(
    () =>
      activeShellPlugins
        .flatMap(plugin => plugin.chromeWidgets ?? [])
        .filter(widget => widget.purpose === 'connection')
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

  const renderPageEntry = (plugin: PagePlugin) => {
    const Entry = plugin.page.Entry
    return (
      <Entry
        key={connectionKey + plugin.id}
        compact
        activeHost={activeQuotaHost}
        attentionCount={activePage === plugin ? pageAttention : undefined}
        hosts={network.peerHosts}
        active={!settingsOpen && !browsing && activePage === plugin}
        onSelect={() => {
          if (!settingsOpen && !browsing && overlaySessions && activePage === plugin) {
            setSessionsOpen(false)
            return
          }
          showPage(plugin, undefined, undefined, overlaySessions)
        }}
      />
    )
  }

  const summaries = useMemo(() => explorerSummaries(sessions, localNodeId), [sessions, localNodeId])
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
      entries={activeShellPlugins.flatMap<RailEntry>(plugin => {
        const feature = plugin.feature
        if (feature?.kind === 'sessions') return [{
          ...summaries.get(feature.root),
          id: plugin.id,
          order: feature.order,
          label: t(feature.label),
          icon: feature.icon,
          active: !settingsOpen && browsing === feature,
          select: () => {
            explorer.setBrowse(feature.root)
            showSessions()
          }
        }]
        if (!plugin.page || plugin.page.placement === 'footer' || !connectionKey) return []
        return [{
          id: plugin.id,
          order: feature?.order ?? plugin.page.order,
          content: renderPageEntry(plugin as PagePlugin)
        }]
      })}
      extraFooterActions={<>
        {connectionKey && pages.filter(page => page.page.placement === 'footer').map(renderPageEntry)}
        {pluginFooterWidgets.map(widget => (
          <PluginBoundary key={widget.id} fallback={null}>
            {widget.render({
              compact: true,
              connected: localConnected,
              connectionKey,
              remote,
              localName,
              activeHost: activeQuotaHost,
              hosts: quotaHosts,
              settingsActive: settingsOpen,
              openSettings: location => {
                if (overlaySessions) setSessionsOpen(!!location.browse && !settingsOpen)
                if (!settingsOpen) openSettings(location)
              }
            })}
          </PluginBoundary>
        ))}
      </>}
    />
  )

  const runSessionBatch = async (ids: readonly string[], action: 'archive' | 'delete', reportInline = false) => {
    if (batchBusy) return
    setBatchBusy(true)
    setBulkFailure(0)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const failures: string[] = []
    try {
      for (const id of new Set(ids)) {
        if (sharedProtocolClient.getConnectionSnapshot() !== connection) return
        try {
          const result = await manageSession(id, action === 'delete' ? { action, confirm: true } : { action })
          if (sharedProtocolClient.getConnectionSnapshot() !== connection) return
          if (!result.ok) failures.push(id)
          else if (action === 'delete') removeTextDraft(id)
        } catch {
          failures.push(id)
        }
      }
      if (sharedProtocolClient.getConnectionSnapshot() !== connection) return
      if (!reportInline) setBulkFailure(failures.length)
      return failures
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

  const localWorkbench = typeof document !== 'undefined' && !!document.querySelector('meta[name="harbor-local"]')

  const [autoReconnecting, setAutoReconnecting] = useState(false)
  const budget = useRef(new RetryBudget())
  const [paused, setPaused] = useState(false)
  const pause = () => {
    lastReconnectTriggerAtRef.current = null
    setPaused(true)
    setAutoReconnecting(false)
  }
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
    if (remote || !mountedRef.current || deferredStart.current) return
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
    const remaining = budget.current.remaining()
    if (!remaining) return pause()
    setAutoReconnecting(true)
    if (!foreground()) {
      clearReconnectTimer()
      return
    }
    if (reconnectTimerRef.current !== null || reconnectInFlightRef.current) return
    const delayMs = Math.min(remaining, computeReconnectBackoffMs(reconnectAttemptRef.current))
    const timer = setTimeout(() => {
      if (reconnectTimerRef.current !== timer) return
      reconnectTimerRef.current = null
      if (!mountedRef.current || remote) return
      if (!foreground()) return
      const current = sharedProtocolClient.getConnectionSnapshot()
      if (
        current.state === 'connected' ||
        !sharedProtocolClient.getConfig().token ||
        isUnrecoverableConnectionError(current)
      ) {
        setAutoReconnecting(false)
        return
      }
      if (!budget.current.take()) return pause()
      const owner = budget.current
      reconnectInFlightRef.current = true
      void sharedProtocolClient.connect({ reconnecting: true }).then((res) => {
        if (budget.current !== owner) return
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
    reconnectTimerRef.current = timer
  }, [remote, clearReconnectTimer])

  const triggerImmediateReconnect = useCallback(
    (source: 'manual' | 'wake') => {
      if (remote || !mountedRef.current) return
      const snap = sharedProtocolClient.getConnectionSnapshot()
      if (snap.state === 'connected' || snap.revoked || snap.needsLaunch) return
      if (!sharedProtocolClient.getConfig().token) return
      if (reconnectInFlightRef.current || snap.state === 'connecting' ||
          snap.state === 'authenticating' || snap.state === 'reconnecting') return
      if (source === 'wake' && (!foreground() || isUnrecoverableConnectionError(snap))) return
      const now = Date.now()
      if (
        lastReconnectTriggerAtRef.current !== null &&
        now - lastReconnectTriggerAtRef.current < RECONNECT_TRIGGER_COOLDOWN_MS
      ) {
        return
      }
      if (source === 'wake') {
        if (!budget.current.take()) return pause()
      } else {
        budget.current.reset()
        setPaused(false)
      }
      lastReconnectTriggerAtRef.current = now
      reconnectAttemptRef.current = 0
      clearReconnectTimer()
      if (!isUnrecoverableConnectionError(snap)) {
        setAutoReconnecting(true)
      }
      // connect synchronously notifies manual listeners, invalidating the old owner.
      const attempt = sharedProtocolClient.connect({ reconnecting: true, manual: source === 'manual' })
      const owner = budget.current
      reconnectInFlightRef.current = true
      void attempt.then((res) => {
        if (owner !== budget.current) return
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
      setPaused(false)
      clearReconnectTimer()
      setAutoReconnecting(false)
      lastReconnectTriggerAtRef.current = null
      const stableTimer = setTimeout(() => {
        budget.current.reset()
        reconnectAttemptRef.current = 0
      }, RECONNECT_STABLE_RESET_MS)
      return () => clearTimeout(stableTimer)
    }
    if (!sharedProtocolClient.getConfig().token || isUnrecoverableConnectionError(conn)) {
      setPaused(false)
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
      deferredStart.current = false
      lastReconnectTriggerAtRef.current = Date.now()
      budget.current = new RetryBudget()
      reconnectInFlightRef.current = false
      setPaused(false)
      reconnectAttemptRef.current = 0
      clearReconnectTimer()
    })
  }, [remote, clearReconnectTimer])

  // Direct/local mode foreground wakeup: pause background timers when hidden,
  // reconnect immediately if already dropped, or probe lightly to catch silently dead sockets.
  useEffect(() => {
    if (remote) return
    let probing = false
    const hints = wakeGate(() => {
      const snap = sharedProtocolClient.getConnectionSnapshot()
      if (deferredStart.current) {
        deferredStart.current = false
        void sharedProtocolClient.connect()
        return
      }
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
    })
    const sleep = () => {
      hints.reset()
      lastReconnectTriggerAtRef.current = null
      clearReconnectTimer()
    }
    const wake = () => foreground() ? hints.wake() : sleep()
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    window.addEventListener('offline', sleep)
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('offline', sleep)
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
      botId: session.botId,
      createdByBotId: session.createdByBotId,
      botAgent: selectedBot?.agentKind,
      selected: session.agentKind ?? undefined,
      modelOptions: snapshot.modelOptions
    })
    const sideSessions = sessions
      .filter((s) => s.sideOfSessionId === sessionId && s.management !== 'archived')
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    const sideChatProps: Partial<ChatSessionPresentation> =
      session && !session.sideOfSessionId && !temporary.has(session.workspaceId)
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
                    ...(input.speed ? { speed: input.speed } : {}),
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
                  ...(input.speed ? { speed: input.speed } : {}),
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
      const ownChildWorkers = directComposerWorkers(sessionId, workersByParentSessionId, orphanParentByWorkerId)
      const parentId =
        resolveParentSessionId(session, localNodeId) ?? orphanParentByWorkerId.get(sessionId)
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
      }
    }

    if (!selectedBot) {
      const ws = session && workspacesById.get(session.workspaceId)
      return {
        ...sideChatProps,
        composerPerch,
        record: session,
        historyOffline: offline,
        hostOffline: !canMutateHost(sessionId),
        runDefaults: runDefaults || undefined,
        remoteCatalog: host ? (host === settingsHost ? remoteDefaults.catalog : undefined) : undefined,
        modelOptions: snapshot ? snapshot.modelOptions : undefined,
        sessionTitle: session?.title,
        onProjectStarted: ws && registered.has(ws.workspaceId) ? rememberProjectLaunch : undefined,
        workspaceName: ws && ws.name + (host ? ' · ' + hostLabel(sessionId) : ''),
        resolveLocalImageUrl: host || hubRemote ? undefined : resolveLocalImageUrl,
        loadLocalImageUrl: host || hubRemote ? undefined : loadLocalImageUrl,
        onContinueInterrupted: session?.createdByBotId ? () => setDetailsId(sessionId) : undefined,
        onLaunchAgent: ws && registered.has(ws.workspaceId) && canMutateHost(ws.workspaceId) ? () => { void handleNewProjectChat(ws.workspaceId) } : undefined,
      }
    }
    return {
      ...sideChatProps,
      composerPerch,
      record: session,
      historyOffline: offline,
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
  const inlineNavigation = Boolean(connectionKey)
  const brand = <SidebarBrand collapsed>{null}</SidebarBrand>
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
      reconnectPaused: paused,
      remote,
      connectionKey,
      localName,
      writableHosts,
      nodes,
      catalogItems: network.items
    })
  })
  useEffect(() => () => resetConnectionRuntime(), [])

  const renderTopbarActions = () =>
    pluginTopbarWidgets.length > 0 ? (
      <div className="hb-topbar__right">
        {pluginTopbarWidgets.map(widget => (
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
                openSettings(location)
              }
            })}
          </PluginBoundary>
        ))}
      </div>
    ) : null
  const botEmptyPlugin = activeShellPlugins.find((p) => p.renderBotEmptyState)
  const resolveSessionHostStatus = useCallback(
    (sessionId: string) => ({ hostOffline: !canMutateHost(sessionId) }),
    [canMutateHost]
  )
  function explorerContext(feature: SessionFeature): SessionExplorerContext {
    const activeId = activeResource(feature)
    const branch: ResourceBranch = {
      status: id => summaries.get(feature.root + ':' + id) ?? resourceSummary(sessions.filter(row => feature.resourceId(row) === id), localNodeId),
      wrap(id, name, row) {
        const key = feature.root + ':' + id
        const ungrouped = feature.root === 'project' && temporaryGroups.includes(id)
        const expanded = explorer.isExpanded(key)
        if (expanded && !pickerMemory.has(key)) pickerMemory.set(key, {})
        return <ResourceRow key={id} name={name} expanded={expanded}
          readOnly={conn.state === 'connected' && !isHostOffline(id) && !canMutateHost(id)}
          toggle={() => explorer.expand(key, !expanded)} row={row}>
          {expanded && <SessionBranch feature={ungrouped ? {
            ...feature, resourceId: s => temporary.has(s.workspaceId) && isTemporaryOrigin(s) ? temporaryGroup(s.workspaceId) : undefined
          } : feature} register={ungrouped ? setPromotion : undefined} id={id} name={name}
            sessions={sessions} sessionsById={sessionsById} workspacesById={workspacesById} botsById={botsById}
            workers={workersByParentSessionId} orphanParents={orphanParentByWorkerId}
            localNodeId={localNodeId} reveal={explorer.reveal} focusedId={activeId === id ? tools.focusedSessionId : undefined}
            hostLabel={hostLabel} canMutate={canMutateHost} supports={tools.supports}
            nowMs={nowMs} order={sessionOrder} memory={pickerMemory.get(key)!}
            busy={batchBusy} run={runSessionBatch} inspect={setDetailsId} requestOpenSession={requestOpenSession} />}
        </ResourceRow>
      }
    }
    return {
      branch, connectionKey, connected: localConnected, activeId,
      supportsPty: localConnected && feature.children.includes('pty') && tools.supports('pty'),
      supportsStructured: localConnected && feature.children.includes('structured') && tools.supports('structured'),
      hostLabel: resourceLabel, hostBadge: resourceHostBadge, canMutateHost,
      openSession: id => requestOpenSession(id, { mode: 'workspace', preferWorkspace: feature.delegation === 'separate' }),
      openSettings: location => {
        if (overlaySessions) setSessionsOpen(false)
        openSettings(location)
      }
    }
  }
  const directoryPage = browsing && pages.find(plugin => plugin.feature === browsing)
  const [resourceHeader, setResourceHeader] = useState<HTMLDivElement | null>(null)
  const navigationMemory = useMemo(() => new Map<string, number>(), [connectionKey])
  const resourceTree = !settingsOpen && browsing
  const sidebar = (
    <WorkspaceSidebar open={sessionsOpen && !focusMode} toggle={toggleSessions} overlay={overlaySessions}
      rail={overlaySessions ? scopeRail : undefined}
      name={settingsOpen ? t('settings.title') : browsing ? t(browsing.label) : activePage ? t(activePage.label) : ''}
      headerSlotRef={resourceTree ? setResourceHeader : setPageSidebarHeader}>
      {browsing && !settingsOpen ? <>
        <ProjectExplorerAdapter.Provider value={{
          workspaces, temporaryGroups, projectSessions, onAddProject: handleOpenProjectModal,
          onSelectProject: id => {
            if (!temporaryGroups.includes(id)) return handleSelectWorkspace(id)
            const key = 'project:' + id
            explorer.expand(key, !explorer.isExpanded(key))
          }, onRemoveProject: handleRequestRemoveWorkspace,
          onNewTerminal: handleNewTerminal, onNewProjectChat: handleNewProjectChat,
          onImportExternal: handleOpenImportExternal,
        }}>
          <BotExplorerAdapter.Provider value={{ bots, conversations, onSelectBot: handleSelectBot,
            onNewBotChat: id => { void handleNewBotChat(id) } }}>
            <PluginBoundary key={browsing.root} fallback={null}>
              <SessionBrowser feature={browsing} ctx={explorerContext(browsing)} render={(actions, content) => <>
                {resourceHeader && createPortal(actions, resourceHeader)}
                <ResourceExplorer memory={explorer.scroll} id={browsing.root}>{content}</ResourceExplorer>
              </>} />
            </PluginBoundary>
          </BotExplorerAdapter.Provider>
        </ProjectExplorerAdapter.Provider>
        {directoryPage && <directoryPage.page.Entry active={activePage === directoryPage} onSelect={() => showPage(directoryPage)} />}
      </> : <div className="hb-workspace-sidebar__page-body" ref={setPageSidebarBody} />}
    </WorkspaceSidebar>
  )
  return (
    <>
      <SubpageLeaveContext.Provider value={subpageLeave}>
      <div className="hb-shell">
        <header className="hb-topbar" inert={inlineNavigation} aria-hidden={inlineNavigation} data-folded={inlineNavigation}>
          {brand}{renderTopbarActions()}
        </header>
        <ShellBanners
          remote={remote}
          conn={effectiveConn}
          connectionKey={connectionKey}
          paused={paused}
          showReconnectNotice={showReconnectNotice}
          syncFailed={syncFailed}
          onRetrySync={() => retrySync.current?.()}
          terminalError={terminalError}
          bulkFailure={bulkFailure}
          onOpenConnection={openConnection}
          onReconnect={() => triggerImmediateReconnect('manual')}
          onClearTerminalError={clearTerminalError}
          onClearBulkFailure={() => setBulkFailure(0)}
        />

        {commands.failure && <Banner variant="danger" layout="strip" action={
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={commands.dismiss}>{t('common.dismiss')}</v-button>
        }>{commands.failure}</Banner>}
        <div className="hb-workspace-body" data-focus={focusMode} onClickCapture={event => {
          const guard = settingsLeave.current ?? subpageLeave.current
          if (!guard || !(event.target instanceof Element)) return
          const action = event.target.closest<HTMLElement>('button, v-button, a, [role="button"], [role="treeitem"]')
          if (!action?.closest('.hb-workspace-sidebar, .hb-scope-rail')) return
          if (settingsOpen && (!action.closest('.hb-scope-rail') || action.hasAttribute('data-settings-entry'))) return
          // Expanding groups, dismissing the drawer and opening menus keep the active page.
          if (action.matches('[aria-expanded], [aria-haspopup="menu"], .hb-sidebar__icon-trigger, [data-drawer-close]')) return
          if (guard(() => { if (action.isConnected) action.click() })) return
          event.preventDefault()
          event.stopPropagation()
          if (overlaySessions) setSessionsOpen(false)
        }}>
          {connectionKey && !overlaySessions && <aside className="hb-sidebar" data-compact="true" inert={focusMode} aria-hidden={focusMode}>{scopeRail}</aside>}
          <main className="hb-main" inert={!settingsOpen && (!connectionKey || !!waiting)} aria-busy={!!waiting}>
            <NavigationMemory.Provider value={navigationMemory}>
            <PageShellSlotsContext.Provider value={pageShellSlots}>
              <SessionHostStatusContext.Provider value={resolveSessionHostStatus}>
              <SessionPresentation.Provider value={presentation}>
                <div className="hb-session-area">
                  {(settingsOpen || connectionKey) && sidebar}
                  {creatingBotPage && <div className="hb-session-canvas" ref={setCreationPane} />}
                  <div className="hb-page-frame" hidden={!settingsOpen && (creatingBotPage || !activePage || showingSession)}>
                    <div className="hb-dock-bar hb-page-topbar" data-focused="true">
                      <div className="hb-dock-bar__leading">
                        {overlaySessions ? mobileNavTrigger : desktopNavTrigger}
                      </div>
                      <span className="hb-dock-bar__divider" aria-hidden="true" />
                      <div className="hb-dock-header" ref={setPageTopbarTitle} />
                      <div className="hb-dock-bar__right" ref={setPageTopbarActions} />
                    </div>
                    <div className="hb-page-frame__body">
                      {settingsOpen && <NodesContext.Provider value={nodes}><SettingsResources.Provider value={{bots, projects:workspaces, hostLabel, openSession: (sessionId) => {
                        const outcome = handleSelectSession(sessionId)
                        if (outcome.status === 'unavailable') return outcome
                        clearBotError()
                        setSettingsDirty(false)
                        openSettings(null)
                        return outcome
                      }}}><DefaultsContext.Provider value={defaults}><WorkbenchPluginActionsContext.Provider value={{ actions: tools.pluginActions, disabled: settingsDirty }}>
                        <settingsPlugin.Center leaveRef={settingsLeave} initial={settings} onLocation={openSettings} onDirtyChange={setSettingsDirty} sections={sections}
                          workbenchActions={tools.workbenchActions}
                          conn={effectiveConn}
                          sources={{
                            host: {
                              placeholder: 'prefs.targetHost',
                              current: '',
                              hideWhenSingle: !remote,
                              options: [{ value: '', label: localName }, ...writableHosts.map(h => ({ value: h.id, label: h.name }))]
                            }
                          }}
                          onClose={() => { clearBotError(); setSettingsDirty(false); openSettings(null) }} />
                      </WorkbenchPluginActionsContext.Provider></DefaultsContext.Provider></SettingsResources.Provider></NodesContext.Provider>}
                      {connectionKey && pages.map(plugin => <PluginPage key={connectionKey + plugin.id}
                        views={tools.objectViews}
                        onAttentionChange={setPageAttention}
                        plugin={plugin} storageKey={layoutKey ? layoutKey + "." + plugin.id : undefined} localName={localName} localNodeId={window.__harborSession?.nodeId || localHostId} hosts={network.peerHosts} defaultHost={nodes.preferred} activeHost={activeQuotaHost} active={!settingsOpen && activePage === plugin}
                        assignees={taskAssignees}
                        workspaces={taskWorkspaces}
                        sessions={pageSessions}
                        onOpenSession={handleSelectSession}
                        onCreateSession={handleCreateTaskSession}
                        onOpenSettings={(section, target) => openSettings({ section, target })}
                        resolveSessionMirror={resolveTaskSessionMirror}
                        request={activePage === plugin ? pageRequest : undefined} />)}
                    </div>
                  </div>
                  <div className="hb-session-canvas" hidden={settingsOpen || creatingBotPage || (!!activePage && !showingSession)}>
                    {tools.panel}
                    {!activePage && !tools.hasSelection && <>
                <div className="hb-session-area__empty">
                {activeBotId && botEmptyPlugin?.renderBotEmptyState ? (
                  <PluginBoundary fallback={null}>
                    <SettingsResources.Provider value={{ bots, projects: workspaces, hostLabel, openSession: handleSelectSession }}>
                      <DefaultsContext.Provider value={defaults}>
                        {botEmptyPlugin.renderBotEmptyState({
                          canEdit: canMutateHost(activeBotId),
                          initialEditor: linkTarget === activeBotId ? botLink?.editor : undefined,
                          onEditorOpened: () => openSettings(null),
                          bot: activeBot,
                          hostLabel: resourceLabel?.(activeBotId),
                          leading: overlaySessions ? mobileNavTrigger : desktopNavTrigger,
                          hideTitle: overlaySessions,
                          hostOffline: !canMutateHost(activeBotId),
                        })}
                      </DefaultsContext.Provider>
                    </SettingsResources.Provider>
                  </PluginBoundary>
                ) : (
                  <WorkspaceEmptyState
                    sidebarToggle={overlaySessions ? mobileNavTrigger : desktopNavTrigger}
                    hideTitle={overlaySessions}
                    hasWorkspaces={workspacesById.size > 0}
                    activeWorkspace={activeWorkspace}
                    projectDefaults={activeWorkspace && !activeTemporary && !activeBotId && canMutateHost(activeWorkspace.workspaceId) && <>
                      <h3>{t('project.defaults')}</h3>
                      <RunDefaultsForm
                        key={activeWorkspace.workspaceId}
                        scope="workspace"
                        rowTarget={activeWorkspace.workspaceId}
                        draftKey={activeWorkspace.workspaceId}
                        drafts={projectDrafts}
                        data={projectDefaults.data}
                        error={projectDefaults.error}
                        reload={projectDefaults.reload}
                        agents={(settingsHost ? remoteDefaults.catalog : catalog).filter(a => a.supportsStructured)}
                        onDiscoverModels={discoverProjectModels}
                        onSave={row => settingsApi.save(row, settingsHost)}
                      />
                    </>}
                    hostLabel={activeWorkspace && hostLabel(activeWorkspace.workspaceId)}
                    sessions={projectSessions}
                    onChangeIcon={activeWorkspace && !activeTemporary ? icon => {
                      const id = activeWorkspace.workspaceId
                      if (canMutateHost(id)) void useWorkspacesStore.getState().updateWorkspace(id, icon)
                    } : undefined}
                    hostOffline={!canMutateHost(activeWorkspace?.workspaceId)}
                    connected={localConnected}
                    hasConnectionKey={Boolean(connectionKey)}
                    onOpenProject={handleOpenProjectModal}
                    onCreateBot={botEnabled ? handleOpenCreateBotModal : undefined}
                  />
                )}
                </div>

              </>}
                  </div>
                </div>
              </SessionPresentation.Provider>
              </SessionHostStatusContext.Provider>
            </PageShellSlotsContext.Provider>
            </NavigationMemory.Provider>
          </main>
        </div>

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
              historyOffline={isHostOffline(inspected.sessionId)}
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

        {promotion && <RegisterSessionModal key={promotion.sessionId} session={promotion}
          host={hostLabel(promotion.sessionId)} onClose={() => setPromotion(null)}
          unavailable={!canMutateHost(promotion.sessionId) || sessionsById.get(promotion.sessionId)?.management !== 'active'} />}
        <AddProjectModal key={creationHost} host={creationHost} hostField={hostField}
          onTemporary={session => {
            setShowWsModal(false)
            handleAgentCreated(session)
          }}
          open={showWsModal}
          canBrowse={conn.state === 'connected'}
          unavailable={!localConnected || Boolean(creationHost && !writableHosts.some(h => h.id === creationHost))}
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
                creationPane,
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
                sessionBatchBusy: batchBusy,
                canMutateSession: canMutateHost,
                archiveConversations: ids => runSessionBatch(ids, 'archive', true),
                onBotSessionCreated: (_, session) => handleAgentCreated(session),
                onProjectSessionCreated: handleAgentCreated
              })}
            </PluginBoundary>
          ))}
        </DefaultsContext.Provider>
      </div>
      </SubpageLeaveContext.Provider>
    </>
  )
}
