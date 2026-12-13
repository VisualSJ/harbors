import type {
  AgentKind,
  AgentStatus,
  BotRecord,
  SessionRecord,
  WorkspaceInfo
} from '@harbor/contracts'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Badge,
  Banner,
  BotIcon,
  BrainIcon,
  Button,
  Disclosure,
  DropdownMenu,
  PlusIcon,
  EmptyState,
  Field,
  Input,
  LayersIcon,
  Modal,
  Panel,
  Popover,
  SegmentedControl,
  SettingsIcon,
  SidebarIcon,
  SplitRightIcon,
  StatusDot,
  Textarea,
  Tooltip,
  TooltipProvider,
  useI18n,
  type I18nKey,
  type SegmentedOption,
  type StatusDotTone,
  type TranslatorFn
} from '../../design-system/index.js'
import type { AgentChatPaneProps } from '../../feature-agent-chat/index.js'
import { AgentLauncher } from './AgentLauncher.js'
import { AgentPicker } from './AgentPicker.js'
import { SettingsPanel } from './SettingsPanel.js'
import { BotSettings, type BotTab } from './BotSettings.js'
import { ProjectTree } from './ProjectTree.js'
import { SessionDetails } from './SessionDetails.js'
import { applySessionFact, reconcileAgentSessions } from './session-sync.js'
import { SessionPresentation } from './session-presentation.js'
import { LanManager } from './LanManager.js'
import {
  buildLocalImagePreviewUrl,
  clientDiagnostics,
  isLanClient,
  sharedProtocolClient,
  type ConnectionSnapshot
} from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import {
  dispatchPtyData,
  useTerminalsStore
} from '../../state-terminals/index.js'
import { layoutStorageKey, useWorkbench, type Resource, type WorkbenchPlugin } from '../../workbench/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import {
  formatRelativeTime,
  formatSessionSubtitle,
  pickDefaultCatalogEntry
} from './app-shell-helpers.js'
import { DirectoryInput } from './DirectoryInput.js'
import './app-shell.css'

type AddProjectMode = 'register' | 'worktree'

const BOT_INTERNAL_WORKSPACE_ID = '__harbor_bots__'
const BOT_STARTER_KEYS: readonly I18nKey[] = ['bot.starter1', 'bot.starter2', 'bot.starter3']

function HarborMark() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="1.5" />
      <path d="M8 5v8.5" />
      <path d="M4.5 7.5h7" />
      <path d="M3 10.5c0 2.2 2.2 3.2 5 3.2s5-1 5-3.2" />
    </svg>
  )
}

function agentStatusIndicator(status: AgentStatus): {
  readonly tone: StatusDotTone
  readonly pulse: boolean
} {
  switch (status) {
    case 'running':
      return { tone: 'running', pulse: true }
    case 'waiting_approval':
      return { tone: 'warning', pulse: true }
    case 'waiting_input':
      return { tone: 'waiting', pulse: false }
    case 'dormant':
      return { tone: 'waiting', pulse: false }
    case 'error':
      return { tone: 'error', pulse: false }
    case 'exited':
      return { tone: 'muted', pulse: false }
    case 'idle':
    default:
      return { tone: 'idle', pulse: false }
  }
}

function agentStatusLabel(status: AgentStatus, t: TranslatorFn): string {
  switch (status) {
    case 'running':
      return t('status.running')
    case 'waiting_approval':
      return t('status.waitingApproval')
    case 'waiting_input':
      return t('status.waitingInput')
    case 'dormant':
      return t('status.dormant')
    case 'error':
      return t('status.error')
    case 'exited':
      return t('status.exited')
    case 'idle':
    default:
      return t('status.idle')
  }
}

function connectionTone(
  state: ConnectionSnapshot['state'],
  t: TranslatorFn
): {
  readonly tone: StatusDotTone
  readonly pulse: boolean
  readonly label: string
} {
  switch (state) {
    case 'connected':
      return { tone: 'idle', pulse: false, label: t('conn.connected') }
    case 'connecting':
    case 'authenticating':
      return { tone: 'running', pulse: true, label: t('conn.connecting') }
    case 'error':
      return { tone: 'error', pulse: false, label: t('conn.error') }
    case 'disconnected':
    default:
      return { tone: 'muted', pulse: false, label: t('conn.disconnected') }
  }
}

const NO_PLUGINS: readonly WorkbenchPlugin[] = []

