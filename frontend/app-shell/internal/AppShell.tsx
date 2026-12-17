import { WorkspaceSearch } from './WorkspaceSearch.js'
import { readNavigation, saveNavigation } from './navigation.js'
import { NodesContext, useNodes } from './Nodes.js'
import { useNodeCatalog, NodeStatusMenu } from './NodeWorkbench.js'
import { LocalBrowser } from './LocalBrowser.js'
import { hostKey, resourceHost, resolveDefaults } from '@harbor/contracts'
import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useCallback, useEffect, useMemo, useLayoutEffect, useState, useTransition, type ReactNode } from 'react'
import {
  Button, Panel, Select, SearchIcon, ColumnResize, DropdownMenu, DiffIcon, SplitRightIcon, MaximizeIcon, MinimizeIcon, ChevronRightIcon,
  PlusIcon, SettingsIcon, BotIcon, FolderIcon, Popover,
  TooltipProvider,
  useI18n,
  type I18nKey
} from '../../design-system/index.js'
import type { AgentChatPaneProps } from '../../feature-agent-chat/index.js'
import {
  buildLocalImagePreviewUrl,
  clientDiagnostics,
  fetchLocalImageBlobUrl,
  isLanClient,
  workbenchGrantKey,
  sharedProtocolClient,
  type ConnectionSnapshot
} from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { dispatchPtyData, useTerminalsStore } from '../../state-terminals/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import {
  layoutStorageKey, loadLayout,
  useWorkbench,
  type Resource
} from '../../workbench/index.js'
import { PluginPage, type ShellPlugin, type PagePlugin } from './PluginPage.js'
import { AgentLauncher } from './AgentLauncher.js'
import {
  CreateBotModal,
  NewBotConversationModal,
  RemoveBotModal
} from '../../feature-bot/index.js'
import { availableSettings, settingsPlugin, type SettingsLocation } from '../../feature-settings/index.js'
import { botPlugin } from './bot-plugin.js'
import { SettingsResources, DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { AddProjectModal, RemoveProjectModal } from './ProjectModals.js'
import { useSidebarOrder } from './sidebar-order.js'
import { SessionToggle, WorkspaceSidebar } from './WorkspaceSidebar.js'
import { SessionPicker, sessionsForPicker, type PickerState } from './SessionPicker.js'
import { ProjectSessionRow } from './ProjectSessionRow.js'
import { ProjectTree, projectMenu, projectSessionsByWorkspace } from './ProjectTree.js'
import { SessionDetails } from './SessionDetails.js'
import { SessionPresentation } from './session-presentation.js'
import { applySessionFact, reconcileAgentSessions } from './session-sync.js'
import { LeftSidebarToggle, SidebarBrand, ConnectionActions, ShellBanners, WorkspaceEmptyState } from './ShellChrome.js'
import { agentStatusIndicator, agentStatusLabel, sessionAttentionCount, sessionPurpose } from '../../agent-ui/index.js'
import './app-shell.css'

const BOT_INTERNAL_WORKSPACE_ID = '__harbor_bots__'
const BOT_STARTER_KEYS: readonly I18nKey[] = ['bot.starter1', 'bot.starter2', 'bot.starter3']
const NO_PLUGINS: readonly ShellPlugin[] = []

const botScope = (id: string) => 'bot:' + id
const projectScope = (id: string) => 'project:' + id

export function AppShell({ plugins = NO_PLUGINS }: { plugins?: readonly ShellPlugin[] }) {
  const { t } = useI18n()
  const remote = isLanClient()
  const [conn, setConn] = useState<ConnectionSnapshot>(() =>
    sharedProtocolClient.getConnectionSnapshot()
  )
  const [connectionKey, setConnectionKey] = useState('')
  const multiHost = remote && conn.serverInfo?.multiHost === true
  const nodes = useNodes(multiHost || (!remote && conn.serverInfo?.canManageLan === true) ? connectionKey : '')
  const network = useNodeCatalog(nodes.status, connectionKey)
  const [creationHost,setCreationHost] = useState('')
  const localName = nodes.status?.name || t('sidebar.localHost')
  const hostLabel = (id:string) => resourceHost(id)
    ? network.hosts.find(h=>h.id===resourceHost(id))?.name ?? '远程 · 离线' : localName
  const peers = nodes.status?.enabled ? nodes.status.peers : []
  const resourceLabel = peers.length ? hostLabel : undefined
  const [syncFailed, setSyncFailed] = useState(false)
  const [pendingSession, setPendingSession] = useState<string | null>(null)
  const [desktop, setDesktop] = useState(() => window.innerWidth > 760)
  const [collapsed, setCollapsed] = useState(() => window.innerWidth <= 760 ||
    (localStorage.getItem('harbor.sidebar.left') ?? (window.innerWidth < 1200 ? 'closed' : 'open')) === 'closed')
  const [openGroup, setOpenGroup] = useState<'bots' | 'projects' | null>(null)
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
  const [sessionsOpen, setSessionsOpen] = useState(() =>
    window.innerWidth > 960 && localStorage.getItem('harbor.sidebar.sessions') !== 'closed')
  const [returnPage, setReturnPage] = useState<PagePlugin>()
  const pickerMemory = useMemo(() => new Map<string, PickerState>(), [connectionKey])
  const compact = desktop && collapsed && Boolean(connectionKey)
  useEffect(() => {
    const phone = window.matchMedia('(max-width: 760px)')
    const overlay = window.matchMedia('(max-width: 960px)')
    const compactScreen = window.matchMedia('(max-width: 1199px)')
    const updateLeft = () => {
      setDesktop(!phone.matches)
      setCollapsed(phone.matches || (localStorage.getItem('harbor.sidebar.left') ?? (compactScreen.matches ? 'closed' : 'open')) === 'closed')
      setOpenGroup(null)
    }
    const updateSessions = () => {
      setSessionsOpen(!overlay.matches && localStorage.getItem('harbor.sidebar.sessions') !== 'closed')
      setFocusMode(false)
    }
    phone.addEventListener('change', updateLeft)
    compactScreen.addEventListener('change', updateLeft)
    overlay.addEventListener('change', updateSessions)
    return () => {
      phone.removeEventListener('change', updateLeft)
      compactScreen.removeEventListener('change', updateLeft)
      overlay.removeEventListener('change', updateSessions)
    }
  }, [])
  function toggleSessions() {
    if (window.innerWidth > 960) localStorage.setItem('harbor.sidebar.sessions', sessionsOpen ? 'closed' : 'open')
    setSessionsOpen(!sessionsOpen)
  }
  const sidebarToggle = <SessionToggle open={sessionsOpen} toggle={toggleSessions} />
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Modal & Popover UI state
  const [settings, openSettings] = useState<SettingsLocation | null>(null)
  const manageNodes = () => openSettings({section:'nodes'})
  const defaults = useDefaults(connectionKey)
  const rows = defaults.data?.rows ?? []
  const [showWsModal, setShowWsModal] = useState(false)
  const [workspaceToRemove, setWorkspaceToRemove] = useState<WorkspaceInfo | null>(null)
  const [showAgentModal, setShowAgentModal] = useState(false)
  const [agentTargetId, setAgentTargetId] = useState<string | null>(null)
  const [showBotModal, setShowBotModal] = useState(false)
  const [botToRemove, setBotToRemove] = useState<BotRecord | null>(null)
  const [workerParent, setWorkerParent] = useState<string>()
  const [conversationBot, setConversationBot] = useState<string>()
  const [pagePending, switchPage] = useTransition()
  const [pageAttention, setPageAttention] = useState<number>()
  const [activePage, setActivePage] = useState<PagePlugin | null>(null)
  useLayoutEffect(() => setPageAttention(undefined), [activePage, connectionKey])
  const [pageRequest, requestPage] = useState<{ id: number; host?: string }>()
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const [bulkFailure, setBulkFailure] = useState(0)
  const [archiving, setArchiving] = useState(false)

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
  const loadCatalog = useAgentsStore((s) => s.loadCatalog)

  const localBots = useBotsStore((s) => s.bots)
  const bots = useMemo(()=>[...localBots,...network.bots],[localBots,network.bots])
  const activeBotId = useBotsStore((s) => s.activeBotId)
  const botError = useBotsStore((s) => s.error)
  const setActiveBot = useBotsStore((s) => s.setActiveBot)
  const removeBot = useBotsStore((s) => s.removeBot)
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
    const unsubConn = sharedProtocolClient.onConnectionState((snapshot) => {
      useAgentsStore.getState().setHistoryConnected(false)
      setConn(snapshot)
      setConnectionKey('')
      setSyncFailed(false)
      setPendingSession(null)
      setReturnPage(undefined)
      setSearching(false)
      setFocusMode(false)
      requestPage(undefined)
      setActivePage(null)
      setDetailsId(null)
      setBulkFailure(0)
      if (snapshot.state !== 'connected') return
      const identity = layoutStorageKey(snapshot)
      if (!identity) {
        setSyncFailed(true)
        return
      }
      if (currentIdentity && currentIdentity !== identity) {
        clientDiagnostics.reset()
        useAgentsStore.getState().reset()
        useTerminalsStore.getState().reset()
        useWorkspacesStore.getState().reset()
        useBotsStore.getState().reset()
        openSettings(null)
        setConversationBot(undefined)
        setWorkerParent(undefined)
        setShowAgentModal(false)
        setAgentTargetId(null)
        setWorkspaceToRemove(null)
        setBotToRemove(null)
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
        setConnectionKey(crypto.randomUUID())
      })
      void useAgentsStore.getState().loadCatalog()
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
            setPendingSession((previous) => (previous === session.sessionId ? null : previous))
          }
        } else if (event.payload.type === 'session.removed') {
          const { sessionId } = event.payload
          setPendingSession((previous) => (previous === sessionId ? null : previous))
          setDetailsId((previous) => (previous === sessionId ? null : previous))
        }
      } else if (event.kind === 'agent.historyGap') {
        useAgentsStore.getState().notifyHistoryGap(event.payload.sessionId, event.payload.seq)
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

  const agentHost = resourceHost(agentTargetId)
  const launchHost = showAgentModal ? agentHost : showBotModal ? creationHost : ''
  const settingsHost = launchHost || resourceHost(activeBotId || activeWorkspaceId)
  const remoteDefaults = useDefaults(settingsHost && connectionKey, settingsHost)
  const launchRows = launchHost ? remoteDefaults.data?.rows ?? [] : rows
  const launchCatalog = launchHost ? remoteDefaults.catalog : catalog
  const launchModels = (launchHost ? remoteDefaults : defaults).data?.modelOptions
  const structuredCatalog = launchCatalog.filter(entry=>entry.supportsStructured)
  const writableHosts = network.hosts
  const hostField = <div className="hb-nodes-row">运行主机
    <Select ariaLabel="运行主机" value={creationHost||'local'} onValueChange={v=>setCreationHost(v==='local'?'':v)}
      options={[{value:'local',label:localName},...writableHosts.map(h=>({value:h.id,label:h.name})),
        ...(creationHost&&!writableHosts.some(h=>h.id===creationHost)?[{value:creationHost,label:'此主机不可用',disabled:true}]:[])]}/>
  </div>
  const defaultCreation = nodes.preferred
  const projectSessions = useMemo(
    () => sessions.filter((s) => s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !s.botId),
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

  const chatsByBot = useMemo(() => {
    const map = new Map<string, SessionRecord[]>()
    for (const s of sessions) {
      const owner = botsBySession.get(s.sessionId)
      if (!owner || s.management === 'archived') continue
      const list = map.get(owner.botId) ?? []
      list.push(s)
      map.set(owner.botId, list)
    }
    return map
  }, [sessions, botsBySession])

  const conversations = (id: string) => chatsByBot.get(id) ?? []
  const workspacesById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.workspaceId, ws])),
    [workspaces]
  )
  const activeWorkspace = activeWorkspaceId ? workspacesById.get(activeWorkspaceId) : undefined

  const managedCountByBot = useMemo(() => {
    const counts = new Map<string, number>()
    for (const s of projectSessions) {
      if (s.createdByBotId && s.management !== 'archived') {
        counts.set(s.createdByBotId, (counts.get(s.createdByBotId) ?? 0) + 1)
      }
    }
    return counts
  }, [projectSessions])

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
      const inBot = activeBotId && session.createdByBotId === activeBotId ? botsById.get(activeBotId) : bot
      const workspace = workspacesById.get(workspaceId)
      if (!workspace && !bot) continue
      const dot = agentStatusIndicator(session.execution?.status ?? session.status)
      list.push({
        kind: session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty'),
        workspaceId,
        sessionId,
        tabScope: inBot ? botScope(inBot.botId) : projectScope(workspaceId),
        scopeLabel: (bot ? bot.name : workspace!.name)+(resourceHost(sessionId)?' · '+hostLabel(sessionId):''),
        title: session.title || session.agentKind || sessionId,
        statusDot: {
          ...dot,
          icon: sessionPurpose(session) === 'terminal' ? 'terminal' : 'chat',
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
  }, [sessions, workspaces, workspacesById, botsBySession, botsById, activeBotId, t])

  const configuredPlugins = useMemo(() => plugins.map<ShellPlugin>(plugin =>
    plugin.id === settingsPlugin.id ? {
      ...plugin,
      allowedCallers: { 'settings.open': plugins.filter(p => p.settings?.length).map(p => p.id) },
      handlers: { 'settings.open': input => {
        openSettings(input)
        return { instanceId: settingsPlugin.id }
      } }
    } : plugin), [plugins])
  const pendingTotal = sessions.reduce((total, session) => total + sessionAttentionCount(session), 0)
  const leftToggle = (
    <LeftSidebarToggle collapsed={collapsed} pendingTotal={pendingTotal}
      onToggleSidebar={() => {
        setOpenGroup(null)
        if (desktop) localStorage.setItem('harbor.sidebar.left', collapsed ? 'open' : 'closed')
        setCollapsed(!collapsed)
      }} />
  )
  const layoutKey = connectionKey ? layoutStorageKey(conn) : null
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
  const waiting = restored !== connectionKey && (multiHost || conn.serverInfo?.canManageLan) &&
    !nodes.error && saved && [...saved.hosts].some(host => !nodes.status ||
      (network.hosts.some(h => h.id === host) && (!network.items[host] ||
        network.items[host]?.catalog?.sessions.some(s => !sessionsById.has(s.sessionId)))))
  const tools = useWorkbench(configuredPlugins, {
    hidden: !!activePage,
    onOpenView: () => setActivePage(null),
    trustedLocal: !remote && conn.serverInfo?.canManageLan === true,
    diagnostics: clientDiagnostics,
    resources,
    tabScope: activeBotId ? botScope(activeBotId) : activeWorkspace ? projectScope(activeWorkspace.workspaceId) : undefined,
    tabLeading: <>
      {connectionKey && collapsed && !compact && leftToggle}
      {!sessionsOpen && !focusMode && (activeBotId || activeWorkspace) && sidebarToggle}
      {returnPage && <Button size="sm" variant="ghost" title={t('tools.back')} aria-label={t('tools.back')}
        onClick={() => showPage(returnPage)}><ChevronRightIcon size={16} style={{transform:'rotate(180deg)'}} /></Button>}
    </>,
    tabActions: resource => {
      const worker = resource.sessionId && sessionsById.get(resource.sessionId)
      const parent = worker && worker.createdBySessionId && sessionsById.get(worker.createdBySessionId)
      const label = t(focusMode ? 'tools.restore' : 'tools.focus')
      return <>
        {parent && <Button size="sm" variant="ghost" title={t('tools.parent')} aria-label={t('tools.parent')}
          onClick={() => parent.management === 'archived' ? setDetailsId(parent.sessionId) : handleSelectSession(parent.sessionId)}>
          <BotIcon size={15} /></Button>}
        {desktop && <Button size="sm" variant="ghost" title={label} aria-label={label}
          onClick={() => setFocusMode(!focusMode)}>
          {focusMode ? <MinimizeIcon size={15} /> : <MaximizeIcon size={15} />}</Button>}
      </>
    },
    tabMenuItems: (resource) =>
      resource.sessionId
        ? [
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
        : [],
    workspaceId: activeBotId ? BOT_INTERNAL_WORKSPACE_ID : activeWorkspace?.workspaceId ?? null,
    storageKey: waiting ? null : layoutKey,
    connectionKey
  })

  const pages = configuredPlugins.filter((plugin): plugin is PagePlugin => !!plugin.page && tools.activePlugins.includes(plugin))
  useLayoutEffect(() => {
    if (activePage && !tools.activePlugins.includes(activePage)) setActivePage(null)
  }, [activePage, tools.activePlugins])

  useLayoutEffect(() => {
    if (!saved || !connectionKey || waiting || restored === connectionKey) return
    const {page,scope,settings} = saved.navigation
    setRestored(connectionKey)
    setActivePage(pages.find(plugin => plugin.id === page) ?? null)
    if (settings) openSettings(settings)
    if (scope?.startsWith('bot:') && botsById.has(scope.slice(4))) setActiveBot(scope.slice(4))
    if (scope?.startsWith('project:') && workspacesById.has(scope.slice(8))) {
      setActiveBot(null)
      setActiveWorkspace(scope.slice(8))
    }
  }, [connectionKey, waiting, saved, restored, pages, botsById, workspacesById, setActiveBot, setActiveWorkspace])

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
    tools.endComparison()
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

  // A create RPC and its session.created notification may be delivered in either order.
  useEffect(() => {
    if (!pendingSession || !connectionKey) return
    if (sessionsById.get(pendingSession)?.management === 'archived') {
      setPendingSession(null)
      return
    }
    if (!resources.some((r) => r.sessionId === pendingSession)) return
    setActivePage(null)
    tools.openSession(pendingSession)
    if (window.innerWidth <= 960) setSessionsOpen(false)
    if (window.innerWidth <= 760) setCollapsed(true)
    setPendingSession(null)
  }, [pendingSession, connectionKey, resources, sessionsById, tools.openSession])

  const agentTarget = agentTargetId ? workspacesById.get(agentTargetId) : undefined

  const handleOpenProjectModal = () => {
    clearWorkspaceError()
    setCreationHost(defaultCreation)
    setShowWsModal(true)
  }

  const handleOpenCreateBotModal = () => {
    clearBotError()
    setCreationHost(defaultCreation)
    setShowBotModal(true)
    void loadCatalog()
  }

  const showPage = (plugin: PagePlugin, id?: number, host?:string) => {
    setReturnPage(undefined)
    setFocusMode(false)
    switchPage(() => {
      setActivePage(plugin)
      requestPage(id === undefined ? undefined : { id, host })
    })
    if (window.innerWidth <= 760) setCollapsed(true)
  }

  const handleSelectBot = (botId: string) => {
    setOpenGroup(null)
    setActivePage(null)
    setActiveBot(botId)
    const chats = [...conversations(botId)].sort((a,b) => b.updatedAtMs - a.updatedAtMs)
    const pending = chats.find(s => s.execution?.pendingApprovalCount || s.pendingApprovalCount || s.interaction ||
      s.execution?.status === 'waiting_input' ||
      s.status === 'waiting_input' || s.status === 'waiting_approval')
    setReturnPage(undefined)
    navigate({ scope: botScope(botId), preferred: pending?.sessionId ?? chats[0]?.sessionId })
    if (window.innerWidth <= 960) setSessionsOpen(true)
    if (window.innerWidth <= 760) setCollapsed(true)
  }

  const handleRequestRemoveBot = (bot: BotRecord) => {
    clearBotError()
    setBotToRemove(bot)
  }

  const handleConfirmRemoveBot = async () => {
    if (!botToRemove) return
    const ok = await removeBot(botToRemove.botId)
    if (ok) {
      setBotToRemove(null)
    }
  }

  const handleSelectWorkspace = (workspaceId: string) => {
    setOpenGroup(null)
    setActivePage(null)
    setActiveBot(null)
    setActiveWorkspace(workspaceId)
    const recent = projectSessions.filter(s => s.workspaceId === workspaceId && s.management !== 'archived')
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const preferred = recent.find(s => sessionAttentionCount(s)) ?? recent[0]
    setReturnPage(undefined)
    navigate({ scope: projectScope(workspaceId), preferred: preferred?.sessionId })
    if (window.innerWidth <= 960) setSessionsOpen(true)
  }

  const handleOpenAgentModal = (target = activeWorkspaceId, parentId?: string) => {
    if (!target || !workspacesById.has(target) || !connectionKey) return
    useAgentsStore.getState().clearError()
    setWorkerParent(parentId)
    setAgentTargetId(target)
    setShowAgentModal(true)
    void loadCatalog()
  }

  const handleAgentCreated = (session: SessionRecord) => {
    useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session })
    if (!workerParent) {
      setActiveBot(null)
      setActiveWorkspace(session.workspaceId)
    }
    setPendingSession(session.sessionId)
    setShowAgentModal(false)
    setAgentTargetId(null)
  }

  const handleSelectSession = (sessionId: string) => {
    const session = sessionsById.get(sessionId)
    if (!session) return
    if (session.management === 'archived' || session?.dispatchStatus === 'uncertain') {
      setDetailsId(sessionId)
      return
    }
    setActivePage(null)
    const fromBot = activeBotId && session.createdByBotId === activeBotId
    if (!fromBot) setActiveBot(botsBySession.get(sessionId)?.botId ?? null)
    tools.openSession(sessionId)
    if (window.innerWidth <= 760) setCollapsed(true)
    const found = projectSessions.find((s) => s.sessionId === sessionId)
    if (found && !fromBot) {
      setActiveWorkspace(found.workspaceId)
    }
  }

  const activeBot = activeBotId ? botsById.get(activeBotId) : undefined
  const selectedResource = activeBotId ? activeBot : activeWorkspace
  const botOrder = useSidebarOrder('bot')
  const projectOrder = useSidebarOrder('project')
  const pickerRows = useMemo(() => selectedResource && sessionsForPicker(sessions, selectedResource),
    [sessions, selectedResource])

  const sections = availableSettings(tools.settings, {
    remote, multiHost, canManageLan: conn.serverInfo?.canManageLan === true,
    hasPluginActions: tools.pluginActions.length > 0
  })

  function renderSessions() {
    if (!selectedResource || !pickerRows || !scope) return null
    const isBot = 'botId' in selectedResource
    const id = isBot ? selectedResource.botId : selectedResource.workspaceId
    const host = resourceHost(id)
    if (!pickerMemory.has(scope)) pickerMemory.set(scope, {})
    const renderRow = (session: SessionRecord) => (
          <ProjectSessionRow
            key={session.sessionId}
            session={session}
            active={session.sessionId === tools.focusedSessionId}
            workspaceName={workspacesById.get(session.workspaceId)?.name ?? t('tools.unavailableProject')}
            available={tools.supports(
              session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty')
            )}
            nowMs={nowMs}
            sessionsById={sessionsById}
            botsById={botsById}
            onSelect={(id, beside) => {
              if (session.createdByBotId && !workspacesById.has(session.workspaceId)) {
                setDetailsId(id)
                return
              }
              if (beside && window.innerWidth >= 1200 && tools.focusedSessionId !== id) tools.compareWorkspace()
              else if (tools.isBeside(id)) tools.endComparison()
              handleSelectSession(id)
              if (window.innerWidth <= 960) setSessionsOpen(false)
            }}
            hiddenFromTabs={!tools.pinned(session.sessionId)}
            onToggleTab={resources.some(r => r.sessionId === session.sessionId && r.closable)
              ? tools.toggleSessionTab : undefined}
            onInspect={setDetailsId}
          />
    )
    const exited = !isBot && projectSessionsByWorkspace(pickerRows.chats.concat(pickerRows.workers)).get(id)?.exited
    const projects = isBot ? workspaces.filter(ws => resourceHost(ws.workspaceId) === host) : []
    const parent = tools.focusedSessionId
    const canLaunch = parent && botsBySession.get(parent)?.botId === id && projects.length && tools.supports('structured')
    const addLabel = isBot ? t('bot.newChat') : t('sidebar.addAgent') + ' / ' + t('sidebar.addTerm')
    const add = <Button size="sm" variant="ghost" title={addLabel} aria-label={addLabel}
      disabled={isBot && !tools.supports('structured')}
      onClick={isBot ? () => { clearBotError(); setConversationBot(id) } : undefined}><PlusIcon size={16} /></Button>
    const actions = isBot ? add : <DropdownMenu trigger={add} items={projectMenu(id, {
      canCreateTerminal: tools.supports('pty'), canCreateAgent: tools.supports('structured'),
      onAgent: handleOpenAgentModal, onTerminal: handleNewTerminal
    }, t)} />
    return <WorkspaceSidebar key={scope} open={sessionsOpen && !focusMode} toggle={toggleSessions}
      name={[selectedResource.name, resourceLabel?.(id)].filter(Boolean).join(' · ')} actions={actions}>
      {!isBot && tools.activePlugins.some(p => p.id === 'harbor.diff') && <div className="hb-session-diff">
        <Button size="sm" variant="ghost" aria-pressed={tools.focusedResource?.kind === 'workspace'}
          onClick={e => {
            if (e.shiftKey && parent && window.innerWidth >= 1200) tools.compareWorkspace()
            else tools.endComparison()
            tools.openWorkspaceView('diff.open', id)
            if (window.innerWidth <= 960) setSessionsOpen(false)
          }}><DiffIcon size={15} />{t('tools.diff')}</Button>
        {parent && <Button className="hb-compare-toggle" size="sm" variant="ghost"
          aria-label={t('tools.compare')} title={t('tools.compare')}
          onClick={() => {
            tools.compareWorkspace()
            tools.openWorkspaceView('diff.open', id)
          }}><SplitRightIcon size={15} /></Button>}
      </div>}
      <SessionPicker {...pickerRows} bot={isBot} name={selectedResource.name} memory={pickerMemory.get(scope)}
        activeId={parent} render={renderRow} />
      {isBot && canLaunch ? <div className="hb-workspace-sidebar__launch">
        <Select ariaLabel={t('bot.startWorker')} placeholder={'+ ' + t('bot.startWorker')} value=""
          options={projects.map(ws => ({value:ws.workspaceId,label:ws.name}))}
          onValueChange={workspace => handleOpenAgentModal(workspace,parent)} />
      </div> : null}
      {exited && exited.length > 0 && <Button size="sm" variant="ghost" disabled={archiving}
        onClick={() => void handleArchiveExited(exited)}>{t('sidebar.archiveExited')} · {exited.length}</Button>}
    </WorkspaceSidebar>
  }

  const handleArchiveExited = async (ids: readonly string[]) => {
    if (archiving) return
    setArchiving(true)
    setBulkFailure(0)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const results = await Promise.all(ids.map((id) => manageSession(id, { action: 'archive' })))
    if (connection === sharedProtocolClient.getConnectionSnapshot()) {
      setBulkFailure(results.filter((res) => !res.ok).length)
    }
    setArchiving(false)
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
    if (!target || !workspacesById.has(target) || !connectionKey || !tools.supports('pty')) return
    handleSelectWorkspace(target)
    const created = await createTerminal({ workspaceId: target })
    if (created) {
      setPendingSession(created.sessionId)
    }
  }

  const localWorkbench = typeof document !== 'undefined' && !!document.querySelector('meta[name="harbor-local"]')

  useEffect(() => {
    if (remote || conn.needsLaunch || !sharedProtocolClient.getConfig().token) return
    if (conn.state !== 'disconnected' && conn.state !== 'error') return
    const timer = setTimeout(() => { void sharedProtocolClient.connect() }, 1500)
    return () => clearTimeout(timer)
  }, [remote, conn.state, conn.needsLaunch])

  const resolveLocalImageUrl = useCallback(
    (localPath: string): string | null => {
      if (!remote && !localWorkbench) return null
      const cfg = sharedProtocolClient.getConfig()
      return buildLocalImagePreviewUrl(
        { wsUrl: conn.wsUrl || cfg.wsUrl, token: cfg.token },
        localPath
      )
    },
    [remote, localWorkbench, conn.wsUrl, conn.state]
  )

  const loadLocalImageUrl = useCallback(
    (localPath: string, signal: AbortSignal): Promise<string | null> => {
      if (conn.state !== 'connected') return Promise.resolve(null)
      const cfg = sharedProtocolClient.getConfig()
      return fetchLocalImageBlobUrl(
        { wsUrl: conn.wsUrl || cfg.wsUrl, token: cfg.token },
        localPath,
        { signal }
      )
    },
    [conn.wsUrl, conn.state]
  )

  const presentation = (sessionId: string): Partial<AgentChatPaneProps> => {
    const selectedBot = botsBySession.get(sessionId)
    const session = sessionsById.get(sessionId)
    const host=resourceHost(sessionId)
    const snapshot = host ? host === settingsHost && remoteDefaults.data : defaults.data
    const runDefaults = session && snapshot && resolveDefaults(snapshot.rows, {
      ...session, selected: session.agentKind ?? undefined
    })
    if (!selectedBot) {
      const ws = session && workspacesById.get(session.workspaceId)
      return {
        record: session, runDefaults:runDefaults||undefined,
        sessionTitle: session?.title,
        workspaceName: ws && ws.name+(host?' · '+hostLabel(sessionId):''),
        resolveLocalImageUrl:host?undefined:resolveLocalImageUrl,
        loadLocalImageUrl:host?undefined:loadLocalImageUrl,
        onContinueInterrupted: session?.createdByBotId ? () => setDetailsId(sessionId) : undefined,
        extraHeaderActions:session?.createdByBotId?<Button size="sm" variant="ghost" onClick={()=>setDetailsId(sessionId)}>{t('session.details')}</Button>:undefined,
        onLaunchAgent: ws ? () => handleOpenAgentModal(ws.workspaceId) : undefined
      }
    }
    return {
      record: session, runDefaults:runDefaults||undefined,
      sessionTitle: selectedBot.name+(host?' · '+hostLabel(sessionId):''),
      sessionSubtitle: (session?.agentKind ?? selectedBot.agentKind) + ' · ' + session?.title,
      workerAction: worker => {
        const id = hostKey(host, worker)
        const source = sessionsById.get(id)
        if (!source || source.createdByBotId !== selectedBot.botId) return
        return () => source.management === 'archived' ? setDetailsId(id) : handleSelectSession(id)
      },
      onLaunchAgent: () => setConversationBot(selectedBot.botId),
      emptyDescription: t('bot.emptyDesc'),
      starterPromptKeys: BOT_STARTER_KEYS,
      resolveLocalImageUrl:host?undefined:resolveLocalImageUrl,
      loadLocalImageUrl:host?undefined:loadLocalImageUrl,
      onContinueInterrupted: async resume => {
        const plugin = pages.find(p => p.page.interruptedTask)
        if (!plugin?.page.interruptedTask) return resume()
        try {
          const id = await plugin.page.interruptedTask(sessionId)
          if (id === undefined) resume()
          else showPage(plugin, id, host)
        } catch (error) {
          window.alert(error instanceof Error ? error.message : String(error))
        }
      },
      conversationGoal: (fallback, disabled, guard) => pages.reduce<ReactNode>((child, plugin) => {
        const Accessory = plugin.page.Accessory
        return Accessory ? <Accessory key={plugin.id + sessionId} session={sessionId} record={session}
          fallback={child} guard={guard} disabled={disabled} bot={selectedBot.name} machine={hostLabel(sessionId)}
          show={id => showPage(plugin, id, host)} /> : child
      }, fallback),
    }
  }

  const extraChat = botToRemove ? conversations(botToRemove.botId)[0] : undefined
  const preferred = resolveDefaults(launchRows, {
    workspaceId: agentTarget?.workspaceId, createdByBotId: workerParent ? sessionsById.get(workerParent)?.botId : undefined
  })
  const conversationTargetBot = conversationBot ? botsById.get(conversationBot) : undefined

  // Keep connection controls outside the inert sidebar during sign-in.
  const hasTabBar = !activePage && tools.hasSelection
  const inlineNavigation = Boolean(connectionKey) && (!collapsed || compact || hasTabBar)
  function sidebarGroup(group: 'bots' | 'projects', content: ReactNode) {
    if (!compact) return content
    const isBot = group === 'bots'
    const label = t(isBot ? 'sidebar.bots' : 'sidebar.projects')
    const Icon = isBot ? BotIcon : FolderIcon
    const selected = !activePage && (isBot ? !!activeBotId : !activeBotId && !!activeWorkspaceId)
    return (
      <Popover side="right" className="hb-sidebar-popup" open={openGroup === group}
        onOpenChange={open => setOpenGroup(open ? group : null)}
        trigger={
          <Button variant="ghost" size="sm" title={label} aria-label={label}
            aria-current={selected ? 'true' : undefined}>
            <Icon size={19} aria-hidden />
          </Button>
        }>
        {content}
      </Popover>
    )
  }
  const brand = <SidebarBrand collapsed={collapsed}>{leftToggle}</SidebarBrand>
  const openConnection = () => openSettings({ section: 'connection' })
  const connectionActions = (
    <ConnectionActions onOpenPhone={() => openSettings({section:'phone'})} remote={remote} conn={conn} onOpenConnection={openConnection}
      deviceMenu={!remote && nodes.status?.enabled && (
        <NodeStatusMenu status={nodes.status} items={network.items}
          onManageNodes={manageNodes} onOpenConnection={openConnection} />
      )}
    />
  )

  if (!remote && conn.needsLaunch && workbenchGrantKey()) return <LocalBrowser />

  return (
    <TooltipProvider>
      <div className="hb-shell">
        <header className="hb-topbar" inert={inlineNavigation} aria-hidden={inlineNavigation} data-folded={inlineNavigation}>
          {brand}{connectionActions}
        </header>
        <ShellBanners
          remote={remote}
          conn={conn}
          connectionKey={connectionKey}
          syncFailed={syncFailed}
          terminalError={terminalError}
          bulkFailure={bulkFailure}
          onOpenConnection={openConnection}
          onClearTerminalError={clearTerminalError}
          onClearBulkFailure={() => setBulkFailure(0)}
        />

        <div className="hb-workspace-body" data-focus={focusMode}>
          {!collapsed && (
            <button
              type="button"
              className="hb-sidebar-scrim"
              aria-label={t('layout.collapse')}
              onClick={() => setCollapsed(true)}
            />
          )}
          <aside id="hb-sidebar" className="hb-sidebar" data-compact={compact} data-folded={collapsed && !compact}
            aria-hidden={!connectionKey || (collapsed && !compact)} inert={!connectionKey || (collapsed && !compact)}>
            {connectionKey && (compact ? leftToggle : brand)}
            {connectionKey && <Button size="sm" variant="ghost" className="hb-quick-search"
              title={t('tools.search')} aria-label={t('tools.search')} onClick={() => setSearching(true)}>
              <SearchIcon size={16} />{!compact && <>{t('tools.search')}<kbd>⌘ K</kbd></>}
            </Button>}
            {connectionKey && pages.map(plugin => {
              const Entry = plugin.page.Entry
              return <Entry key={connectionKey + plugin.id} compact={compact}
                attentionCount={activePage === plugin ? pageAttention : undefined} hosts={network.taskHosts} active={activePage === plugin} onSelect={() => showPage(plugin)} />
            })}
            {tools.activePlugins.includes(botPlugin) && sidebarGroup('bots', <botPlugin.Sidebar
              bots={bots}
              hostLabel={resourceLabel}
              {...botOrder}
              selectedId={activePage ? null : activeBotId}
              managedCountByBot={managedCountByBot}
              canCreateBot={Boolean(connectionKey)}
              supportsStructured={tools.supports('structured')}
              conversations={conversations}
              onAddBot={handleOpenCreateBotModal}
              onSelectBot={handleSelectBot}
              onNewChat={id => { clearBotError(); setConversationBot(id) }}
              onOpenSettings={bot => {
                setOpenGroup(null)
                openSettings({section: 'bot', target: bot.botId, tab: 'profile'})
              }}
              onRemoveBot={handleRequestRemoveBot}
            />)}

            <div className="hb-sidebar__divider" />

            {sidebarGroup('projects', <ProjectTree
              workspaces={workspaces}
              hostLabel={resourceLabel}
              sessions={projectSessions}
              selectedId={!activePage && activeBotId === null ? activeWorkspaceId : null}
              canCreateTerminal={Boolean(connectionKey) && tools.supports('pty')}
              canCreateAgent={Boolean(connectionKey) && tools.supports('structured')}
              {...projectOrder}
              onAdd={handleOpenProjectModal}
              onSelect={id => {
                handleSelectWorkspace(id)
                if (window.innerWidth <= 760) setCollapsed(true)
              }}
              onRemove={handleRequestRemoveWorkspace}
              onTerminal={handleNewTerminal}
              onAgent={handleOpenAgentModal}
              onSettings={id => {
                setOpenGroup(null)
                openSettings({section: 'project', target: id})
              }}
            />)}

            <div className="hb-sidebar__footer">
              <Button variant="ghost" size="sm" title={t('settings.title')} aria-label={t('settings.title')}
                onClick={() => openSettings({section: 'appearance'})}>
                <SettingsIcon size={compact ? 19 : 16} aria-hidden />
                {!compact && <span className="hb-settings-label">{t('settings.title')}</span>}
              </Button>
              {!compact && tools.menu}
              {connectionKey && !compact && connectionActions}
            </div>
          </aside>

          {desktop && !collapsed && !focusMode && <ColumnResize name="global" label={t('layout.collapse')} initial={220} min={196} max={310} />}
          <main className="hb-main" inert={!connectionKey || !!waiting} aria-busy={pagePending || !!waiting}>
            {connectionKey && pages.map(plugin => <PluginPage key={connectionKey + plugin.id}
              onAttentionChange={setPageAttention}
              plugin={plugin} storageKey={layoutKey ? layoutKey + "." + plugin.id : undefined} localName={localName} hosts={network.taskHosts} defaultHost={nodes.preferred} active={activePage === plugin} bots={bots} projects={workspaces}
              request={activePage === plugin ? pageRequest : undefined} sessions={sessions}
              openSession={(bot, id) => {
                const target = sessionsById.get(id)
                if (target?.management === 'archived' || target?.dispatchStatus === 'uncertain') {
                  setDetailsId(id)
                  return
                }
                setReturnPage(plugin)
                if (window.innerWidth <= 960) setSessionsOpen(false)
                if (!bot) return handleSelectSession(id)
                setActivePage(null)
                setActiveBot(bot)
                tools.openSession(id)
                if (window.innerWidth <= 760) setCollapsed(true)
              }} />)}
            <SessionPresentation.Provider value={presentation}>
              <div className="hb-session-area" hidden={!!activePage}>
              {renderSessions()}
              {tools.panel}
              {!activePage && !tools.hasSelection && <>
                <div className="hb-session-area__empty">
                {activeBotId ?
                <Panel title={activeBot?.name} actions={!sessionsOpen && sidebarToggle}>
                  <Button variant="primary" onClick={() => {
                    clearBotError()
                    setConversationBot(activeBotId)
                  }}><PlusIcon size={14} />{t('bot.newChat')}</Button>
                </Panel> :
                <WorkspaceEmptyState
                  sidebarToggle={selectedResource && !sessionsOpen && sidebarToggle}
                  hasSessions={!!pickerRows && pickerRows.chats.length + pickerRows.workers.length > 0}
                  hasWorkspaces={workspaces.length > 0}
                  activeWorkspace={activeWorkspace}
                  connected={conn.state === 'connected'}
                  hasConnectionKey={Boolean(connectionKey)}
                  supportsStructured={tools.supports('structured')}
                  supportsPty={tools.supports('pty')}
                  onOpenProject={handleOpenProjectModal}
                  onCreateBot={handleOpenCreateBotModal}
                  onAddAgent={() => handleOpenAgentModal()}
                  onAddTerminal={() => void handleNewTerminal()}
                />
                }
                </div>

              </>}
              </div>
            </SessionPresentation.Provider>
          </main>
        </div>

        {connectionKey && searching && <WorkspaceSearch pages={pages} hosts={network.taskHosts}
          close={() => setSearching(false)} show={showPage} items={[
            ...pages.map(page => ({label: t(page.label), context: 'Harbors', open: () => showPage(page)})),
            ...bots.filter(() => tools.activePlugins.includes(botPlugin)).map(bot => ({
              label: bot.name, context: 'Bot · ' + hostLabel(bot.botId), open: () => handleSelectBot(bot.botId)
            })),
            ...workspaces.filter(ws => ws.workspaceId !== BOT_INTERNAL_WORKSPACE_ID).map(ws => ({
              label: ws.name, context: t('sidebar.projects') + ' · ' + hostLabel(ws.workspaceId),
              open: () => { handleSelectWorkspace(ws.workspaceId); if (!desktop) setCollapsed(true) }
            })),
            ...sessions.map(session => ({
              label: session.title || session.sessionId,
              context: [session.createdByBotId ? 'Worker' : sessionPurpose(session) === 'terminal' ? t('nav.terminal') : t('tools.sessions'),
                botsBySession.get(session.sessionId)?.name ?? workspacesById.get(session.workspaceId)?.name,
                hostLabel(session.sessionId)].filter(Boolean).join(' · '),
              open: () => {
                if (window.innerWidth <= 960) setSessionsOpen(false)
                handleSelectSession(session.sessionId)
              }
            }))
          ]} />}

        {connectionKey && inspected && (
          <SessionDetails
            key={inspected.sessionId + inspected.management}
            session={inspected}
            onOpen={id=>{
              const target=sessionsById.get(id)
              if(!target)return
              if(target.management==='archived')return setDetailsId(id)
              setDetailsId(null)
              handleSelectSession(id)
            }}
            origin={
              inspected.createdByBotId
                ? [
                    botsById.get(inspected.createdByBotId)?.name ?? inspected.createdByBotId,
                    inspected.createdBySessionId
                      ? sessionsById.get(inspected.createdBySessionId)?.title ??
                        inspected.createdBySessionId
                      : t('bot.unknownOrigin')
                  ].join(' · ')
                : undefined
            }
            workspace={
              botsBySession.get(inspected.sessionId)?.name ??
              workspacesById.get(inspected.workspaceId)?.name ??
              t('tools.unavailableProject')
            }
            onClose={() =>
              setDetailsId((previous) => (previous === inspected.sessionId ? null : previous))
            }
          />
        )}

        {settings && <NodesContext.Provider value={nodes}><SettingsResources.Provider value={{bots, projects:workspaces, hostLabel}}><DefaultsContext.Provider value={defaults}>
          <settingsPlugin.Center initial={settings} onLocation={openSettings} sections={sections}
            pluginActions={tools.pluginActions} workbenchActions={tools.workbenchActions}
            conn={conn} sources={{
              bot: { placeholder: 'prefs.chooseBot', current: activeBotId ?? undefined,
                options: bots.map(b => ({ value: b.botId, label: b.name + ' · ' + hostLabel(b.botId) })) },
              workspace: { placeholder: 'prefs.chooseProject', current: activeWorkspaceId ?? undefined,
                options: workspaces.filter(w => w.workspaceId !== '__harbor_bots__')
                  .map(w => ({ value: w.workspaceId, label: w.name + ' · ' + hostLabel(w.workspaceId) })) }
            }}
            onClose={() => { clearBotError(); openSettings(null) }} />
        </DefaultsContext.Provider></SettingsResources.Provider></NodesContext.Provider>}

        <AddProjectModal key={creationHost} host={creationHost} hostField={hostField}
          open={showWsModal}
          canBrowse={multiHost || (!remote && conn.serverInfo?.canManageLan === true)}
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

        <CreateBotModal models={launchModels} host={creationHost} hostField={hostField}
          open={showBotModal}
          preferred={resolveDefaults(launchRows, {}).agent}
          structuredCatalog={structuredCatalog}
          onClose={() => setShowBotModal(false)}
          onCreated={(created) => {
            handleSelectBot(created.botId)
            setShowBotModal(false)
          }}
        />

        <RemoveBotModal
          bot={botToRemove && {...botToRemove,name: botToRemove.name+' · '+hostLabel(botToRemove.botId)}}
          extraChat={extraChat}
          error={botError}
          onClose={() => {
            clearBotError()
            setBotToRemove(null)
          }}
          onConfirm={handleConfirmRemoveBot}
          onInspectSession={setDetailsId}
        />

        {conversationTargetBot && (
          <NewBotConversationModal
            key={conversationTargetBot.botId}
            bot={{...conversationTargetBot,name:conversationTargetBot.name+' · '+hostLabel(conversationTargetBot.botId)}}
            error={botError}
            onClose={() => setConversationBot(undefined)}
            onCreated={(botId, sessionId) => {
              setConversationBot(undefined)
              setActiveBot(botId)
              setPendingSession(sessionId)
            }}
          />
        )}

        {agentTarget && (
          <AgentLauncher
            key={agentTarget.workspaceId + ':' + (workerParent ?? '')}
            remoteCatalog={agentHost?launchCatalog:undefined}
            preferred={preferred.agent}
            parentId={workerParent}
            workspace={{...agentTarget,name:agentTarget.name+' · '+hostLabel(agentTarget.workspaceId)}}
            open={showAgentModal}
            connected={Boolean(connectionKey)}
            nowMs={nowMs}
            supports={tools.supports}
            onClose={() => setShowAgentModal(false)}
            onCreated={handleAgentCreated}
          />
        )}
      </div>
    </TooltipProvider>
  )
}
