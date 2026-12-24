import { useModelCatalog } from '../../state-settings/index.js'
import {
  enginePermissionChoices,
  normalizePermissionTier,
  resourceHost
} from '@harbor/contracts'
import type {
  AgentCatalogEntry,
  AgentConfigOption,
  AgentKind,
  AgentModelOptions,
  AgentStatus,
  PermissionTier,
  SessionId,
  SessionRecord
} from '@harbor/contracts'
import { useEffect, useState, type ReactNode } from 'react'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  HistoryPager,
  Panel,
  PastApprovals,
  StatusDot,
  useOverlayHistory,
  useT,
  type I18nKey
} from '../../design-system/index.js'
import { formatRejectedAdapterOptions } from '../../agent-ui/index.js'
import {
  beginDraftSend,
  cancelDraftSend,
  useAgentsStore,
  useSessionQueue,
  useTextDraft,
  type ChatAttachmentRef
} from '../../state-agents/index.js'
import { ArrowDownIcon, mapStatus, SparkIcon } from './chat-helpers.js'
import { ComposerDock } from './ComposerDock.js'
import { isImeComposing, type BotContextMentionTarget } from './composer-ux.js'
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.js'
import { SideChatDrawer } from './SideChatDrawer.js'
import { TurnView, type MessageQuotePayload } from './TurnView.js'
import {
  buildSideContextSummary,
  createQuoteItem,
  formatPromptWithQuotes,
  truncateExcerpt,
  type ChatQuoteItem
} from './quote-helpers.js'
import { useChatScroll } from './use-chat-scroll.js'
import './agent-chat.css'

export interface CreateSideChatInput {
  readonly parentSessionId: SessionId
  readonly title?: string
  readonly agentKind?: AgentKind
  readonly model?: string
  readonly effort?: string
}

