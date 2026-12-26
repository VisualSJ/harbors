import { useModelCatalog } from '../../state-settings/index.js'
import {
  enginePermissionChoices,
  normalizePermissionTier,
  availableSpeeds, resolveAvailableEffortLevels,
  resourceHost
} from '@harbor/contracts'
import type {
  AgentConfigOption,
  AgentStatus,
  PermissionTier,
  SessionId,
  SessionRecord
} from '@harbor/contracts'
import { useEffect, useState } from 'react'
import type {
  ChatSessionPresentation,
  CreateSideChatInput
} from '../../plugin-api/index.js'
import {
  Badge,
  Banner,
  EmptyState,
  HistoryPager,
  PanelHeader,
  PastApprovals,
  StatusDot,
  useOverlayHistory,
  useT,
  type I18nKey
} from '../../design-system/index.js'
import { formatRejectedAdapterOptions } from '../../agent-ui/index.js'
import {
  appendSessionDraftText,
  mergeRestoredDraftText,
  useAgentsStore,
  useSessionQueue,
  useTextDraft,
  type ChatAttachmentMeta,
  type ChatAttachmentRef
} from '../../state-agents/index.js'
import { UnifiedPreviewProvider } from '../../markdown-renderer/index.js'
import {
  ArrowDownIcon,
  hasTurnSubstantiveProgress,
  mapStatus,
  resolveFallbackStatusErrorReason,
  SparkIcon
} from './chat-helpers.js'
import { ComposerDock } from './ComposerDock.js'
import { sessionPermissions } from './session-permissions.js'
import { isModeOption, isImeComposing } from './composer-ux.js'
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.js'
import { SideChatDrawer } from './SideChatDrawer.js'
import { OptimisticTurnView, TurnView, type MessageQuotePayload } from './TurnView.js'
import {
  buildSideContextSummary,
  createQuoteItem,
  formatPromptWithQuotes,
  truncateExcerpt,
  type ChatQuoteItem
} from './quote-helpers.js'
import { useChatScroll } from './use-chat-scroll.js'
import './agent-chat.css'

export type { CreateSideChatInput }

export interface AgentChatPaneProps extends ChatSessionPresentation {
  readonly sessionId: SessionId | null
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
  const optimisticItems = useAgentsStore((s) =>
    sessionId ? s.optimisticBySession[sessionId] : undefined
  )
  const optimisticScrollKey = optimisticItems
    ? optimisticItems.map((it) => `${it.clientMessageId}:${it.status}`).join(',')
    : ''
  const effectiveCatalog = remoteCatalog ?? catalog

  const {
    feedRef,
    showJumpButton,
    handleFeedScroll,
    handleJumpToLatest,
    pinToBottom,
    unpin
  } = useChatScroll(visible, agentSession?.lastSeq, optimisticScrollKey)

  useEffect(() => {
    if (sessionId && visible) return useAgentsStore.getState().retainHistory(sessionId, 'live')
  }, [sessionId, visible])

  const launchCatalog = useModelCatalog(resourceHost(sessionId ?? ''),
    visible && !hostOffline && record?.status === 'dormant' && !record.externalSessionId && !record.resumable
      ? modelOptions?.find(item => item.kind === record.agentKind) : undefined)

