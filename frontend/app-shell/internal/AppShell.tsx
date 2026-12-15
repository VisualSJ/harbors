import { LocalBrowser } from './LocalBrowser.js'
import { resolveDefaults } from '@harbor/contracts'
import type { BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useCallback, useEffect, useMemo, useLayoutEffect, useState } from 'react'
import {
  Button, EmptyState,
  PlusIcon, SettingsIcon,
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
  layoutStorageKey,
  useWorkbench,
  type Resource
} from '../../workbench/index.js'
import { PluginPage, type ShellPlugin, type PagePlugin } from './PluginPage.js'
import { AgentLauncher } from './AgentLauncher.js'
import {
  BotHeaderActions,
  CreateBotModal,
  NewBotConversationModal,
  RemoveBotModal
} from '../../feature-bot/index.js'
import { settingsPlugin, type SettingsLocation } from '../../feature-settings/index.js'
import { botPlugin } from './bot-plugin.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { AddProjectModal, RemoveProjectModal } from './ProjectModals.js'
import { ProjectSessionRow } from './ProjectSessionRow.js'
import { ProjectTree } from './ProjectTree.js'
import { SessionDetails } from './SessionDetails.js'
import { SessionPresentation } from './session-presentation.js'
import { applySessionFact, reconcileAgentSessions } from './session-sync.js'
import { SidebarBrand, ConnectionActions, ShellBanners, WorkspaceEmptyState } from './ShellChrome.js'
import { agentStatusIndicator, agentStatusLabel, sessionPurpose } from '../../agent-ui/index.js'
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
  const [syncFailed, setSyncFailed] = useState(false)
  const [pendingSession, setPendingSession] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 760)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Modal & Popover UI state
  const [settings, openSettings] = useState<SettingsLocation | null>(null)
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
  const [managedSession, setManagedSession] = useState<string | null>(null)
  const [activePage, setActivePage] = useState<PagePlugin | null>(null)
  const [pageRequest, requestPage] = useState<{ id: number }>()
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const [bulkFailure, setBulkFailure] = useState(0)
  const [archiving, setArchiving] = useState(false)

  // Store selectors
  const workspaces = useWorkspacesStore((s) => s.workspaces)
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
  const hibernateSession = useAgentsStore((s) => s.hibernateSession)

  const bots = useBotsStore((s) => s.bots)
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

  const structuredCatalog = useMemo(
    () => catalog.filter((entry) => entry.supportsStructured),
    [catalog]
  )

  const projectSessions = useMemo(
    () => sessions.filter((s) => s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !s.botId),
    [sessions]
  )

  const botArchives = sessions.filter((s) => s.botId && s.management === 'archived')
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.botId, bot])), [bots])
  const botsBySession = useMemo(() => {
    const map = new Map(bots.map((bot) => [bot.mainSessionId, bot]))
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
  const conversationLabel = (s: SessionRecord, bot: BotRecord) =>
    s.sessionId === bot.mainSessionId && s.title === bot.name ? t('bot.mainChat') : s.title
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
      const workspace = workspacesById.get(workspaceId)
      if (!workspace && !bot) continue
      const dot = agentStatusIndicator(session.status)
      list.push({
        kind: session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty'),
        workspaceId,
        sessionId,
        tabScope: bot ? botScope(bot.botId) : projectScope(workspaceId),
        scopeLabel: bot ? bot.name : workspace!.name,
        title: bot
          ? conversationLabel(session, bot)
          : session.title || session.agentKind || sessionId,
        statusDot: {
          ...dot,
          icon: sessionPurpose(session) === 'terminal' ? 'terminal' : 'chat',
          label: agentStatusLabel(session.status, t)
        },
        home: sessionId === bot?.mainSessionId,
        closable: !!bot && sessionId !== bot.mainSessionId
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
  }, [sessions, workspaces, workspacesById, botsBySession, t])

  const configuredPlugins = useMemo(() => plugins.map<ShellPlugin>(plugin =>
    plugin.id === settingsPlugin.id ? {
      ...plugin,
      allowedCallers: { 'settings.open': plugins.filter(p => p.settings?.length).map(p => p.id) },
      handlers: { 'settings.open': input => {
        openSettings(input)
        return { instanceId: settingsPlugin.id }
      } }
    } : plugin), [plugins])
  const tools = useWorkbench(configuredPlugins, {
    hidden: !!activePage,
    onOpenView: () => setActivePage(null),
    trustedLocal: !remote && conn.serverInfo?.canManageLan === true,
    diagnostics: clientDiagnostics,
    resources,
    tabScope: activeBotId ? botScope(activeBotId) : activeWorkspace ? projectScope(activeWorkspace.workspaceId) : undefined,
    tabTrailing: (resource) => {
      const bot = resource.sessionId ? botsBySession.get(resource.sessionId) : undefined
      if (bot) {
        return (
          <Button
            size="sm"
            variant="ghost"
            title={t('bot.newChat')}
            aria-label={t('bot.newChat')}
            onClick={() => {
              clearBotError()
              setConversationBot(bot.botId)
            }}
          >
            <PlusIcon size={14} />
          </Button>
        )
      }
      const ws = workspacesById.get(resource.workspaceId)
      if (!ws) return null
      return (
        <Button
          size="sm"
          variant="ghost"
          title={t('sidebar.addAgent')}
          aria-label={t('sidebar.addAgent')}
          onClick={() => handleOpenAgentModal(ws.workspaceId)}
        >
          <PlusIcon size={14} />
        </Button>
      )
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
    storageKey: connectionKey ? layoutStorageKey(conn) : null,
    connectionKey
  })

  const pages = configuredPlugins.filter((plugin): plugin is PagePlugin => !!plugin.page && tools.activePlugins.includes(plugin))
  useLayoutEffect(() => {
    if (activePage && !tools.activePlugins.includes(activePage)) setActivePage(null)
  }, [activePage, tools.activePlugins])

  // Restoring a tab or following a link also selects its owner in the sidebar.
  const focusedScope = tools.focusedResource?.tabScope
  useLayoutEffect(() => {
    if (!connectionKey || !focusedScope) return
    if (focusedScope.startsWith('bot:')) setActiveBot(focusedScope.slice(4))
    else {
      setActiveBot(null)
      setActiveWorkspace(focusedScope.slice('project:'.length))
    }
  }, [connectionKey, focusedScope, setActiveBot, setActiveWorkspace])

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
    if (window.innerWidth < 760) setCollapsed(true)
    setPendingSession(null)
  }, [pendingSession, connectionKey, resources, sessionsById, tools.openSession])

  const agentTarget = agentTargetId ? workspacesById.get(agentTargetId) : undefined

  const handleOpenProjectModal = () => {
    clearWorkspaceError()
    setShowWsModal(true)
  }

  const handleOpenCreateBotModal = () => {
    clearBotError()
    setShowBotModal(true)
    void loadCatalog()
  }

  const showPage = (plugin: PagePlugin, id?: number) => {
    setManagedSession(null)
    setActivePage(plugin)
    requestPage(id === undefined ? undefined : { id })
    if (window.innerWidth < 760) setCollapsed(true)
  }

  const handleSelectBot = (botId: string) => {
    setActivePage(null)
    setManagedSession(null)
    setActiveBot(botId)
    tools.selectScope(botScope(botId), botsById.get(botId)?.mainSessionId)
    if (window.innerWidth < 760) setCollapsed(true)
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

  function openBotSettings(bot: BotRecord, tab = 'profile') {
    clearBotError()
    void tools.requestSettings(botPlugin.id, { section: 'bot', target: bot.botId, tab }).catch(() => {})
  }

  const handleSelectWorkspace = (workspaceId: string) => {
    setActivePage(null)
    setActiveBot(null)
    setManagedSession(null)
    setActiveWorkspace(workspaceId)
    const worker = projectSessions.find(s => s.workspaceId === workspaceId &&
      s.management !== 'archived' && (s.runtimeKind === 'structured' || s.agentMode === 'structured'))
    tools.selectScope(projectScope(workspaceId), worker?.sessionId)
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
    setActiveBot(null)
    setActiveWorkspace(session.workspaceId)
    setPendingSession(session.sessionId)
    setShowAgentModal(false)
    setAgentTargetId(null)
  }

  const handleSelectSession = (sessionId: string) => {
    setActivePage(null)
    setActiveBot(null)
    setManagedSession(null)
    tools.openSession(sessionId)
    if (window.innerWidth < 760) setCollapsed(true)
    const found = projectSessions.find((s) => s.sessionId === sessionId)
    if (found) {
      setActiveWorkspace(found.workspaceId)
    }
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
    const runDefaults = session && defaults.data && resolveDefaults(rows, {
      ...session, selected: session.agentKind ?? undefined
    })
    if (!selectedBot) {
      const ws = session && workspacesById.get(session.workspaceId)
      return {
        record: session, runDefaults,
        sessionTitle: session?.title,
        workspaceName: ws?.name,
        resolveLocalImageUrl,
        loadLocalImageUrl,
        extraHeaderActions:session?.createdByBotId?<Button size="sm" variant="ghost" onClick={()=>setDetailsId(sessionId)}>{t('session.details')}</Button>:undefined,
        onLaunchAgent: ws ? () => handleOpenAgentModal(ws.workspaceId) : undefined
      }
    }
    const selectedBotManagedSessions = projectSessions
      .filter((s) => s.createdBySessionId === sessionId && s.management !== 'archived')
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    return {
      record: session, runDefaults,
      sessionTitle: selectedBot.name,
      sessionSubtitle: (session?.agentKind ?? selectedBot.agentKind) + ' · ' + session?.title,
      emptyDescription: t('bot.emptyDesc'),
      starterPromptKeys: BOT_STARTER_KEYS,
      resolveLocalImageUrl,
      loadLocalImageUrl,
      conversationGoal: pages.map(plugin => {
        const Accessory = plugin.page.Accessory
        return Accessory && <Accessory key={plugin.id + sessionId} session={sessionId} bot={selectedBot.botId}
          show={id => showPage(plugin, id)} />
      }),
      extraHeaderActions: (
        <BotHeaderActions
          bot={selectedBot}
          managedSessions={selectedBotManagedSessions}
          onStart={id=>handleOpenAgentModal(id,sessionId)}
          onInspect={setDetailsId}
          workspacesById={workspacesById}
          open={managedSession === sessionId}
          onOpenChange={(open) => setManagedSession(open ? sessionId : null)}
          onHibernateSession={(id) => void hibernateSession(id)}
          onOpenSession={(id) => handleSelectSession(id)}
        />
      )
    }
  }

  const pendingTotal = sessions.reduce(
    (total, session) =>
      total + (session.pendingApprovalCount ?? (session.status === 'waiting_approval' ? 1 : 0)),
    0
  )
  const botMain = botToRemove ? sessionsById.get(botToRemove.mainSessionId) : undefined
  const extraChat = botToRemove
    ? conversations(botToRemove.botId).find((s) => s.sessionId !== botToRemove.mainSessionId)
    : undefined
  const preferred = resolveDefaults(rows, {
    workspaceId: agentTarget?.workspaceId, createdByBotId: workerParent ? sessionsById.get(workerParent)?.botId : undefined
  })
  const conversationTargetBot = conversationBot ? botsById.get(conversationBot) : undefined

  // Keep connection controls outside the inert sidebar during sign-in.
  const inlineNavigation = !collapsed && Boolean(connectionKey)
  const brand = (
    <SidebarBrand collapsed={collapsed} pendingTotal={pendingTotal}
      onToggleSidebar={() => setCollapsed(value => !value)} />
  )
  const connectionActions = (
    <ConnectionActions remote={remote} conn={conn}
      onOpenLan={() => openSettings({ section: 'connection' })}
      onOpenConnection={() => openSettings({ section: 'connection' })} />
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
          onOpenConnection={() => openSettings({ section: 'connection' })}
          onClearTerminalError={clearTerminalError}
          onClearBulkFailure={() => setBulkFailure(0)}
        />

        <div className="hb-workspace-body">
          {!collapsed && (
            <button
              type="button"
              className="hb-sidebar-scrim"
              aria-label={t('layout.collapse')}
              onClick={() => setCollapsed(true)}
            />
          )}
          <aside id="hb-sidebar" className="hb-sidebar" data-folded={collapsed} aria-hidden={collapsed || !connectionKey} inert={collapsed || !connectionKey}>
            {connectionKey && brand}
            {connectionKey && pages.map(plugin => {
              const Entry = plugin.page.Entry
              return <Entry key={plugin.id} active={activePage === plugin} onSelect={() => showPage(plugin)} />
            })}
            {tools.activePlugins.includes(botPlugin) && <botPlugin.Sidebar
              bots={bots}
              botArchives={botArchives}
              sessionsById={sessionsById}
              botsBySession={botsBySession}
              managedCountByBot={managedCountByBot}
              focusedSessionId={tools.focusedSessionId}
              canCreateBot={Boolean(connectionKey) && tools.supports('structured')}
              supportsStructured={tools.supports('structured')}
              conversations={conversations}
              onAddBot={handleOpenCreateBotModal}
              onOpenWorker={handleSelectSession}
              onSelectBot={handleSelectBot}
              onOpenSettings={openBotSettings}
              onInspectSession={setDetailsId}
              onRemoveBot={handleRequestRemoveBot}
            />}

            <div className="hb-sidebar__divider" />

            <ProjectTree
              workspaces={workspaces}
              sessions={projectSessions}
              selectedId={!activePage && activeBotId === null ? activeWorkspaceId : null}
              canCreateTerminal={Boolean(connectionKey) && tools.supports('pty')}
              canCreateAgent={Boolean(connectionKey) && tools.supports('structured')}
              archiving={archiving}
              onAdd={handleOpenProjectModal}
              onSelect={id => {
                handleSelectWorkspace(id)
                if (window.innerWidth < 760) setCollapsed(true)
              }}
              onRemove={handleRequestRemoveWorkspace}
              onTerminal={handleNewTerminal}
              onAgent={handleOpenAgentModal}
              onArchive={handleArchiveExited}
              renderSession={(session) => (
                <ProjectSessionRow
                  key={session.sessionId}
                  session={session}
                  active={session.sessionId === tools.focusedSessionId}
                  available={tools.supports(
                    session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty')
                  )}
                  nowMs={nowMs}
                  sessionsById={sessionsById}
                  botsById={botsById}
                  onSelect={handleSelectSession}
                  onInspect={setDetailsId}
                />
              )}
            />

            <div className="hb-sidebar__footer">
              <Button variant="ghost" size="sm" title={t('settings.title')} aria-label={t('settings.title')}
                onClick={() => openSettings({section: 'appearance'})}>
                <SettingsIcon size={16} aria-hidden /><span className="hb-settings-label">{t('settings.title')}</span>
              </Button>
              {tools.menu}
              {connectionKey && connectionActions}
            </div>
          </aside>

          <main className="hb-main" inert={!connectionKey}>
            {connectionKey && pages.map(plugin => <PluginPage key={connectionKey + plugin.id}
              plugin={plugin} active={activePage === plugin} bots={bots} projects={workspaces}
              request={activePage === plugin ? pageRequest : undefined} sessions={sessions}
              openSession={(bot, id) => {
                if (sessionsById.get(id)?.management === 'archived') {
                  setDetailsId(id)
                  return
                }
                if (!bot) return handleSelectSession(id)
                setActivePage(null)
                setActiveBot(bot)
                tools.openSession(id)
                if (window.innerWidth < 760) setCollapsed(true)
              }} />)}
            <SessionPresentation.Provider value={presentation}>
              {tools.panel}
              {!activePage && !tools.hasSelection && (activeBotId ? <EmptyState title={t('layout.noSessions')} /> :
                <WorkspaceEmptyState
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
              )}
            </SessionPresentation.Provider>
          </main>
        </div>

        {connectionKey && inspected && (
          <SessionDetails
            key={inspected.sessionId + inspected.management}
            session={inspected}
            onOpen={id=>{
              const target=sessionsById.get(id)
              if(!target)return
              if(target.management==='archived')return setDetailsId(id)
              setDetailsId(null)
              if(!target.botId)return handleSelectSession(id)
              setActivePage(null)
              setActiveBot(target.botId)
              tools.openSession(id)
            }}
            isMain={botsBySession.get(inspected.sessionId)?.mainSessionId === inspected.sessionId}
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
              t('sidebar.bots')
            }
            onClose={() =>
              setDetailsId((previous) => (previous === inspected.sessionId ? null : previous))
            }
          />
        )}

        {settings && <DefaultsContext.Provider value={defaults}>
          <settingsPlugin.Center initial={settings} sections={tools.settings}
            conn={conn} remote={remote} workspace={activeWorkspaceId ?? undefined} bot={activeBotId ?? undefined}
            onClose={() => { clearBotError(); openSettings(null) }} />
        </DefaultsContext.Provider>}

        <AddProjectModal
          open={showWsModal}
          canBrowse={!remote && conn.serverInfo?.canManageLan === true}
          onClose={() => setShowWsModal(false)}
          onCreated={() => {
            const id = useWorkspacesStore.getState().activeWorkspaceId
            if (id) handleSelectWorkspace(id)
            setShowWsModal(false)
          }}
        />

        <RemoveProjectModal
          workspace={workspaceToRemove}
          error={workspaceError}
          onClose={() => {
            clearWorkspaceError()
            setWorkspaceToRemove(null)
          }}
          onConfirm={handleConfirmRemoveWorkspace}
        />

        <CreateBotModal
          open={showBotModal}
          preferred={resolveDefaults(rows, {}).agent}
          structuredCatalog={structuredCatalog}
          onClose={() => setShowBotModal(false)}
          onCreated={(created) => {
            setActiveBot(created.botId)
            setPendingSession(created.mainSessionId)
            setShowBotModal(false)
          }}
        />

        <RemoveBotModal
          bot={botToRemove}
          botMain={botMain}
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
            bot={conversationTargetBot}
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
            preferred={preferred.agent}
            parentId={workerParent}
            workspace={agentTarget}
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