export interface AgentChatPaneProps {
  readonly onProjectStarted?: (record: SessionRecord) => void
  readonly runDefaults?: { model?: string; effort?: string; safetyMode?: PermissionTier }
  readonly remoteCatalog?: readonly AgentCatalogEntry[]
  readonly modelOptions?: readonly AgentModelOptions[]
  readonly sessionId: SessionId | null
  readonly hostOffline?: boolean
  readonly visible?: boolean
  readonly focused?: boolean
  readonly record?: SessionRecord
  readonly sessionTitle?: string
  readonly sessionSubtitle?: string
  readonly workspaceName?: string
  readonly extraHeaderActions?: ReactNode
  readonly composerPerch?: ReactNode
  readonly emptyDescription?: string
  readonly starterPromptKeys?: readonly I18nKey[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly workerAction?: (worker: string) => (() => void) | undefined
  readonly onContinueInterrupted?: (resumeChat: () => void) => void
  readonly onLaunchAgent?: () => void
  readonly onImportExternal?: () => void
  readonly botMentionTargets?: readonly BotContextMentionTarget[]
  readonly sideSessions?: readonly SessionRecord[]
  readonly onCreateSideChat?: (input: CreateSideChatInput) => Promise<SessionRecord | null>
  readonly onPromoteSideChat?: (sideSessionId: SessionId) => Promise<void>
  readonly onDeleteSideChat?: (sideSessionId: SessionId) => Promise<void>
  readonly onArchiveSideChat?: (sideSessionId: SessionId) => Promise<void>
}

const STARTER_PROMPT_KEYS: readonly I18nKey[] = [
  'chat.starter1',
  'chat.starter2',
  'chat.starter3'
]

export function AgentChatPane(props: AgentChatPaneProps) {
  // Local drafts, scroll pinning and pending sends belong to this session.
  return <SessionChat key={props.sessionId} {...props} />
}

function SessionChat({
  runDefaults,
  onProjectStarted,
  remoteCatalog,
  modelOptions,
  sessionId,
  hostOffline = false,
  visible = true,
  focused = true,
  record,
  sessionTitle,
  sessionSubtitle,
  workspaceName,
  extraHeaderActions,
  composerPerch,
  emptyDescription,
  starterPromptKeys = STARTER_PROMPT_KEYS,
  resolveLocalImageUrl,
  loadLocalImageUrl,
  botMentionTargets,
  sideSessions = [],
  onCreateSideChat,
  onPromoteSideChat,
  onDeleteSideChat,
  onArchiveSideChat,
  workerAction, onLaunchAgent, onImportExternal, onContinueInterrupted
}: AgentChatPaneProps) {
  const t = useT()
  const agentSession = useAgentsStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const prefillStatus: AgentStatus = record?.capabilities
    ? record.status
    : (agentSession?.status ?? record?.status ?? 'idle')
  const prefillTurnsCount = agentSession?.turns.length ?? 0
  const allowTaskPrefill =
    Boolean(sessionId) &&
    prefillStatus === 'dormant' &&
    agentSession?.status !== 'running' &&
    !record?.externalSessionId &&
    !record?.resumable &&
    prefillTurnsCount === 0
  const invalidateTaskPrefill =
    Boolean(sessionId) &&
    (prefillTurnsCount > 0 ||
      Boolean(record?.externalSessionId) ||
      Boolean(record?.resumable) ||
      prefillStatus === 'running' ||
      agentSession?.status === 'running')
  const { text: draft, change: setDraft, sent } = useTextDraft(sessionId, visible, {
    allowTaskPrefill,
    invalidateTaskPrefill
  })
  const [quotes, setQuotes] = useState<readonly ChatQuoteItem[]>([])
  const [focusSignal, setFocusSignal] = useState(0)
  const [sideOpen, setSideOpen] = useState(false)
  const [createdSideSession, setCreatedSideSession] = useState<SessionRecord | null>(null)
  const [sideDraft, setSideDraft] = useState('')
  const [sideQuotes, setSideQuotes] = useState<readonly ChatQuoteItem[]>([])
  const [sideFocusSignal, setSideFocusSignal] = useState(0)
  const [creatingSide, setCreatingSide] = useState(false)

  useOverlayHistory(Boolean(visible && sideOpen), () => {
    setSideOpen(false)
    return true
  })

  const activeSideRecord = sideSessions[0] ?? createdSideSession
  const activeSideId = activeSideRecord?.sessionId ?? null
  const sideLiveState = useAgentsStore((s) => (activeSideId ? s.bySession[activeSideId] : undefined))
  const sidePendingApprovals =
    (activeSideRecord?.pendingApprovalCount ?? 0) +
    (sideLiveState?.approvals.filter((a) => a.status === 'pending').length ?? 0)
  const sideStatus = activeSideRecord
    ? activeSideRecord.capabilities
      ? activeSideRecord.status
      : (sideLiveState?.status ?? 'idle')
    : 'idle'

  useEffect(() => {
    if (sideSessions.length > 0 && createdSideSession) {
      setCreatedSideSession(null)
    }
  }, [sideSessions.length, createdSideSession])

  const busy = useAgentsStore((s) => (sessionId ? Boolean(s.busyBySession[sessionId]) : false))
  const updatingConfig = useAgentsStore((s) =>
    sessionId ? Boolean(s.updatingConfigBySession[sessionId]) : false
  )
  const catalog = useAgentsStore((s) => s.catalog)
  const sessionHost = resourceHost(sessionId)
  const rejectedForHost = useAgentsStore(
    (s) => s.pluginsByHost[sessionHost]?.snapshot?.rejected
  )
  const unknown = useAgentsStore((s) => Boolean(sessionId && s.outcomeUnknownBySession[sessionId]))
  const sessionError = useAgentsStore((s) =>
    sessionId ? (s.errorBySession[sessionId] ?? null) : null
  )
  const sendTurn = useAgentsStore((s) => s.sendTurn)
  const approve = useAgentsStore((s) => s.approve)
  const setConfigOption = useAgentsStore((s) => s.setConfigOption)
  const clearSessionError = useAgentsStore((s) => s.clearSessionError)
  const history = useAgentsStore((s) => (sessionId ? s.historyBySession[sessionId] : undefined))
  const effectiveCatalog = remoteCatalog ?? catalog

  const {
    feedRef,
    showJumpButton,
    handleFeedScroll,
    handleJumpToLatest,
    pinToBottom,
    unpin
  } = useChatScroll(visible, agentSession?.lastSeq)

  useEffect(() => {
    if (sessionId && visible) return useAgentsStore.getState().retainHistory(sessionId, 'live')
  }, [sessionId, visible])

  const launchCatalog = useModelCatalog(resourceHost(sessionId ?? ''),
    visible && !hostOffline && record?.status === 'dormant' && !record.externalSessionId && !record.resumable
      ? modelOptions?.find(item => item.kind === record.agentKind) : undefined)

  if (!sessionId) {
    return (
      <Panel title={t('chat.title')}>
        <div className="hb-chat">
          <EmptyState
            icon={<SparkIcon />}
            title={t('chat.noSessionTitle')}
            description={t('chat.noSessionDesc')}
            actions={
              onLaunchAgent ? (
                <Button size="sm" variant="primary" onClick={onLaunchAgent}>
                  {t('chat.startAgent')}
                </Button>
              ) : undefined
            }
          />
        </div>
      </Panel>
    )
  }

  const capabilities = record?.capabilities
  const status: AgentStatus = capabilities ? record.status : (agentSession?.status ?? 'idle')
  const statusMeta = mapStatus(status, t)
  const pendingApprovals = (agentSession?.approvals ?? []).filter((a) => a.status === 'pending')
  const mode = record?.runtimeKind ?? agentSession?.mode ?? 'none'
  const isPlainTerminal = mode === 'none'
  const isStructured = mode === 'structured'
  const isRunning = status === 'running'
  const queue = useSessionQueue(sessionId, !hostOffline && visible && isStructured && record?.management !== 'archived', isRunning)
  const enqueue = !hostOffline && (isRunning || (!!queue.queue?.items.length && !queue.queue.paused && status !== 'waiting_input'))
  const isExited = status === 'exited'
  const firstTurn = status === 'dormant' && !record?.externalSessionId && !record?.resumable
  const unavailable =
    !firstTurn && status === 'dormant' &&
    !!record?.agentKind && !resourceHost(sessionId) &&
    effectiveCatalog.length > 0 &&
    !effectiveCatalog.some((entry) => entry.kind === record.agentKind && entry.installed)
  const canSend = !hostOffline && !unavailable && (capabilities?.includes('send') ?? (!isRunning && !isExited))
  const canInterrupt = !hostOffline && (capabilities?.includes('interrupt') ?? isRunning)
  const canConfigure = !hostOffline && !unavailable && (capabilities?.includes('configure') ?? !isExited)
  const canApprove = !hostOffline && (capabilities?.includes('approve') ?? !isExited)
  const statusErrorReason = status === 'error' ? (agentSession?.statusReason ?? null) : null
  const turns = agentSession?.turns ?? []

  if (isPlainTerminal) {
    return (
      <Panel
        title={
          <span className="hb-chat__title-row">
            {statusMeta.tone !== 'idle' && statusMeta.tone !== 'muted' ? (
              <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} />
            ) : null}
            <span>{sessionTitle || sessionId}</span>
          </span>
        }
        actions={statusMeta.tone === 'muted' ? <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge> : undefined}
      >
        <div className="hb-chat">
          {sessionError ? (
            <Banner layout="strip" variant="danger">
              {sessionError}
            </Banner>
          ) : null}

          <EmptyState
            icon=">_"
            title={t('chat.terminalSessionTitle')}
            description={t('chat.terminalSessionDesc')}
            actions={
              onLaunchAgent ? (
                <Button size="sm" variant="secondary" onClick={onLaunchAgent}>
                  {t('chat.startAgent')}
                </Button>
              ) : undefined
            }
          />
        </div>
      </Panel>
    )
  }