  if (!sessionId) {
    return (
      <v-panel padding="none" className="hb-panel">
        <PanelHeader title={t('chat.title')} />
        <div className="hb-panel__body">
          <div className="hb-chat">
            <EmptyState
              icon={<SparkIcon />}
              title={t('chat.noSessionTitle')}
              description={t('chat.noSessionDesc')}
              actions={
                onLaunchAgent ? (
                  <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={onLaunchAgent}>
                    {t('chat.startAgent')}
                  </v-button>
                ) : undefined
              }
            />
          </div>
        </div>
      </v-panel>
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
  const isWaitingApproval = status === 'waiting_approval'
  const optimisticTurns = (optimisticItems ?? []).filter((it) => it.placement === 'turn')
  const optimisticQueued = (optimisticItems ?? []).filter((it) => it.placement === 'queue')
  const hasStartingOptimisticTurn = optimisticTurns.some((it) => it.status === 'sending')
  const hiddenQueueClientIds = new Set(optimisticTurns.map((it) => it.clientMessageId))
  const queue = useSessionQueue(
    sessionId,
    !hostOffline && visible && isStructured && record?.management !== 'archived',
    isRunning || isWaitingApproval
  )
  const enqueue =
    !hostOffline &&
    isStructured &&
    (isRunning ||
      isWaitingApproval ||
      hasStartingOptimisticTurn ||
      (!!queue.queue?.items.length && !queue.queue.paused && status !== 'waiting_input'))
  const isExited = status === 'exited'
  const firstTurn = (status === 'dormant' || status === 'error') && !record?.externalSessionId && !record?.resumable
  const syncingConfig = isStructured && !firstTurn && !isExited && !hostOffline &&
    (history?.configReady !== true || Boolean(record?.agentKind && agentSession?.agentKind && record.agentKind !== agentSession.agentKind))
  const unavailable =
    !firstTurn && status === 'dormant' &&
    !!record?.agentKind && !resourceHost(sessionId) &&
    effectiveCatalog.length > 0 &&
    !effectiveCatalog.some((entry) => entry.kind === record.agentKind && entry.installed)
  const canSend = !hostOffline && !unavailable && (capabilities?.includes('send') ?? (!isRunning && !isExited))
  const canInterrupt = !hostOffline && (capabilities?.includes('interrupt') ?? isRunning)
  const canConfigure = !syncingConfig && !hostOffline && !unavailable && (capabilities?.includes('configure') ?? !isExited)
  const canApprove = !hostOffline && (capabilities?.includes('approve') ?? !isExited)
  const rawActiveSubtasks =
    record?.botId && record.management !== 'archived'
      ? (record.execution?.activeWorkerCount ??
          (record.execution?.pendingWork &&
          (record.execution.reason === 'worker' ||
            ((record.execution.status === 'waiting_approval' ||
              record.execution.status === 'waiting_input') &&
              record.execution.sessionId !== sessionId))
            ? 1
            : 0))
      : 0
  const activeChildTaskCount =
    !hostOffline &&
    !isExited &&
    !isRunning &&
    !isWaitingApproval &&
    status !== 'waiting_input' &&
    rawActiveSubtasks > 0
      ? rawActiveSubtasks
      : 0
  const turns = agentSession?.turns ?? []
  const statusErrorReason = resolveFallbackStatusErrorReason(
    status,
    agentSession?.statusReason,
    turns
  )

  if (isPlainTerminal) {
    return (
      <v-panel padding="none" className="hb-panel">
        <PanelHeader title={
          <span className="hb-chat__title-row">
            {statusMeta.tone !== 'idle' && statusMeta.tone !== 'muted' ? (
              <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} />
            ) : null}
            <span>{sessionTitle || sessionId}</span>
          </span>
        }
          actions={statusMeta.tone === 'muted' ? <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge> : undefined} />
        <div className="hb-panel__body">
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
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onLaunchAgent}>
                    {t('chat.startAgent')}
                  </v-button>
                ) : undefined
              }
            />
          </div>
        </div>
      </v-panel>
    )
  }

  const submitPrompt = async (
    rawText: string,
    attachments: readonly ChatAttachmentRef[] = [],
    insert = false
  ) => {
    const formatted = formatPromptWithQuotes(rawText, quotes)
    const text = formatted.trim()
    if (!visible || updatingConfig || (!text && !attachments.length) || isExited) return

    if (insert) {
      if (busy || queue.busy) return
      pinToBottom()
      if (await queue.update('insert', { content: text, attachments })) {
        for (const item of useAgentsStore.getState().draftsBySession[sessionId] ?? []) {
          if (attachments.some((a) => a.id === item.meta?.id)) {
            useAgentsStore.getState().removeAttachment(sessionId, item.key)
          }
        }
        setQuotes([])
        sent(rawText)
      }
      return
    }

    const placement: 'turn' | 'queue' = enqueue ? 'queue' : canSend ? 'turn' : 'queue'
    if (!enqueue && !canSend) return

    const metas: readonly ChatAttachmentMeta[] = attachments.length
      ? (useAgentsStore.getState().draftsBySession[sessionId] ?? [])
          .filter((d) => d.meta && attachments.some((a) => a.id === d.meta!.id))
          .map((d) => d.meta!)
      : []

    setQuotes([])
    pinToBottom()
    const okSend = await useAgentsStore.getState().submitOptimisticMessage({
      sessionId,
      rawText,
      content: text,
      attachments: metas,
      placement
    })
    if (okSend && firstTurn && record && !record.launch?.switchedAtSeq) {
      onProjectStarted?.(record)
    }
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

  const resolveCurrentModelSettings = (): { readonly model?: string; readonly effort?: string; readonly speed?: string } => {
    const liveOpts = agentSession?.configOptions ?? []
    const modelVal = liveOpts.find((o) => o.id === 'model')?.currentValue
    const speedVal = liveOpts.find(o => o.id === 'speed')?.currentValue ?? record?.launch?.speed
    const speed = speedVal === 'cli-default' ? undefined : speedVal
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
      ...(speed ? { speed } : {}),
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

    let targetId = existingTargetId
    if (!targetId) {
      setCreatingSide(true)
      try {
        const { model, effort, speed } = resolveCurrentModelSettings()
        const derivedTitle = truncateExcerpt(
          questionText.trim() || carriedQuotes[0]?.text || t('chat.sideChatTitle'),
          48
        )
        const created = await onCreateSideChat({
          parentSessionId: sessionId,
          title: derivedTitle,
          ...(activeKind ? { agentKind: activeKind } : {}),
          ...(model ? { model } : {}),
          ...(speed ? { speed } : {}),
          ...(effort ? { effort } : {})
        })
        if (!created) {
          // Keep draft & quotes safe in the side drawer composer on creation failure!
          return
        }
        setCreatedSideSession(created)
        targetId = created.sessionId
      } finally {
        setCreatingSide(false)
      }
    }

    const sideState = useAgentsStore.getState().bySession[targetId]
    const sideQueue = useAgentsStore.getState().queuesBySession[targetId]
    const sideOpt = useAgentsStore.getState().optimisticBySession[targetId] ?? []
    const sideBusy =
      sideState?.status === 'running' ||
      sideState?.status === 'waiting_approval' ||
      sideOpt.some((it) => it.status === 'sending') ||
      Boolean(sideQueue?.items.length && !sideQueue.paused)
    const metas: readonly ChatAttachmentMeta[] = attachments.length
      ? (useAgentsStore.getState().draftsBySession[targetId] ?? [])
          .filter((d) => d.meta && attachments.some((a) => a.id === d.meta!.id))
          .map((d) => d.meta!)
      : []

    setSideDraft('')
    setSideQuotes([])
    await useAgentsStore.getState().submitOptimisticMessage({
      sessionId: targetId,
      rawText: questionText,
      content: formatted.trim(),
      attachments: metas,
      placement: sideBusy ? 'queue' : 'turn',
      skipDraftClear: true
    })
  }

  const handleSideChatCommand = (_command: 'btw' | 'side', question: string) => {
    if (!sideChatSupported) return
    const carriedQuotes = quotes
    setDraft('')
    if (carriedQuotes.length > 0) setQuotes([])
    setSideOpen(true)
    if (!question.trim() && carriedQuotes.length === 0) {
      setSideFocusSignal((n) => n + 1)
      return
    }
    // Preserve question & quotes inside SideChatDrawer composer until creation succeeds!
    setSideDraft((prev) => mergeRestoredDraftText(prev, question))
    if (carriedQuotes.length > 0) {
      setSideQuotes((prev) => [...prev, ...carriedQuotes])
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

  const activeCatalogEntry = activeKind
    ? effectiveCatalog.find((entry) => entry.kind === activeKind)
    : undefined
  const activeNativeModes = (activeCatalogEntry?.nativeLaunchModes ?? []).filter(
    (choice) => !choice.disabled
  )
  const preLaunchNativeValue =
    record?.launch?.nativeLaunchMode &&
    activeNativeModes.some((choice) => choice.value === record.launch?.nativeLaunchMode)
      ? record.launch.nativeLaunchMode
      : undefined

  const fallbackSafetyTier: PermissionTier =
    normalizePermissionTier(record?.launch?.safetyMode, activeKind) ??
    'default'

  const supportedSafetyModes = activeCatalogEntry?.supportedSafetyModes
  const knownTierEngine =
    activeKind === 'codex' || activeKind === 'claude' || activeKind === 'antigravity'
  const baseTierChoices = (
    supportedSafetyModes || knownTierEngine || !activeNativeModes.length
      ? enginePermissionChoices(activeKind)
      : []
  ).filter(
    (choice) =>
      !supportedSafetyModes || supportedSafetyModes.includes(choice.value as PermissionTier)
  )

  const synthesizedModeOption: AgentConfigOption = {
    id: 'mode',
    name: t('chat.configCategoryMode'),
    category: 'mode',
    type: 'select',
    currentValue: preLaunchNativeValue ?? fallbackSafetyTier,
    options: [
      ...baseTierChoices,
      ...activeNativeModes
        .filter((choice) => !baseTierChoices.some((base) => base.value === choice.value))
        .map((choice) => ({
          value: choice.value,
          name: choice.name,
          ...(choice.description ? { description: choice.description } : {})
        }))
    ]
  }

  // Runtime choices can be narrower than the launch catalog (e.g. Turbo).
  const liveConfigOptions = syncingConfig ? [] : agentSession?.configOptions ?? []
  const handoff = record?.launch?.switchedAtSeq && (record.launch.lastActiveSeq ?? 0) < record.launch.switchedAtSeq
  const { mode: permission, reason: permissionReason } = sessionPermissions({
    record, kind: activeKind, offline: hostOffline, running: isRunning, unavailable,
    configurable: canConfigure, firstTurn, syncing: syncingConfig, failed: Boolean(history?.error),
    launchMode: handoff ? { ...synthesizedModeOption, options: supportedSafetyModes ? baseTierChoices : [] } : synthesizedModeOption,
    runtime: liveConfigOptions, t
  })

  const preLaunchOptions: AgentConfigOption[] = []
  if (firstTurn) {
    const isProjectChat = !record?.botId && !record?.createdByBotId && !record?.delegatedFrom
    const structuredEntries = effectiveCatalog.filter((entry) => entry.supportsStructured && entry.installed)
    if (isProjectChat && !record?.launch?.switchedAtSeq && structuredEntries.length > 0) {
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
    }
    const speeds = availableSpeeds(modelSpec, record?.launch?.model)
    if (speeds.length) preLaunchOptions.push({
      id: 'speed', category: 'speed', type: 'select', name: t('chat.configCategorySpeed'),
      currentValue: record?.launch?.speed ?? 'cli-default',
      options: ['cli-default', ...speeds].map(value => ({ value, name: value }))
    })
    const effortLevels = resolveAvailableEffortLevels(
      modelSpec,
      record?.launch?.model,
      activeCatalogEntry?.effortLevels
    )
    if (effortLevels.length > 0) {
      preLaunchOptions.push({
        id: 'thought_level',
        name: t('chat.configCategoryThought'),
        category: 'thought_level',
        type: 'select',
        currentValue: record?.launch?.effort || 'cli-default',
        options: [
          { value: 'cli-default', name: 'cli-default' },
          ...effortLevels.map((level) => ({ value: level, name: level }))
        ]
      })
    }
  }
  const options = firstTurn ? preLaunchOptions : liveConfigOptions
  const effectiveConfigOptions = !isStructured ? options : [...options.filter(o => !isModeOption(o)), permission]

  return (
    <UnifiedPreviewProvider active={visible}>
    <v-panel padding="none" className="hb-panel hb-chat-panel">
      <PanelHeader title={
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
            <v-button className={`hb-btn hb-btn--${sideOpen ? 'secondary' : 'ghost'} hb-btn--sm hb-chat__side-toggle`}
              size="sm"
              aria-pressed={String(sideOpen)}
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
            </v-button>
          ) : null}
          {extraHeaderActions}
        </>
      } />
      <div className="hb-panel__body">
        <div
          className={`hb-chat-layout${sideOpen ? ' hb-chat-layout--side-open' : ''}`}
          onKeyDown={(event) => {
            if (!visible || !focused || event.defaultPrevented || isImeComposing(event)) return
            if (event.key === 'Escape') {
              if (event.repeat) return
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
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  onClick={() => void useAgentsStore.getState().loadCatalog()}
                >
                  {t('workbench.retry')}
                </v-button>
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
                  hideLiveError={isStructured}
                  onEarlier={() => useAgentsStore.getState().loadOlder(sessionId)}
                  onRetry={() => void useAgentsStore.getState().retryHistory(sessionId)}
                  unpin={unpin}
                />
                {history && <PastApprovals entries={history.approvals} />}
                {turns.length === 0 && optimisticTurns.length === 0 ? (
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
                                <v-button
                                  key={promptKey}
                                  type="button"
                                  className="hb-chat__starter-pill"
                                  disabled={busy || !canSend}
                                  onClick={() => void submitPrompt(prompt)}
                                >
                                  {prompt}
                                </v-button>
                              )
                            })}
                            {onImportExternal ? (
                              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={onImportExternal}>
                                {t('sidebar.importExternal')}
                              </v-button>
                            ) : null}
                          </div>
                        ) : undefined
                      }
                    />
                  )
                ) : (
                  turns.map((turn, index) => turn.agentSwitch ? (
                    <div key={turn.turnId} data-history-row className="hb-chat__agent-switch">
                      {t('session.switchAgent')} · {turn.agentSwitch.from} → {turn.agentSwitch.to}
                    </div>
                  ) : (
                    <TurnView
                      onOpenWorker={turn.workerNotice && workerAction?.(turn.workerNotice.worker)}
                      resolveWorkerAction={workerAction}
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
                      onRetryFailed={
                        index === turns.length - 1 &&
                        turn.status === 'failed' &&
                        canSend &&
                        !busy
                          ? () => {
                              const targetId = sessionId
                              const hasProgress = hasTurnSubstantiveProgress(turn)
                              const attachmentRefs = !hasProgress && turn.attachments?.length
                                ? turn.attachments.map((a) => ({ id: a.id }))
                                : undefined
                                const retryText = hasProgress
                                ? t('chat.continuePrompt')
                                : (turn.userPrompt?.trim() || (attachmentRefs?.length ? '' : t('chat.retryPrompt')))
                              pinToBottom()
                              void useAgentsStore.getState().submitOptimisticMessage({
                                sessionId: targetId,
                                rawText: retryText,
                                content: retryText,
                                attachments: !hasProgress && turn.attachments ? turn.attachments : [],
                                placement: 'turn',
                                skipDraftClear: true
                              })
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
                {optimisticTurns.map((opt) => (
                  <OptimisticTurnView
                    key={opt.clientMessageId}
                    item={opt}
                    waking={isDormant}
                    onRetry={(cid) => void useAgentsStore.getState().retryOptimisticMessage(sessionId, cid)}
                    onWithdraw={(cid) => {
                      useAgentsStore.getState().withdrawOptimisticMessage(sessionId, cid)
                      setFocusSignal((n) => n + 1)
                    }}
                  />
                ))}
              </div>
            </div>

            <SelectionQuoteToolbar
              containerRef={feedRef}
              enabled={Boolean(visible && isStructured && !hostOffline && !isExited)}
              onQuote={addMainQuote}
              onAskInSide={sideChatSupported && !hostOffline ? openSideWithQuote : undefined}
            />

            <v-button
              type="button"
              className={`hb-chat__jump-btn${showJumpButton ? ' hb-chat__jump-btn--visible' : ''}`}
              aria-label={t('chat.jumpToLatestAria')}
              aria-hidden={!showJumpButton ? 'true' : undefined}
              title={t('chat.jumpToLatestTitle')}
              tabIndex={showJumpButton ? 0 : -1}
              onPointerDown={(e) => e.preventDefault()}
              onClick={handleJumpToLatest}
            >
              <ArrowDownIcon />
            </v-button>
          </div>

          {isStructured ? (
            <ComposerDock
              queue={queue}
              hiddenQueueClientIds={hiddenQueueClientIds}
              optimisticQueueItems={optimisticQueued}
              onWithdrawQueuedText={(restored) => {
                appendSessionDraftText(sessionId, restored)
                setFocusSignal((n) => n + 1)
              }}
              onRetryOptimistic={(cid) =>
                void useAgentsStore.getState().retryOptimisticMessage(sessionId, cid)
              }
              onWithdrawOptimistic={(cid) => {
                useAgentsStore.getState().withdrawOptimisticMessage(sessionId, cid)
                setFocusSignal((n) => n + 1)
              }}
              onDismissOptimistic={(cid) =>
                useAgentsStore.getState().dismissOptimisticMessage(sessionId, cid)
              }
              enqueue={enqueue}
              running={isRunning || isWaitingApproval}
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
              permissionReason={isStructured ? permissionReason : undefined}
              loadingModels={Boolean(firstTurn && launchCatalog.loading)}
              modelsFailed={Boolean(firstTurn && launchCatalog.failed)}
              onReloadModels={launchCatalog.reload}
              agentModeLabel={agentModeLabel}
              workspaceName={workspaceName}
              pendingApprovals={pendingApprovals}
              historySyncError={
                history?.error && !history.olderFailed
                  ? {
                      message: history.error,
                      retrying: history.loading || history.loadingOlder,
                      onRetry: () => void useAgentsStore.getState().retryHistory(sessionId)
                    }
                  : null
              }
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
              onConfigChange={(configId, value) => {
                if (!visible || !canConfigure || updatingConfig) return
                const current = useAgentsStore.getState()
                if (!firstTurn && current.historyBySession[sessionId]?.configReady !== true) return
                if (configId === permission.id && (permissionReason ||
                  !permission.options.some(option => option.value === value && !option.disabled))) return
                void setConfigOption(sessionId, configId, value)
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
              activeChildTaskCount={activeChildTaskCount}
              onStopChildTasks={
                activeChildTaskCount > 0
                  ? () => {
                      void useAgentsStore.getState().stopChildWorkers(sessionId)
                    }
                  : undefined
              }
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
            onSubmit={(text, attachments) =>
              createAndSendSideChat(text, sideQuotes, attachments)
            }
            onPromote={handlePromoteActiveSide}
            onClear={onDeleteSideChat || onArchiveSideChat ? handleClearActiveSide : undefined}
          />
        ) : null}
        </div>
      </div>
    </v-panel>
    </UnifiedPreviewProvider>
  )
}