export function AppShell({ plugins = NO_PLUGINS }: { plugins?: readonly WorkbenchPlugin[] }) {
  const { locale, t } = useI18n()
  const remote = isLanClient()
  const [conn, setConn] = useState<ConnectionSnapshot>(() =>
    sharedProtocolClient.getConnectionSnapshot()
  )
  const [connectionKey, setConnectionKey] = useState('')
  const [syncFailed, setSyncFailed] = useState(false)
  const [pendingSession, setPendingSession] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 760)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Connection Modal
  const [showConnModal, setShowConnModal] = useState(false)
  const [wsUrlInput, setWsUrlInput] = useState(() => sharedProtocolClient.getConfig().wsUrl)
  const [tokenInput, setTokenInput] = useState(() => sharedProtocolClient.getConfig().token)

  // Project Modal
  const [showWsModal, setShowWsModal] = useState(false)
  const [addProjectMode, setAddProjectMode] = useState<AddProjectMode>('register')
  const [repoPathInput, setRepoPathInput] = useState('')
  const [wsNameInput, setWsNameInput] = useState('')
  const [baseRefInput, setBaseRefInput] = useState('')
  const [workspaceToRemove, setWorkspaceToRemove] = useState<WorkspaceInfo | null>(null)

  // Agent Modal
  const [showAgentModal, setShowAgentModal] = useState(false)
  const [agentTargetId, setAgentTargetId] = useState<string | null>(null)
  // Multi-Bot Modals & Popover
  const [showBotModal, setShowBotModal] = useState(false)
  const [botNameInput, setBotNameInput] = useState('')
  const [botPurposeInput, setBotPurposeInput] = useState('')
  const [pickedBotAgent, setPickedBotAgent] = useState<AgentKind>()
  const [botToRemove, setBotToRemove] = useState<BotRecord | null>(null)

  const [botSettings, setBotSettings] = useState<{ id: string; tab: BotTab } | null>(null)
  const lastConversation = useRef(new Map<string, string>())
  const [workerParent, setWorkerParent] = useState<string>()
  const [conversationBot, setConversationBot] = useState<string>()
  const [conversationTitle, setConversationTitle] = useState('')
  const [addingConversation, setAddingConversation] = useState(false)
  const [managedSession, setManagedSession] = useState<string | null>(null)

  // Store selectors
  const workspaces = useWorkspacesStore((s) => s.workspaces)
  const activeWorkspaceId = useWorkspacesStore((s) => s.activeWorkspaceId)
  const workspaceError = useWorkspacesStore((s) => s.error)
  const clearWorkspaceError = useWorkspacesStore((s) => s.clearError)
  const setActiveWorkspace = useWorkspacesStore((s) => s.setActiveWorkspace)
  const registerWorkspace = useWorkspacesStore((s) => s.registerWorkspace)
  const createWorkspace = useWorkspacesStore((s) => s.createWorkspace)
  const removeWorkspace = useWorkspacesStore((s) => s.removeWorkspace)

  const sessions = useTerminalsStore((s) => s.sessions)
  const terminalError = useTerminalsStore(s => s.error)
  const clearTerminalError = useTerminalsStore(s => s.clearError)
  const createTerminal = useTerminalsStore((s) => s.createTerminal)
  const manageSession = useTerminalsStore(s => s.manageSession)
  const [detailsId, setDetailsId] = useState<string | null>(null)
  const [bulkFailure, setBulkFailure] = useState(0)
  const [archiving, setArchiving] = useState(false)
  const sessionsById = useMemo(() => new Map(sessions.map(s => [s.sessionId, s])), [sessions])
  const inspected = detailsId ? sessionsById.get(detailsId) : undefined

  const catalog = useAgentsStore((s) => s.catalog)
  const loadCatalog = useAgentsStore((s) => s.loadCatalog)
  const hibernateSession = useAgentsStore((s) => s.hibernateSession)

  const bots = useBotsStore((s) => s.bots)
  const activeBotId = useBotsStore((s) => s.activeBotId)
  const creatingBot = useBotsStore((s) => s.creatingBot)
  const botError = useBotsStore((s) => s.error)
  const setActiveBot = useBotsStore((s) => s.setActiveBot)
  const createBot = useBotsStore((s) => s.createBot)
  const removeBot = useBotsStore((s) => s.removeBot)
  const clearBotError = useBotsStore((s) => s.clearError)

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
        setBotSettings(null)
        lastConversation.current.clear()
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
      ]).then(results => {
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
          if (event.payload.type === 'session.archived' || event.payload.type === 'session.restored') {
            setDetailsId(previous => previous === session.sessionId ? null : previous)
          }
          if (session.management === 'archived') {
            setPendingSession(previous => previous === session.sessionId ? null : previous)
          }
        } else if (event.payload.type === 'session.removed') {
          const { sessionId } = event.payload
          setPendingSession(previous => previous === sessionId ? null : previous)
          setDetailsId(previous => previous === sessionId ? null : previous)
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
    if (!remote) {
      if (sharedProtocolClient.getConfig().token) {
        void sharedProtocolClient.connect()
      } else {
        setShowConnModal(true)
      }
    }

    return () => {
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

  const selectedBotAgentEntry = pickDefaultCatalogEntry(structuredCatalog, pickedBotAgent)
  const botAgentKindInput = selectedBotAgentEntry?.kind

  const projectSessions = useMemo(
    () =>
      sessions.filter(
        (s) => s.workspaceId !== BOT_INTERNAL_WORKSPACE_ID && !s.botId
      ),
    [sessions]
  )

  const botArchives = sessions.filter(s => s.botId && s.management === 'archived')

  const botsById = useMemo(() => new Map(bots.map(bot => [bot.botId, bot])), [bots])
  const botsBySession = useMemo(() => {
    const map = new Map(bots.map(bot => [bot.mainSessionId, bot]))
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
  const workspacesById = useMemo(() => new Map(workspaces.map(ws => [ws.workspaceId, ws])), [workspaces])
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
    const list: Resource[] = workspaces.map(ws => ({
      kind: 'workspace', workspaceId: ws.workspaceId, title: ws.name
    }))
    for (const session of sessions) {
      if (session.management === 'archived') continue
      const { workspaceId, sessionId } = session
      const bot = botsBySession.get(sessionId)
      const workspace = workspacesById.get(workspaceId)
      if (!workspace && !bot) continue
      list.push({
        kind: session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty'),
        workspaceId, sessionId,
        tabScope: bot?.botId, scopeLabel: bot?.name,
        title: bot ? conversationLabel(session, bot) :
          (workspace!.name + ' · ' + (session.title || session.agentKind || sessionId))
      })
    }
    // Several PTYs can have the default title "Terminal". Disambiguate only collisions.
    const counts = new Map<string, number>()
    const key = (r: Resource) => JSON.stringify([r.tabScope, r.title])
    for (const r of list) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1)
    return list.map(r => counts.get(key(r))! > 1
      ? { ...r, title: r.title + ' · ' + (r.sessionId ?? r.workspaceId).slice(-6) }
      : r)
  }, [sessions, workspaces, workspacesById, botsBySession, t])

  const tools = useWorkbench(plugins, {
    trustedLocal: !remote && conn.serverInfo?.canManageLan === true,
    diagnostics: clientDiagnostics,
    resources,
    tabScope: activeBotId ?? undefined,
    tabActions: resource => {
      const bot = resource.sessionId && botsBySession.get(resource.sessionId)
      if (!bot) return null
      return <>
        <Button size="sm" variant="ghost" title={t('bot.newChat')} aria-label={t('bot.newChat')}
          onClick={() => { clearBotError(); setConversationTitle(''); setConversationBot(bot.botId) }}>
          <PlusIcon size={15} />
        </Button>
        <DropdownMenu trigger={<Button size="sm" variant="ghost">{t('bot.chats')}</Button>}
          items={conversations(bot.botId).map(s => ({
            id: s.sessionId, label: conversationLabel(s, bot) + ' · ' + agentStatusLabel(s.status, t),
            onSelect: () => { setActiveBot(bot.botId); tools.openSession(s.sessionId) }
          }))} />
        <Button size="sm" variant="ghost" title={t('session.details')}
          aria-label={t('session.details')} onClick={() => setDetailsId(resource.sessionId!)}>•••</Button>
      </>
    },
    workspaceId: activeBotId ? BOT_INTERNAL_WORKSPACE_ID : activeWorkspace?.workspaceId ?? null,
    storageKey: connectionKey ? layoutStorageKey(conn) : null,
    connectionKey
  })

  useEffect(() => {
    const id = tools.focusedSessionId
    const bot = id && botsBySession.get(id)
    if (bot && id) lastConversation.current.set(bot.botId, id)
  }, [tools.focusedSessionId, botsBySession])

  // A create RPC and its session.created notification may be delivered in either order.
  useEffect(() => {
    if (!pendingSession || !connectionKey) return
    if (sessionsById.get(pendingSession)?.management === 'archived') {
      setPendingSession(null)
      return
    }
    if (!resources.some(r => r.sessionId === pendingSession)) return
    tools.openSession(pendingSession)
    if (window.innerWidth < 760) setCollapsed(true)
    setPendingSession(null)
  }, [pendingSession, connectionKey, resources, sessionsById, tools.openSession])

  const addProjectModes = useMemo<readonly SegmentedOption<AddProjectMode>[]>(
    () => [
      { value: 'register', label: t('projectModal.openFolder') },
      { value: 'worktree', label: t('projectModal.newWorktree') }
    ],
    [t]
  )

  const connMeta = connectionTone(conn.state, t)

  const agentTarget = agentTargetId ? workspacesById.get(agentTargetId) : undefined
  const canCreateBot =
    botNameInput.trim().length > 0 &&
    Boolean(selectedBotAgentEntry?.installed) &&
    !creatingBot

  const handleOpenProjectModal = () => {
    clearWorkspaceError()
    setAddProjectMode('register')
    setShowWsModal(true)
  }

  const handleCloseProjectModal = () => {
    clearWorkspaceError()
    setShowWsModal(false)
  }

  const handleOpenCreateBotModal = () => {
    clearBotError()
    setPickedBotAgent(undefined)
    setShowBotModal(true)
    void loadCatalog()
  }

  const handleCreateBotSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canCreateBot || !botAgentKindInput) return
    clearBotError()
    const created = await createBot({
      name: botNameInput.trim(),
      purpose: botPurposeInput.trim() || undefined,
      agentKind: botAgentKindInput
    })
    if (created) {
      setActiveBot(created.botId)
      setPendingSession(created.mainSessionId)
      setShowBotModal(false)
      setBotNameInput('')
      setBotPurposeInput('')
    }
  }

  const handleSelectBot = (botId: string) => {
    setManagedSession(null)
    setActiveBot(botId)
    const bot = botsById.get(botId)
    if (bot) {
      const last = conversations(botId).find(s => s.sessionId === lastConversation.current.get(botId))
      tools.openSession(last?.sessionId ?? bot.mainSessionId)
    }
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

  function openBotSettings(bot: BotRecord, tab: BotTab = 'profile') {
    clearBotError()
    setBotSettings({ id: bot.botId, tab })
  }

  const handleOpenAgentModal = (target = activeWorkspaceId, parentId?: string) => {
    if (!target || !workspacesById.has(target) || !connectionKey) return
    useAgentsStore.getState().clearError()
    setWorkerParent(parentId)
    setAgentTargetId(target)
    setShowAgentModal(true)
    if (!parentId) handleSelectWorkspace(target)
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

  const handleSelectWorkspace = (workspaceId: string) => {
    setActiveBot(null)
    setActiveWorkspace(workspaceId)
  }

  const handleSelectSession = (sessionId: string, beside = false) => {
    setActiveBot(null)
    tools.openSession(sessionId, beside)
    if (window.innerWidth < 760) setCollapsed(true)
    const found = projectSessions.find((s) => s.sessionId === sessionId)
    if (found) {
      setActiveWorkspace(found.workspaceId)
    }
  }

  const renderProjectSession = (session: SessionRecord) => {
    const archived = session.management === 'archived'
    const status = session.status
    const isExited = status === 'exited'
    const dot = agentStatusIndicator(status)
    const statusTitle = agentStatusLabel(status, t)
    const pendingCount = session.pendingApprovalCount ?? (status === 'waiting_approval' ? 1 : 0)
    const sessionTitle = session.title || session.agentKind || session.sessionId
    const subtitle = formatSessionSubtitle(session, status, locale)
    const relativeTime = formatRelativeTime(
      session.updatedAtMs || session.createdAtMs,
      nowMs,
      locale
    )
    const available = tools.supports(session.runtimeKind ?? (session.agentMode === 'structured' ? 'structured' : 'pty'))
    const origin = session.createdBySessionId && sessionsById.get(session.createdBySessionId)
    const creatorBot = session.createdByBotId
      ? botsById.get(session.createdByBotId)
      : undefined

    return (
      <div
        key={session.sessionId}
        className={`hb-sidebar__row${
          session.sessionId === tools.focusedSessionId
            ? ' hb-sidebar__row--active'
            : ''
        }${isExited ? ' hb-sidebar__row--exited' : ''}`}
      >
        <button
          type="button"
          className="hb-sidebar__item"
          title={sessionTitle + " · " + subtitle + " · " + statusTitle}
          disabled={!archived && !available}
          onClick={event => archived ? setDetailsId(session.sessionId)
            : handleSelectSession(session.sessionId, event.shiftKey)}
        >
          <div className="hb-sidebar__item-main">
            <StatusDot tone={dot.tone} pulse={dot.pulse} title={statusTitle} />
            <div className="hb-sidebar__item-text">
              <div className="hb-sidebar__item-title-row">
                <span className="hb-sidebar__item-title">{sessionTitle}</span>
                <span className="hb-sidebar__item-time hb-tabular">
                  {relativeTime}
                </span>
              </div>
            </div>
          </div>
          <div className="hb-sidebar__item-badges">
            {session.createdByBotId ? (
              <Tooltip
                content={t('sidebar.createdByBotTooltip', {
                  name: (creatorBot?.name ?? session.createdByBotId) + ' · ' +
                    (origin ? origin.title : session.createdBySessionId ?? t('bot.unknownOrigin'))
                })}
              >
                <span>
                  <Badge variant="accent">{t('sidebar.createdByBotBadge')}</Badge>
                </span>
              </Tooltip>
            ) : null}
            {!archived && pendingCount > 0 ? (
              <span title={t('history.pendingCount', { count: pendingCount })}><Badge variant="warning">{pendingCount}</Badge></span>
            ) : null}
          </div>
        </button>
        {!archived && (
          <button
            type="button"
            className="hb-sidebar__remove-btn hb-sidebar__beside"
            aria-label={t('layout.beside') + ' · ' + sessionTitle}
            disabled={!available}
            title={t('layout.beside')}
            onClick={() => handleSelectSession(session.sessionId, true)}
          >
            <SplitRightIcon size={14} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="hb-sidebar__remove-btn hb-sidebar__details"
          aria-label={t('session.manage', { title: sessionTitle })}
          title={t('session.details')}
          onClick={() => setDetailsId(session.sessionId)}
        >
          •••
        </button>
      </div>
    )
  }

  const handleArchiveExited = async (ids: readonly string[]) => {
    if (archiving) return
    setArchiving(true)
    setBulkFailure(0)
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const results = await Promise.all(ids.map(id => manageSession(id, { action: 'archive' })))
    if (connection === sharedProtocolClient.getConnectionSnapshot()) {
      setBulkFailure(results.filter(res => !res.ok).length)
    }
    setArchiving(false)
  }

  const handleRequestRemoveWorkspace = (ws: WorkspaceInfo) => {
    clearWorkspaceError()
    setWorkspaceToRemove(ws)
  }

  const handleConfirmRemoveWorkspace = async () => {
    if (!workspaceToRemove) return
    const targetId = workspaceToRemove.workspaceId
    const ok = await removeWorkspace(targetId)
    if (ok) {
      setWorkspaceToRemove(null)
    }
  }

  const handleConnectSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const res = await sharedProtocolClient.connect({
      wsUrl: wsUrlInput.trim(),
      token: tokenInput.trim()
    })
    if (res.ok) {
      setShowConnModal(false)
    }
  }

  const handleAddProjectSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedPath = repoPathInput.trim()
    if (!trimmedPath) return

    clearWorkspaceError()
    if (addProjectMode === 'register') {
      const created = await registerWorkspace({
        repoPath: trimmedPath,
        name: wsNameInput.trim() || undefined
      })
      if (created) {
        setActiveBot(null)
        setShowWsModal(false)
        setWsNameInput('')
        setBaseRefInput('')
      }
      return
    }

    const trimmedName = wsNameInput.trim()
    if (!trimmedName) return
    const created = await createWorkspace({
      repoPath: trimmedPath,
      name: trimmedName,
      baseRef: baseRefInput.trim() || undefined
    })
    if (created) {
      setActiveBot(null)
      setShowWsModal(false)
      setWsNameInput('')
      setBaseRefInput('')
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

  const canSubmitProject =
    addProjectMode === 'register'
      ? repoPathInput.trim().length > 0
      : repoPathInput.trim().length > 0 && wsNameInput.trim().length > 0

  const resolveLocalImageUrl = useCallback(
    (localPath: string): string | null => {
      const cfg = sharedProtocolClient.getConfig()
      return buildLocalImagePreviewUrl(
        { wsUrl: conn.wsUrl || cfg.wsUrl, token: cfg.token },
        localPath
      )
    },
    [conn.wsUrl, conn.state]
  )

  const presentation = (sessionId: string): Partial<AgentChatPaneProps> => {
    const selectedBot = botsBySession.get(sessionId)
    const session = sessionsById.get(sessionId)
    if (!selectedBot) {
      const ws = session && workspacesById.get(session.workspaceId)
      return {
        record: session, sessionTitle: session?.title, workspaceName: ws?.name, resolveLocalImageUrl,
        onLaunchAgent: ws ? () => handleOpenAgentModal(ws.workspaceId) : undefined
      }
    }
    const selectedBotManagedSessions = projectSessions
      .filter(s => s.createdBySessionId === sessionId && s.management !== 'archived')
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    return {
      record: session, sessionTitle: selectedBot.name,
      sessionSubtitle: selectedBot.agentKind + ' · ' + session?.title,
      emptyDescription: t('bot.emptyDesc'),
      starterPromptKeys: BOT_STARTER_KEYS,
      resolveLocalImageUrl,
      extraHeaderActions: (
        <>
          <DropdownMenu trigger={
            <Button size="sm" variant="secondary" disabled={!workspaces.length} title={t('bot.startWorker')}>
              <PlusIcon size={14} /> Worker
            </Button>
          } items={workspaces.map(ws => ({
            id: ws.workspaceId, label: ws.name, onSelect: () => handleOpenAgentModal(ws.workspaceId, sessionId)
          }))} />
          <Popover
            open={managedSession === sessionId}
            onOpenChange={open => setManagedSession(open ? sessionId : null)}
            align="end"
            side="bottom"
            className="hb-bot-managed-popover"
            trigger={
              <Button size="sm" variant="secondary">
                <LayersIcon size={12} strokeWidth={1.8} />
                <span>
                  {t('bot.managedButton', { count: selectedBotManagedSessions.length })}
                </span>
              </Button>
            }
          >
            <div className="hb-bot-managed">
              <div className="hb-bot-managed__header">
                <span>{t('bot.managedTitle')}</span>
                <Badge variant="neutral">{selectedBotManagedSessions.length}</Badge>
              </div>
              {selectedBotManagedSessions.length === 0 ? (
                <p className="hb-bot-managed__empty">{t('bot.managedEmpty')}</p>
              ) : (
                <div className="hb-bot-managed__list">
                  {selectedBotManagedSessions.map((ms) => {
                    const msStatus = ms.status
                    const dot = agentStatusIndicator(msStatus)
                    const statusText = agentStatusLabel(msStatus, t)
                    const project = workspacesById.get(ms.workspaceId)
                    const canHibernateChild = ms.capabilities?.includes('hibernate')

                    return (
                      <div key={ms.sessionId} className="hb-bot-managed__row">
                        <div className="hb-bot-managed__meta">
                          <div className="hb-bot-managed__title-row">
                            <StatusDot
                              tone={dot.tone}
                              pulse={dot.pulse}
                              title={statusText}
                            />
                            <span className="hb-bot-managed__title" title={ms.title}>
                              {ms.title || ms.sessionId}
                            </span>
                          </div>
                          <span className="hb-bot-managed__sub">
                            {project?.name ?? ms.workspaceId} · {statusText}
                          </span>
                        </div>
                        <div className="hb-bot-managed__actions">
                          {canHibernateChild ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => void hibernateSession(ms.sessionId)}
                            >
                              {t('chat.hibernate')}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              setManagedSession(null)
                              handleSelectSession(ms.sessionId)
                            }}
                          >
                            {t('common.open')}
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </Popover>

          <Tooltip content={t('bot.memoryButtonTitle')}>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => openBotSettings(selectedBot, 'memory')}
            >
              <BrainIcon size={12} strokeWidth={1.8} />
              <span>{t('bot.memoryButton')}</span>
            </Button>
          </Tooltip>
        </>
      )
    }
  }

  const pendingTotal = sessions.reduce((total, session) => total +
    (session.pendingApprovalCount ?? (session.status === 'waiting_approval' ? 1 : 0)), 0)
  const botMain = botToRemove && sessionsById.get(botToRemove.mainSessionId)
  const extraChat = botToRemove && conversations(botToRemove.botId).find(s => s.sessionId !== botToRemove.mainSessionId)
  const botNeedsStop = botMain?.capabilities?.includes('stop') && !botMain.capabilities.includes('hibernate')
  const editingBot = bots.find(bot => bot.botId === botSettings?.id)

  return (
    <TooltipProvider>
      <div className="hb-shell">
        <header className="hb-topbar">
          <div className="hb-topbar__brand">
            <Button size="sm" variant="ghost" aria-expanded={!collapsed} aria-controls="hb-sidebar"
              aria-label={t(collapsed ? 'layout.expand' : 'layout.collapse')}
              onClick={() => setCollapsed(value => !value)}>
              <SidebarIcon size={16} aria-hidden />
              {collapsed && pendingTotal > 0 &&
                <span title={t('history.pendingCount', { count: pendingTotal })}>
                  <Badge variant="warning">{pendingTotal}</Badge>
                </span>}
            </Button>
            <span className="hb-topbar__logo">
              <HarborMark />
            </span>
            <span className="hb-topbar__name">Harbors</span>
          </div>

          <div className="hb-topbar__right">
            {tools.menu}
            <SettingsPanel onConnection={remote ? undefined : () => setShowConnModal(true)} />
            {!remote && conn.state === 'connected' && conn.serverInfo?.canManageLan === true && (
              <LanManager />
            )}
            {remote ? (
              <span className="hb-topbar__status" role="status" aria-label={connMeta.label}>
                <StatusDot tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label} />
                <span>{connMeta.label}</span>
              </span>
            ) : <Button size="sm" variant="secondary" aria-label={connMeta.label} onClick={() => setShowConnModal(true)}>
              <StatusDot tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label} />
              <span>{connMeta.label}</span>
            </Button>}
          </div>
        </header>

        {remote && conn.state !== 'connected' ? (
          <Banner layout="strip" variant="warning">{t('lan.reconnecting')}</Banner>
        ) : conn.state !== 'connected' ? (
          <Banner
            layout="strip"
            variant={conn.state === 'error' ? 'danger' : 'warning'}
            action={
              <>
                <Button size="sm" variant="secondary" onClick={() => setShowConnModal(true)}>
                  {t('conn.settings')}
                </Button>
                <Button size="sm" variant="primary" onClick={() => void sharedProtocolClient.connect()}>
                  {t('conn.reconnect')}
                </Button>
              </>
            }
          >
            {conn.error
              ? t('conn.bannerError', { error: conn.error })
              : t('conn.bannerDisconnected', { wsUrl: conn.wsUrl })}
          </Banner>
        ) : null}

        {syncFailed && (
          <Banner variant="danger" layout="strip" action={
            <Button size="sm" onClick={() => {
              if (remote) sharedProtocolClient.disconnect()
              else void sharedProtocolClient.connect()
            }}>{t('conn.reconnect')}</Button>
          }>{t('layout.syncFailed')}</Banner>
        )}
        {connectionKey && terminalError && (
          <Banner variant="danger" layout="strip" action={
            <Button size="sm" onClick={clearTerminalError}>{t('common.dismiss')}</Button>
          }>{terminalError}</Banner>
        )}
        {bulkFailure > 0 && (
          <Banner variant="danger" layout="strip" action={
            <Button size="sm" onClick={() => setBulkFailure(0)}>{t('common.dismiss')}</Button>
          }>{t('session.archiveFailed', { count: bulkFailure })}</Banner>
        )}
        <div className="hb-workspace-body">
          {!collapsed && <button type="button" className="hb-sidebar-scrim" aria-label={t('layout.collapse')}
            onClick={() => setCollapsed(true)} />}
          <aside id="hb-sidebar" className="hb-sidebar" hidden={collapsed} inert={!connectionKey}>
            <div className="hb-sidebar__section">
              <div className="hb-sidebar__header">
                <span className="hb-sidebar__heading">
                  <BotIcon size={12} strokeWidth={1.9} />
                  <span>{t('sidebar.bots')}</span>
                  <span className="hb-sidebar__count hb-tabular">{bots.length}</span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!connectionKey || !tools.supports('structured')}
                  onClick={handleOpenCreateBotModal}
                >
                  {t('sidebar.addBot')}
                </Button>
              </div>
              <div className="hb-sidebar__list">
                {bots.length === 0 && !botArchives.length ? (
                  <EmptyState
                    compact
                    title={t('sidebar.noBotsTitle')}
                    description={t('sidebar.noBotsDesc')}
                  />
                ) : (
                  bots.map((bot) => {
                    const botSessionRecord = conversations(bot.botId).find(s =>
                      s.sessionId === tools.focusedSessionId) ?? sessionsById.get(bot.mainSessionId)
                    const status = botSessionRecord?.status ?? 'idle'
                    const dot = agentStatusIndicator(status)
                    const statusTitle = agentStatusLabel(status, t)
                    const managedCount = managedCountByBot.get(bot.botId) ?? 0
                    const pending = conversations(bot.botId).reduce((n, s) =>
                      n + (s.pendingApprovalCount ?? (s.status === 'waiting_approval' ? 1 : 0)), 0)
                    const botSubtitle =
                      managedCount > 0
                        ? t('sidebar.botManagedCount', {
                            agentKind: bot.agentKind,
                            count: managedCount
                          })
                        : t('sidebar.botSubtitleIdle', { agentKind: bot.agentKind })

                    return (
                      <div
                        key={bot.botId}
                        className={`hb-sidebar__row${
                          botsBySession.get(tools.focusedSessionId ?? '')?.botId === bot.botId ? ' hb-sidebar__row--active' : ''
                        }`}
                      >
                        <button
                          type="button"
                          className="hb-sidebar__item"
                          disabled={!tools.supports('structured')}
                          onClick={() => handleSelectBot(bot.botId)}
                        >
                          <div className="hb-sidebar__item-main">
                            <StatusDot tone={dot.tone} pulse={dot.pulse} title={statusTitle} />
                            <div className="hb-sidebar__item-text" title={bot.purpose}>
                              <span className="hb-sidebar__item-title">{bot.name}</span>
                              <span className="hb-sidebar__item-sub">{pending > 0
                                ? <Badge variant="warning">{t('history.pendingCount', { count: pending })}</Badge>
                                : botSubtitle}</span>
                            </div>
                          </div>
                        </button>
                        <Button variant="ghost" size="sm" className="hb-bot-settings-button"
                          aria-label={t('bot.settingsTitle', { name: bot.name })} title={t('bot.settings')}
                          onClick={() => openBotSettings(bot)}>
                          <SettingsIcon size={15} aria-hidden />
                        </Button>
                        {botSessionRecord && (
                          <button type="button" className="hb-sidebar__remove-btn hb-sidebar__details"
                            aria-label={t('session.manage', { title: bot.name })} title={t('session.details')}
                            onClick={() => setDetailsId(botSessionRecord.sessionId)}>•••</button>
                        )}
                        <button
                          type="button"
                          className="hb-sidebar__remove-btn"
                          aria-label={t('sidebar.removeBotAria', { name: bot.name })}
                          title={t('sidebar.removeBotTitle', { name: bot.name })}
                          onClick={() => handleRequestRemoveBot(bot)}
                        >
                          ×
                        </button>
                      </div>
                    )
                  })
                )}
                {botArchives.length > 0 && (
                  <Disclosure summary={t('session.archivedBots')} trailing={botArchives.length}>
                    {botArchives.map(session => (
                      <div className="hb-sidebar__row" key={session.sessionId}>
                        <button className="hb-sidebar__item" onClick={() => setDetailsId(session.sessionId)}>
                          <span className="hb-sidebar__item-title">{botsBySession.get(session.sessionId)?.name ?? session.botId} · {session.title}</span>
                        </button>
                      </div>
                    ))}
                  </Disclosure>
                )}
              </div>
            </div>

            <div className="hb-sidebar__divider" />

            <ProjectTree
              workspaces={workspaces}
              sessions={projectSessions}
              selectedId={activeBotId === null ? activeWorkspaceId : null}
              canCreateTerminal={Boolean(connectionKey) && tools.supports('pty')}
              canCreateAgent={Boolean(connectionKey) && tools.supports('structured')}
              archiving={archiving}
              onAdd={handleOpenProjectModal}
              onSelect={handleSelectWorkspace}
              onRemove={handleRequestRemoveWorkspace}
              onTerminal={handleNewTerminal}
              onAgent={handleOpenAgentModal}
              onArchive={handleArchiveExited}
              renderSession={renderProjectSession}
            />
          </aside>

          <main className="hb-main" inert={!connectionKey}>
            <SessionPresentation.Provider value={presentation}>
              {tools.panel ?? (workspaces.length === 0 ? (
                <div className="hb-welcome">
                  <EmptyState
                    icon={<HarborMark />}
                    title={t('welcome.title')}
                    description={t('welcome.desc')}
                    actions={
                      <div className="hb-welcome__actions">
                        <Button
                          size="md"
                          variant="primary"
                          disabled={conn.state !== 'connected'}
                          onClick={handleOpenProjectModal}
                        >
                          {t('welcome.openProject')}
                        </Button>
                        <Button
                          size="md"
                          variant="secondary"
                          disabled={!connectionKey || !tools.supports('structured')}
                          onClick={handleOpenCreateBotModal}
                        >
                          {t('welcome.createBot')}
                        </Button>
                      </div>
                    }
                  />
                </div>
              ) : (
                <Panel
                  title={activeWorkspace?.name ?? t('sidebar.sessions')}
                  subtitle={activeWorkspace?.path}
                >
                  <div className="hb-welcome">
                    <EmptyState
                      icon={<HarborMark />}
                      title={t('projectEmpty.noSessionTitle')}
                      description={t('projectEmpty.noSessionDesc', {
                        name: activeWorkspace?.name ?? ''
                      })}
                      actions={
                        <div className="hb-welcome__actions">
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={!activeWorkspaceId || !connectionKey || !tools.supports('structured')}
                            onClick={() => handleOpenAgentModal()}
                          >
                            {t('sidebar.addAgent')}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={!activeWorkspaceId || !connectionKey || !tools.supports('pty')}
                            onClick={() => void handleNewTerminal()}
                          >
                            {t('sidebar.addTerm')}
                          </Button>
                        </div>
                      }
                    />
                  </div>
                </Panel>
              ))}
            </SessionPresentation.Provider>
          </main>
        </div>

        {connectionKey && inspected && (
          <SessionDetails key={inspected.sessionId + inspected.management} session={inspected}
            isMain={botsBySession.get(inspected.sessionId)?.mainSessionId === inspected.sessionId}
            origin={inspected.createdByBotId ? [
              botsById.get(inspected.createdByBotId)?.name ?? inspected.createdByBotId,
              inspected.createdBySessionId ? sessionsById.get(inspected.createdBySessionId)?.title ??
                inspected.createdBySessionId : t('bot.unknownOrigin')
            ].join(' · ') : undefined}
            workspace={botsBySession.get(inspected.sessionId)?.name ?? workspacesById.get(inspected.workspaceId)?.name ?? t('sidebar.bots')}
            onClose={() => setDetailsId(previous => previous === inspected.sessionId ? null : previous)} />
        )}

        <Modal
          open={!remote && showConnModal}
          onClose={() => setShowConnModal(false)}
          title={t('conn.modalTitle')}
          size="sm"
          onSubmit={(e) => void handleConnectSubmit(e)}
          footer={
            <>
              {conn.state === 'connected' ? (
                <Button
                  variant="danger"
                  onClick={() => {
                    sharedProtocolClient.disconnect()
                    setShowConnModal(false)
                  }}
                >
                  {t('conn.disconnect')}
                </Button>
              ) : null}
              <Button variant="ghost" onClick={() => setShowConnModal(false)}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" type="submit">
                {t('conn.connect')}
              </Button>
            </>
          }
        >
          <Field label={t('conn.wsUrlLabel')} htmlFor="hb-conn-ws-url" required>
            <Input
              id="hb-conn-ws-url"
              monospace
              value={wsUrlInput}
              onChange={(e) => setWsUrlInput(e.target.value)}
              placeholder={t('conn.wsUrlPlaceholder')}
              required
            />
          </Field>
          <Field
            label={t('conn.tokenLabel')}
            htmlFor="hb-conn-token"
            hint={t('conn.tokenHint')}
            required
          >
            <Input
              id="hb-conn-token"
              type="password"
              monospace
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder={t('conn.tokenPlaceholder')}
              required
            />
          </Field>
          {conn.error ? <Banner variant="danger">{conn.error}</Banner> : null}
        </Modal>

        <Modal
          open={showWsModal}
          onClose={handleCloseProjectModal}
          title={t('projectModal.title')}
          size="sm"
          onSubmit={(e) => void handleAddProjectSubmit(e)}
          footer={
            <>
              <Button variant="ghost" onClick={handleCloseProjectModal}>
                {t('common.cancel')}
              </Button>
              <Button variant="primary" type="submit" disabled={!canSubmitProject}>
                {addProjectMode === 'register'
                  ? t('projectModal.openFolder')
                  : t('projectModal.createWorktree')}
              </Button>
            </>
          }
        >
          <SegmentedControl
            ariaLabel={t('projectModal.modeAria')}
            fullWidth
            options={addProjectModes}
            value={addProjectMode}
            onChange={(nextMode) => {
              clearWorkspaceError()
              setAddProjectMode(nextMode)
            }}
          />

          <p className="hb-modal-mode-hint">
            {addProjectMode === 'register'
              ? t('projectModal.registerHint')
              : t('projectModal.worktreeHint')}
          </p>

          {addProjectMode === 'register' ? (
            <>
              <Field label={t('projectModal.folderPathLabel')} htmlFor="hb-ws-repo-path" required>
                <DirectoryInput
                  value={repoPathInput}
                  onChange={setRepoPathInput}
                  placeholder={t('projectModal.folderPathPlaceholder')}
                  canBrowse={!remote && conn.serverInfo?.canManageLan === true}
                />
              </Field>
              <Field
                label={t('projectModal.displayNameLabel')}
                htmlFor="hb-ws-name"
                hint={t('projectModal.displayNameHint')}
              >
                <Input
                  id="hb-ws-name"
                  value={wsNameInput}
                  onChange={(e) => setWsNameInput(e.target.value)}
                  placeholder={t('projectModal.displayNamePlaceholder')}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label={t('projectModal.repoPathLabel')} htmlFor="hb-ws-repo-path" required>
                <DirectoryInput
                  value={repoPathInput}
                  onChange={setRepoPathInput}
                  placeholder={t('projectModal.repoPathPlaceholder')}
                  canBrowse={!remote && conn.serverInfo?.canManageLan === true}
                />
              </Field>
              <Field label={t('projectModal.branchNameLabel')} htmlFor="hb-ws-name" required>
                <Input
                  id="hb-ws-name"
                  monospace
                  value={wsNameInput}
                  onChange={(e) => setWsNameInput(e.target.value)}
                  placeholder={t('projectModal.branchNamePlaceholder')}
                  required
                />
              </Field>
              <Field
                label={t('projectModal.baseBranchLabel')}
                htmlFor="hb-ws-base-ref"
                hint={t('projectModal.baseBranchHint')}
              >
                <Input
                  id="hb-ws-base-ref"
                  monospace
                  value={baseRefInput}
                  onChange={(e) => setBaseRefInput(e.target.value)}
                  placeholder={t('projectModal.baseBranchPlaceholder')}
                />
              </Field>
            </>
          )}

          {workspaceError ? <Banner variant="danger">{workspaceError}</Banner> : null}
        </Modal>

        <Modal
          open={workspaceToRemove !== null}
          onClose={() => {
            clearWorkspaceError()
            setWorkspaceToRemove(null)
          }}
          title={t('removeProjectModal.title')}
          subtitle={workspaceToRemove?.name}
          surface="security"
          size="sm"
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  clearWorkspaceError()
                  setWorkspaceToRemove(null)
                }}
              >
                {t('common.cancel')}
              </Button>
              <Button variant="danger" onClick={() => void handleConfirmRemoveWorkspace()}>
                {t('common.remove')}
              </Button>
            </>
          }
        >
          {workspaceToRemove ? (
            <p className="hb-confirm-copy">
              {workspaceToRemove.isMainWorktree
                ? t('removeProjectModal.mainCopy', { name: workspaceToRemove.name })
                : t('removeProjectModal.worktreeCopy', {
                    name: workspaceToRemove.name,
                    branch: workspaceToRemove.branch
                  })}
            </p>
          ) : null}
          {workspaceError ? <Banner variant="danger">{workspaceError}</Banner> : null}
        </Modal>

        {/* Create Multi-Bot Modal */}
        <Modal
          open={showBotModal}
          onClose={() => setShowBotModal(false)}
          title={t('botModal.title')}
          size="md"
          onSubmit={(e) => void handleCreateBotSubmit(e)}
          footer={
            <>
              <Button
                variant="ghost"
                disabled={creatingBot}
                onClick={() => setShowBotModal(false)}
              >
                {t('common.cancel')}
              </Button>
              <Button variant="primary" type="submit" disabled={!canCreateBot}>
                {creatingBot ? t('botModal.creating') : t('botModal.title')}
              </Button>
            </>
          }
        >
          <p className="hb-modal-mode-hint">{t('botModal.hint')}</p>

          <Field label={t('botModal.nameLabel')} htmlFor="hb-bot-name" required>
            <Input
              id="hb-bot-name"
              value={botNameInput}
              onChange={(e) => setBotNameInput(e.target.value)}
              placeholder={t('botModal.namePlaceholder')}
              required
            />
          </Field>

          <Field
            label={t('botModal.purposeLabel')}
            htmlFor="hb-bot-purpose"
            hint={t('botModal.purposeHint')}
          >
            <Textarea
              id="hb-bot-purpose"
              autoResize
              rows={2}
              value={botPurposeInput}
              onChange={(e) => setBotPurposeInput(e.target.value)}
              placeholder={t('botModal.purposePlaceholder')}
            />
          </Field>

          <Field label={t('botModal.agentLabel')} required>
            <AgentPicker catalog={structuredCatalog} selected={selectedBotAgentEntry}
              label={t('botModal.agentLabel')} onSelect={entry => setPickedBotAgent(entry.kind)} />
          </Field>

          {selectedBotAgentEntry && !selectedBotAgentEntry.installed ? (
            <Banner
              variant="warning"
              title={t('agentModal.notInstalledTitle', {
                name: selectedBotAgentEntry.displayName
              })}
            >
              {selectedBotAgentEntry.installHint ?? selectedBotAgentEntry.defaultCommand}
            </Banner>
          ) : null}

          {botError ? <Banner variant="danger">{botError}</Banner> : null}
        </Modal>

        {/* Remove Bot Confirmation Modal */}
        <Modal
          open={botToRemove !== null}
          onClose={() => {
            clearBotError()
            setBotToRemove(null)
          }}
          title={t('removeBotModal.title')}
          subtitle={botToRemove?.name}
          surface="security"
          size="sm"
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  clearBotError()
                  setBotToRemove(null)
                }}
              >
                {t('common.cancel')}
              </Button>
              {extraChat || (botNeedsStop && botMain) ? (
                <Button onClick={() => {
                  setBotToRemove(null)
                  setDetailsId((extraChat || botMain)!.sessionId)
                }}>{t('session.details')}</Button>
              ) : (
                <Button variant="danger" onClick={() => void handleConfirmRemoveBot()}>
                  {t('common.remove')}
                </Button>
              )}
            </>
          }
        >
          {extraChat ? <Banner variant="warning">{t('bot.archiveOthers')}</Banner> : botNeedsStop ? <Banner variant="warning">{t('session.botOwner')}</Banner> : botToRemove ? (
            <p className="hb-confirm-copy">
              {t('removeBotModal.copy', { name: botToRemove.name })}
            </p>
          ) : null}
          {botError ? <Banner variant="danger">{botError}</Banner> : null}
        </Modal>

        {editingBot && botSettings && (
          <BotSettings key={editingBot.botId} bot={editingBot} initialTab={botSettings.tab}
            onClose={() => { clearBotError(); setBotSettings(null) }} />
        )}

        {conversationBot && botsById.has(conversationBot) && (
          <Modal open size="sm" title={t('bot.newChat')} subtitle={botsById.get(conversationBot)?.name}
            onClose={() => { if (!addingConversation) setConversationBot(undefined) }}
            onSubmit={async e => {
              e.preventDefault()
              if (addingConversation) return
              setAddingConversation(true)
              try {
                const created = await useBotsStore.getState().createConversation(conversationBot, conversationTitle.trim())
                if (!created) return
                setConversationBot(undefined)
                setActiveBot(conversationBot)
                setPendingSession(created.sessionId)
              } finally { setAddingConversation(false) }
            }}
            footer={<Button type="submit" variant="primary" disabled={addingConversation}>{t('bot.newChat')}</Button>}>
            <Field label={t('session.title')} htmlFor="bot-conversation">
              <Input id="bot-conversation" value={conversationTitle} maxLength={120}
                placeholder={t('bot.newChat')} onChange={e => setConversationTitle(e.target.value)} />
            </Field>
            {botError && <Banner variant="danger">{botError}</Banner>}
          </Modal>
        )}
        {agentTarget && (
          <AgentLauncher key={agentTarget.workspaceId + ':' + (workerParent ?? '')} parentId={workerParent} workspace={agentTarget} open={showAgentModal}
            connected={Boolean(connectionKey)} nowMs={nowMs} supports={tools.supports}
            onClose={() => setShowAgentModal(false)} onCreated={handleAgentCreated} />
        )}
      </div>
    </TooltipProvider>
  )
}