  const submitPrompt = async (rawText: string, attachments: readonly ChatAttachmentRef[] = [], insert = false) => {
    const formatted = formatPromptWithQuotes(rawText, quotes)
    const text = formatted.trim()
    if (!visible || updatingConfig || (!text && !attachments.length) || busy || isExited || queue.busy) return
    const send = async () => {
      if (enqueue) {
        if (await queue.update(insert ? 'insert' : 'add', { content: text, attachments })) {
          for (const item of useAgentsStore.getState().draftsBySession[sessionId] ?? []) {
            if (attachments.some(a => a.id === item.meta?.id)) useAgentsStore.getState().removeAttachment(sessionId, item.key)
          }
          setQuotes([])
          sent(rawText)
        }
      } else if (canSend && !insert) {
        pinToBottom()
        beginDraftSend(sessionId, rawText)
        if (await sendTurn(sessionId, text, attachments.length ? { attachments } : undefined)) {
          if (firstTurn && record) onProjectStarted?.(record)
          setQuotes([])
          sent(rawText)
        } else {
          cancelDraftSend(sessionId)
        }
      }
    }
    await send()
  }

  const handleStop = async () => {
    if (!visible || busy || !canInterrupt) return
    await sendTurn(sessionId, '', { interrupt: true })
  }

  const sideChatSupported = Boolean(
    isStructured && !record?.sideOfSessionId && onCreateSideChat && record?.management !== 'archived'
  )

  const addMainQuote = (payload: MessageQuotePayload) => {
    setQuotes((prev) => [...prev, createQuoteItem(payload)])
    setFocusSignal((n) => n + 1)
  }

  const removeMainQuote = (quoteId: string) => {
    setQuotes((prev) => prev.filter((item) => item.id !== quoteId))
  }

  const addSideQuote = (payload: MessageQuotePayload) => {
    setSideQuotes((prev) => [...prev, createQuoteItem(payload)])
    setSideFocusSignal((n) => n + 1)
  }

  const removeSideQuote = (quoteId: string) => {
    setSideQuotes((prev) => prev.filter((item) => item.id !== quoteId))
  }

  const resolveCurrentModelAndEffort = (): { readonly model?: string; readonly effort?: string } => {
    const liveOpts = agentSession?.configOptions ?? []
    const modelVal = liveOpts.find((o) => o.id === 'model')?.currentValue
    const effortVal = liveOpts.find((o) => o.id === 'thought_level')?.currentValue
    const model =
      modelVal && modelVal !== 'cli-default'
        ? modelVal
        : (record?.launch?.model)
    const effort =
      effortVal && effortVal !== 'cli-default'
        ? effortVal
        : (record?.launch?.effort)
    return {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {})
    }
  }

  const openSideWithQuote = (payload: MessageQuotePayload) => {
    if (!sideChatSupported) return
    setSideOpen(true)
    addSideQuote(payload)
  }

  const handleQuoteFromSideToMain = (payload: MessageQuotePayload) => {
    addMainQuote({ ...payload, source: 'side' })
    if (typeof window !== 'undefined' && window.innerWidth <= 960) {
      setSideOpen(false)
    }
  }

  const createAndSendSideChat = async (
    questionText: string,
    carriedQuotes: readonly ChatQuoteItem[],
    attachments: readonly ChatAttachmentRef[] = []
  ) => {
    if (!sideChatSupported || !onCreateSideChat || hostOffline) return
    const existingTargetId = activeSideId
    const targetSession = existingTargetId
      ? useAgentsStore.getState().bySession[existingTargetId]
      : undefined
    const needsContext = !existingTargetId || (targetSession?.turns.length ?? 0) === 0
    const contextSummary = needsContext ? buildSideContextSummary(turns) : undefined
    const formatted = formatPromptWithQuotes(questionText, carriedQuotes, contextSummary)
    if (!formatted.trim() && attachments.length === 0) return

    if (!existingTargetId) {
      setCreatingSide(true)
      try {
        const { model, effort } = resolveCurrentModelAndEffort()
        const derivedTitle = truncateExcerpt(
          questionText.trim() || carriedQuotes[0]?.text || t('chat.sideChatTitle'),
          48
        )
        const created = await onCreateSideChat({
          parentSessionId: sessionId,
          title: derivedTitle,
          ...(activeKind ? { agentKind: activeKind } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {})
        })
        if (!created) return
        setCreatedSideSession(created)
        setSideDraft('')
        setSideQuotes([])
        await sendTurn(
          created.sessionId,
          formatted,
          attachments.length ? { attachments } : undefined
        )
      } finally {
        setCreatingSide(false)
      }
      return
    }

    const ok = await sendTurn(
      existingTargetId,
      formatted,
      attachments.length ? { attachments } : undefined
    )
    if (ok) {
      setSideDraft('')
      setSideQuotes([])
    }
  }

  const handleSideChatCommand = (_command: 'btw' | 'side', question: string) => {
    if (!sideChatSupported) return
    setDraft('')
    setSideOpen(true)
    const carriedQuotes = quotes
    if (carriedQuotes.length > 0) setQuotes([])
    if (!question.trim() && carriedQuotes.length === 0) {
      setSideFocusSignal((n) => n + 1)
      return
    }
    void createAndSendSideChat(question, carriedQuotes, [])
  }

  const handleToggleSideDrawer = () => {
    if (!sideChatSupported) return
    setSideOpen((prev) => {
      const next = !prev
      if (next) setSideFocusSignal((n) => n + 1)
      return next
    })
  }

  const handlePromoteActiveSide = async (sideId: SessionId) => {
    if (!onPromoteSideChat) return
    setSideOpen(false)
    setCreatedSideSession(null)
    await onPromoteSideChat(sideId)
  }

  const handleClearActiveSide = async (sideId: SessionId) => {
    const clearFn = onDeleteSideChat ?? onArchiveSideChat
    if (!clearFn) return
    setCreatedSideSession(null)
    setSideDraft('')
    setSideQuotes([])
    await clearFn(sideId)
  }

  const activeKind = record?.agentKind ?? agentSession?.agentKind ?? null
  const agentModeLabel = activeKind ? `${activeKind} · ${t('mode.chat')}` : t('mode.chat')
  const topBannerError = !isStructured ? sessionError : null
  const isDormant = status === 'dormant'
  const composerPlaceholder = hostOffline
    ? t('nodes.hostOfflineReadonly')
    : isExited
      ? t('chat.placeholderExited')
      : isRunning
        ? t('chat.placeholderRunning')
        : t('chat.placeholderReady')

  const fallbackSafetyTier: PermissionTier =
    normalizePermissionTier(record?.launch?.safetyMode, activeKind) ??
    'default'

  const synthesizedModeOption: AgentConfigOption = {
    id: 'mode',
    name: t('chat.configCategoryMode'),
    category: 'mode',
    type: 'select',
    currentValue: fallbackSafetyTier,
    options: enginePermissionChoices(activeKind)
  }

  // Runtime choices can be narrower than the launch catalog (e.g. Turbo).
  const liveConfigOptions = agentSession?.configOptions ?? []

  const preLaunchOptions: AgentConfigOption[] = []
  if (firstTurn) {
    const isProjectChat = !record?.botId && !record?.createdByBotId && !record?.delegatedFrom
    const structuredEntries = effectiveCatalog.filter((entry) => entry.supportsStructured && entry.installed)
    if (isProjectChat && structuredEntries.length > 0) {
      const currentKind = activeKind ?? structuredEntries[0]!.kind
      const choices = structuredEntries.some((e) => e.kind === currentKind)
        ? structuredEntries
        : [
            { kind: currentKind, displayName: currentKind },
            ...structuredEntries
          ]
      const rejectedItems = formatRejectedAdapterOptions(rejectedForHost, t)
      preLaunchOptions.push({
        id: 'agent',
        name: t('chat.configCategoryAgent'),
        category: 'other',
        type: 'select',
        currentValue: currentKind,
        options: [
          ...choices.map((e) => ({ value: e.kind, name: e.displayName })),
          ...rejectedItems.map((item) => ({
            value: item.value,
            name: item.label,
            description: item.description,
            disabled: true
          }))
        ]
      })
    }
    const modelSpec = launchCatalog.option ?? (activeKind ? modelOptions?.find((m) => m.kind === activeKind) : undefined)
    if (modelSpec && modelSpec.input === 'catalog' && modelSpec.models.length > 0) {
      const currentModel = record?.launch?.model || 'cli-default'
      preLaunchOptions.push({
        id: 'model',
        name: t('chat.configCategoryModel'),
        category: 'model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'cli-default', name: 'cli-default' },
          ...modelSpec.models.map((m) => ({ value: m.name, name: m.name }))
        ]
      })
      const matchedModel =
        modelSpec.models.find((m) => m.name === record?.launch?.model) ?? (modelSpec.onDemand ? undefined : modelSpec.models[0])
      if (matchedModel && matchedModel.levels.length > 0) {
        preLaunchOptions.push({
          id: 'thought_level',
          name: t('chat.configCategoryThought'),
          category: 'thought_level',
          type: 'select',
          currentValue: record?.launch?.effort || 'cli-default',
          options: [
            { value: 'cli-default', name: 'cli-default' },
            ...matchedModel.levels.map((level) => ({ value: level, name: level }))
          ]
        })
      }
    }
    if (isStructured) {
      preLaunchOptions.push(synthesizedModeOption)
    }
  }
  const effectiveConfigOptions = firstTurn ? preLaunchOptions : liveConfigOptions

  return (
    <Panel
      className="hb-chat-panel"
      title={
        <span className="hb-chat__title-row">
          {statusMeta.tone !== 'idle' && statusMeta.tone !== 'muted' ? (
            <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} />
          ) : null}
          <span>{sessionTitle || agentSession?.agentKind || sessionId}</span>
        </span>
      }
      subtitle={sessionSubtitle ?? (agentSession?.agentKind ? agentModeLabel : undefined)}
      actions={
        <>
          {pendingApprovals.length > 0 ? (
            <Badge variant="warning">
              {t('chat.pendingApprovalsCount', { count: pendingApprovals.length })}
            </Badge>
          ) : null}
          {sideChatSupported && activeSideRecord ? (
            <Button
              size="sm"
              variant={sideOpen ? 'secondary' : 'ghost'}
              className="hb-chat__side-toggle"
              aria-pressed={sideOpen}
              aria-label={t('chat.sideChatButton')}
              title={t('chat.sideChatButton')}
              onClick={handleToggleSideDrawer}
            >
              {sidePendingApprovals > 0 ? (
                <StatusDot tone="warning" pulse />
              ) : sideStatus === 'running' ? (
                <StatusDot tone="running" pulse />
              ) : null}
              <span>{t('chat.sideChatButton')}</span>
            </Button>
          ) : null}
          {extraHeaderActions}
        </>
      }
    >
      <div
        className={`hb-chat-layout${sideOpen ? ' hb-chat-layout--side-open' : ''}`}
        onKeyDown={(event) => {
          if (!visible || !focused || event.defaultPrevented || isImeComposing(event)) return
          if (event.key === 'Escape') {
            if (sideOpen) {
              event.preventDefault()
              setSideOpen(false)
              return
            }
            if (isRunning && canInterrupt && !busy) {
              event.preventDefault()
              void handleStop()
            }
          }
        }}
      >
      <div className="hb-chat">
        {hostOffline ? (
          <Banner layout="strip" variant="info">
            {t('nodes.hostOfflineReadonly')}
          </Banner>
        ) : null}

        {!isStructured && turns.length > 0 ? (
          <Banner layout="strip" variant="info">
            {t('chat.classicTerminalBanner')}
          </Banner>
        ) : null}

        {agentSession?.statusReason === 'Daemon restarted; output buffer overflow' && (
          <Banner layout="strip" variant="warning">{t('history.replayGap')}</Banner>
        )}
        {topBannerError ? (
          <Banner layout="strip" variant="danger">
            {topBannerError}
          </Banner>
        ) : null}

        {unavailable ? (
          <Banner
            layout="strip"
            action={
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void useAgentsStore.getState().loadCatalog()}
              >
                {t('workbench.retry')}
              </Button>
            }
          >
            {t('history.cliMissing')}
          </Banner>
        ) : (
          !canSend &&
          (isDormant || record?.management === 'archived') && (
            <Banner layout="strip">{t('history.readonly')}</Banner>
          )
        )}

        <div className="hb-chat__viewport">
          <div ref={feedRef} className="hb-chat__feed" onScroll={handleFeedScroll}>
            <div className="hb-chat__feed-inner">
              <HistoryPager
                page={history}
                viewport={feedRef}
                visible={visible}
                onEarlier={() => useAgentsStore.getState().loadOlder(sessionId)}
                onRetry={() => void useAgentsStore.getState().retryHistory(sessionId)}
                unpin={unpin}
              />
              {history && <PastApprovals entries={history.approvals} />}
              {turns.length === 0 ? (
                !history || history.loading || history.error ? null : !canSend ||
                  history.incomplete ||
                  history.hasOlder ? (
                  <p>{t('history.empty')}</p>
                ) : (
                  <EmptyState
                    icon={<SparkIcon />}
                    title={
                      isStructured
                        ? workspaceName
                          ? t('chat.readyInWorkspace', { workspace: workspaceName })
                          : t('chat.readyForPrompt')
                        : t('chat.runningInClassicTerminal')
                    }
                    description={
                      emptyDescription ??
                      (isStructured
                        ? t('chat.structuredEmptyDesc')
                        : t('chat.classicTerminalEmptyDesc'))
                    }
                    actions={
                      isStructured ? (
                        <div
                          className="hb-chat__starters"
                          role="group"
                          aria-label={t('chat.startersAria')}
                        >
                          {starterPromptKeys.map((promptKey) => {
                            const prompt = t(promptKey)
                            return (
                              <button
                                key={promptKey}
                                type="button"
                                className="hb-chat__starter-pill"
                                disabled={busy || !canSend}
                                onClick={() => void submitPrompt(prompt)}
                              >
                                {prompt}
                              </button>
                            )
                          })}
                          {onImportExternal ? (
                            <Button size="sm" variant="ghost" onClick={onImportExternal}>
                              {t('sidebar.importExternal')}
                            </Button>
                          ) : null}
                        </div>
                      ) : undefined
                    }
                  />
                )
              ) : (
                turns.map((turn, index) => (
                  <TurnView
                    onOpenWorker={turn.workerNotice && workerAction?.(turn.workerNotice.worker)}
                    sessionId={sessionId}
                    key={turn.turnId}
                    active={isRunning && index === turns.length - 1}
                    turn={turn}
                    onContinue={
                      index === turns.length - 1 &&
                      turn.status === 'interrupted' &&
                      canSend &&
                      !busy
                        ? () => {
                            const resume = () => void submitPrompt(t('chat.continuePrompt'))
                            if (onContinueInterrupted) onContinueInterrupted(resume)
                            else resume()
                          }
                        : undefined
                    }
                    resolveLocalImageUrl={resolveLocalImageUrl}
                    loadLocalImageUrl={loadLocalImageUrl}
                    onQuote={isStructured && !hostOffline && !isExited ? addMainQuote : undefined}
                    onAskInSide={sideChatSupported && !hostOffline ? openSideWithQuote : undefined}
                  />
                ))
              )}
            </div>
          </div>

          <SelectionQuoteToolbar
            containerRef={feedRef}
            enabled={Boolean(visible && isStructured && !hostOffline && !isExited)}
            onQuote={addMainQuote}
            onAskInSide={sideChatSupported && !hostOffline ? openSideWithQuote : undefined}
          />

          <button
            type="button"
            className={`hb-chat__jump-btn${showJumpButton ? ' hb-chat__jump-btn--visible' : ''}`}
            aria-label={t('chat.jumpToLatestAria')}
            aria-hidden={!showJumpButton || undefined}
            title={t('chat.jumpToLatestTitle')}
            tabIndex={showJumpButton ? 0 : -1}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleJumpToLatest}
          >
            <ArrowDownIcon />
          </button>
        </div>

        {isStructured ? (
          <ComposerDock
            queue={queue}
            enqueue={enqueue}
            running={isRunning}
            sessionId={sessionId}
            workspaceId={record?.workspaceId ?? agentSession?.workspaceId}
            agentKind={activeKind}
            isPureBotChat={Boolean(record?.botId && record.workspaceId === '__harbor_bots__')}
            hostOffline={hostOffline}
            sessionStatus={status}
            turns={turns}
            availableCommands={agentSession?.availableCommands}
            botMentionTargets={botMentionTargets}
            nativeSuggestedPrompt={agentSession?.suggestedPrompt}
            attachmentCapabilities={record?.attachmentCapabilities ?? agentSession?.attachmentCapabilities}
            visible={visible}
            focused={focused}
            draft={draft}
            modeKey={agentSession?.mode}
            placeholder={isExited || isRunning ? composerPlaceholder : t('chat.prompt')}
            hint={composerPlaceholder}
            busy={busy}
            canSend={canSend}
            canInterrupt={canInterrupt}
            canConfigure={canConfigure}
            canApprove={canApprove}
            isExited={isExited}
            updatingConfig={updatingConfig}
            configOptions={effectiveConfigOptions}
            loadingModels={Boolean(firstTurn && launchCatalog.loading)}
            modelsFailed={Boolean(firstTurn && launchCatalog.failed)}
            onReloadModels={launchCatalog.reload}
            agentModeLabel={agentModeLabel}
            workspaceName={workspaceName}
            pendingApprovals={pendingApprovals}
            sessionError={sessionError}
            outcomeUnknown={unknown}
            statusErrorReason={statusErrorReason}
            onDraftChange={setDraft}
            onSubmit={submitPrompt}
            onStop={() => void handleStop()}
            onApprove={(requestId, decision) => {
              if (visible && canApprove) void approve(sessionId, requestId, decision)
            }}
            onResetConfig={runDefaults && liveConfigOptions.some(o => o.id === 'model' &&
              o.options.some(c => c.value === (runDefaults.model ?? 'cli-default'))) ? async () => {
                if (!visible || !canConfigure || updatingConfig) return
                if (!await setConfigOption(sessionId, 'model', runDefaults.model ?? 'cli-default')) return
                const level = useAgentsStore.getState().bySession[sessionId]?.configOptions.find(o => o.id === 'thought_level')
                const value = runDefaults.effort ?? 'cli-default'
                if (level?.options.some(c => c.value === value)) await setConfigOption(sessionId, level.id, value)
              } : undefined}
            onConfigChange={(configId, value, confirmDangerousBypass) => {
              if (!visible || !canConfigure) return
              void setConfigOption(sessionId, configId, value, confirmDangerousBypass ? { confirmDangerousBypass: true } : undefined)
            }}
            onDismissError={() => clearSessionError(sessionId)}
            newBotChat={!!record?.botId}
            autoFocus={firstTurn && turns.length === 0}
            inlineConfig={isStructured}
            onLaunchAgent={onLaunchAgent}
            quotes={quotes}
            onRemoveQuote={removeMainQuote}
            focusSignal={focusSignal}
            sideChatEnabled={sideChatSupported}
            onSideChatCommand={handleSideChatCommand}
            composerPerch={composerPerch}
          />
        ) : null}
      </div>
      {sideChatSupported ? (
        <SideChatDrawer
          open={sideOpen}
          hostOffline={hostOffline}
          parentRecord={record}
          sideSession={activeSideRecord}
          draft={sideDraft}
          quotes={sideQuotes}
          focusSignal={sideFocusSignal}
          creating={creatingSide}
          modelOptions={modelOptions}
          resolveLocalImageUrl={resolveLocalImageUrl}
          loadLocalImageUrl={loadLocalImageUrl}
          onClose={() => setSideOpen(false)}
          onDraftChange={setSideDraft}
          onAddQuote={addSideQuote}
          onRemoveQuote={removeSideQuote}
          onQuoteToMain={handleQuoteFromSideToMain}
          onSubmit={(text, attachments) => createAndSendSideChat(text, sideQuotes, attachments)}
          onPromote={handlePromoteActiveSide}
          onClear={onDeleteSideChat || onArchiveSideChat ? handleClearActiveSide : undefined}
        />
      ) : null}
      </div>
    </Panel>
  )
}
