import {
  enginePermissionChoices,
  normalizePermissionTier,
  type AgentConfigOption,
  type AgentModelOptions,
  type AgentStatus,
  type PermissionTier,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import { useEffect, useRef } from 'react'
import {
  ArrowUpRightIcon,
  Badge,
  Banner,
  Button,
  CloseIcon,
  EmptyState,
  HistoryPager,
  PastApprovals,
  PlusIcon,
  Select,
  SideChatIcon,
  StatusIcon,
  TrashIcon,
  useT
} from '../../design-system/index.js'
import {
  useAgentsStore,
  useSessionQueue,
  type ChatAttachmentRef
} from '../../state-agents/index.js'
import { ComposerDock } from './ComposerDock.js'
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.js'
import { TurnView, type MessageQuotePayload } from './TurnView.js'
import { mapStatus } from './chat-helpers.js'
import type { ChatQuoteItem } from './quote-helpers.js'
import { useChatScroll } from './use-chat-scroll.js'

export interface SideChatDrawerProps {
  readonly open: boolean
  readonly hostOffline?: boolean
  readonly parentRecord?: SessionRecord
  readonly sideSessions: readonly SessionRecord[]
  readonly activeSideId: SessionId | null
  readonly draft: string
  readonly quotes: readonly ChatQuoteItem[]
  readonly focusSignal: number
  readonly creating: boolean
  readonly modelOptions?: readonly AgentModelOptions[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly onSelectSide: (sessionId: SessionId | null) => void
  readonly onClose: () => void
  readonly onDraftChange: (value: string) => void
  readonly onAddQuote: (payload: MessageQuotePayload) => void
  readonly onRemoveQuote: (quoteId: string) => void
  readonly onQuoteToMain: (payload: MessageQuotePayload) => void
  readonly onSubmit: (rawText: string, attachments?: readonly ChatAttachmentRef[], insert?: boolean) => Promise<void>
  readonly onPromote: (sideSessionId: SessionId) => Promise<void>
  readonly onArchive?: (sideSessionId: SessionId) => Promise<void>
}

export function SideChatDrawer({
  open,
  hostOffline = false,
  parentRecord,
  sideSessions,
  activeSideId,
  draft,
  quotes,
  focusSignal,
  creating,
  resolveLocalImageUrl,
  loadLocalImageUrl,
  onSelectSide,
  onClose,
  onDraftChange,
  onAddQuote,
  onRemoveQuote,
  onQuoteToMain,
  onSubmit,
  onPromote,
  onArchive
}: SideChatDrawerProps) {
  const t = useT()
  const activeRecord = activeSideId
    ? sideSessions.find((s) => s.sessionId === activeSideId)
    : undefined
  const agentSession = useAgentsStore((s) =>
    activeSideId ? s.bySession[activeSideId] : undefined
  )
  const busy = useAgentsStore((s) =>
    activeSideId ? Boolean(s.busyBySession[activeSideId]) : false
  )
  const updatingConfig = useAgentsStore((s) =>
    activeSideId ? Boolean(s.updatingConfigBySession[activeSideId]) : false
  )
  const unknown = useAgentsStore((s) =>
    Boolean(activeSideId && s.outcomeUnknownBySession[activeSideId])
  )
  const sessionError = useAgentsStore((s) =>
    activeSideId ? (s.errorBySession[activeSideId] ?? null) : null
  )
  const history = useAgentsStore((s) =>
    activeSideId ? s.historyBySession[activeSideId] : undefined
  )
  const sendTurn = useAgentsStore((s) => s.sendTurn)
  const approve = useAgentsStore((s) => s.approve)
  const setConfigOption = useAgentsStore((s) => s.setConfigOption)
  const clearSessionError = useAgentsStore((s) => s.clearSessionError)

  const drawerRef = useRef<HTMLDivElement | null>(null)
  const { feedRef, handleFeedScroll, pinToBottom, unpin } = useChatScroll(
    open,
    agentSession?.lastSeq
  )

  useEffect(() => {
    if (open && activeSideId) {
      return useAgentsStore.getState().retainHistory(activeSideId, 'live')
    }
  }, [open, activeSideId])

  const status: AgentStatus = activeRecord
    ? activeRecord.capabilities
      ? activeRecord.status
      : (agentSession?.status ?? 'idle')
    : 'idle'
  const isRunning = Boolean(activeSideId && status === 'running')
  const isExited = Boolean(activeSideId && status === 'exited')
  const queue = useSessionQueue(
    activeSideId,
    open && !hostOffline && Boolean(activeSideId) && activeRecord?.management !== 'archived',
    isRunning
  )
  const enqueue =
    Boolean(activeSideId) &&
    !hostOffline &&
    (isRunning ||
      (Boolean(queue.queue?.items.length) && !queue.queue?.paused && status !== 'waiting_input'))

  if (!open) return null

  const capabilities = activeRecord?.capabilities
  const canSend =
    !hostOffline &&
    !creating &&
    (!activeSideId || (capabilities?.includes('send') ?? (!isRunning && !isExited)))
  const canInterrupt =
    Boolean(activeSideId) && !hostOffline && (capabilities?.includes('interrupt') ?? isRunning)
  const canConfigure =
    Boolean(activeSideId) && !hostOffline && (capabilities?.includes('configure') ?? !isExited)
  const canApprove =
    Boolean(activeSideId) && !hostOffline && (capabilities?.includes('approve') ?? !isExited)
  const pendingApprovals = (agentSession?.approvals ?? []).filter((a) => a.status === 'pending')
  const turns = activeSideId ? (agentSession?.turns ?? []) : []
  const activeKind = activeRecord?.agentKind ?? parentRecord?.agentKind ?? null
  const statusMeta = mapStatus(status, t)

  const fallbackSafetyTier: PermissionTier =
    normalizePermissionTier(activeRecord?.launch?.safetyMode, activeKind) ?? 'plan'
  const synthesizedModeOption: AgentConfigOption = {
    id: 'mode',
    name: t('chat.configCategoryMode'),
    category: 'mode',
    type: 'select',
    currentValue: fallbackSafetyTier,
    options: enginePermissionChoices(activeKind)
  }
  const liveOptions = (agentSession?.configOptions ?? []).map((opt) =>
    opt.id === 'mode'
      ? {
          ...opt,
          options:
            activeKind === 'antigravity' || activeKind === 'claude' || activeKind === 'codex'
              ? enginePermissionChoices(activeKind)
              : opt.options
        }
      : opt
  )
  const configOptions =
    liveOptions.length > 0
      ? liveOptions.some((o) => o.id === 'mode')
        ? liveOptions
        : [...liveOptions, synthesizedModeOption]
      : [synthesizedModeOption]

  const handleSideSubmit = async (
    rawText: string,
    attachments: readonly ChatAttachmentRef[] = [],
    insert = false
  ) => {
    pinToBottom()
    await onSubmit(rawText, attachments, insert)
  }

  const handleStop = async () => {
    if (!activeSideId || busy || !canInterrupt) return
    await sendTurn(activeSideId, '', { interrupt: true })
  }

  return (
    <>
      <div
        className="hb-side-drawer__backdrop"
        aria-hidden="true"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        className="hb-side-drawer"
        aria-label={t('chat.sideChatTitle')}
      >
        <header className="hb-side-drawer__header">
          <div className="hb-side-drawer__title-group">
            <StatusIcon tone={statusMeta.tone} pulse={statusMeta.pulse} title={statusMeta.label}>
              <SideChatIcon size={15} aria-hidden />
            </StatusIcon>
            <div className="hb-side-drawer__title-meta">
              <span className="hb-side-drawer__title">{t('chat.sideChatTitle')}</span>
              <span className="hb-side-drawer__subtitle">{t('chat.sideChatReadonlyHint')}</span>
            </div>
          </div>

          <div className="hb-side-drawer__actions">
            <Button
              size="sm"
              variant="ghost"
              title={t('chat.sideChatNew')}
              aria-label={t('chat.sideChatNew')}
              disabled={creating || hostOffline}
              onClick={() => onSelectSide(null)}
            >
              <PlusIcon size={14} aria-hidden />
            </Button>
            {activeSideId ? (
              <Button
                size="sm"
                variant="secondary"
                title={t('chat.sideChatPromote')}
                disabled={creating || hostOffline}
                onClick={() => void onPromote(activeSideId)}
              >
                <ArrowUpRightIcon size={13} aria-hidden />
                <span>{t('chat.sideChatPromote')}</span>
              </Button>
            ) : null}
            {activeSideId && onArchive && !isRunning ? (
              <Button
                size="sm"
                variant="ghost"
                title={t('chat.sideChatArchive')}
                aria-label={t('chat.sideChatArchive')}
                disabled={creating || hostOffline}
                onClick={() => void onArchive(activeSideId)}
              >
                <TrashIcon size={13} aria-hidden />
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              title={t('common.close')}
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <CloseIcon size={15} aria-hidden />
            </Button>
          </div>
        </header>

        {sideSessions.length > 0 ? (
          <div className="hb-side-drawer__switcher">
            <Select
              ariaLabel={t('chat.sideChatSelectAria')}
              value={activeSideId ?? '__new__'}
              options={[
                { value: '__new__', label: `+ ${t('chat.sideChatNew')}` },
                ...sideSessions.map((s) => ({
                  value: s.sessionId,
                  label: s.title || s.sessionId
                }))
              ]}
              onValueChange={(value) => onSelectSide(value === '__new__' ? null : value)}
            />
            <Badge variant="neutral">{sideSessions.length}</Badge>
          </div>
        ) : null}

        {hostOffline ? (
          <Banner layout="strip" variant="info">
            {t('nodes.hostOfflineReadonly')}
          </Banner>
        ) : null}

        <div className="hb-side-drawer__viewport">
          <div ref={feedRef} className="hb-chat__feed hb-side-drawer__feed" onScroll={handleFeedScroll}>
            <div className="hb-chat__feed-inner">
              {activeSideId && history ? (
                <>
                  <HistoryPager
                    page={history}
                    viewport={feedRef}
                    visible={open}
                    onEarlier={() => useAgentsStore.getState().loadOlder(activeSideId)}
                    onRetry={() => void useAgentsStore.getState().retryHistory(activeSideId)}
                    unpin={unpin}
                  />
                  <PastApprovals entries={history.approvals} />
                </>
              ) : null}

              {turns.length === 0 ? (
                <EmptyState
                  compact
                  icon={<SideChatIcon size={20} />}
                  title={t('chat.sideChatEmptyTitle')}
                  description={t('chat.sideChatEmptyDesc')}
                />
              ) : (
                turns.map((turn, index) => (
                  <TurnView
                    key={turn.turnId}
                    sessionId={activeSideId ?? undefined}
                    active={isRunning && index === turns.length - 1}
                    turn={turn}
                    resolveLocalImageUrl={resolveLocalImageUrl}
                    loadLocalImageUrl={loadLocalImageUrl}
                    onQuote={onAddQuote}
                    onQuoteToMain={onQuoteToMain}
                  />
                ))
              )}
            </div>
          </div>

          <SelectionQuoteToolbar
            containerRef={feedRef}
            enabled={open}
            isSideChat
            onQuote={onAddQuote}
            onQuoteToMain={onQuoteToMain}
          />
        </div>

        <div className="hb-side-drawer__composer">
          <ComposerDock
            queue={activeSideId ? queue : undefined}
            enqueue={enqueue}
            running={isRunning}
            sessionId={activeSideId ?? undefined}
            workspaceId={activeRecord?.workspaceId ?? parentRecord?.workspaceId}
            agentKind={activeKind}
            isPureBotChat={Boolean(
              (activeRecord?.botId ?? parentRecord?.botId) &&
                (activeRecord?.workspaceId ?? parentRecord?.workspaceId) === '__harbor_bots__'
            )}
            hostOffline={hostOffline}
            sessionStatus={status}
            turns={turns}
            availableCommands={agentSession?.availableCommands}
            visible={open}
            focused={open}
            draft={draft}
            quotes={quotes}
            focusSignal={focusSignal}
            onRemoveQuote={onRemoveQuote}
            modeKey="structured"
            placeholder={
              hostOffline
                ? t('nodes.hostOfflineReadonly')
                : isRunning
                  ? t('chat.placeholderRunning')
                  : t('chat.sideChatEmptyTitle')
            }
            busy={busy || creating}
            canSend={canSend}
            canInterrupt={canInterrupt}
            canConfigure={canConfigure}
            canApprove={canApprove}
            isExited={isExited}
            updatingConfig={updatingConfig}
            configOptions={configOptions}
            agentModeLabel={activeKind ? `${activeKind} · Plan` : 'Plan'}
            pendingApprovals={pendingApprovals}
            sessionError={sessionError}
            outcomeUnknown={unknown}
            statusErrorReason={status === 'error' ? (agentSession?.statusReason ?? null) : null}
            onDraftChange={onDraftChange}
            onSubmit={(text, attachments, insert) => void handleSideSubmit(text, attachments, insert)}
            onStop={() => void handleStop()}
            onApprove={(requestId, decision) => {
              if (activeSideId && open && canApprove) void approve(activeSideId, requestId, decision)
            }}
            onConfigChange={(configId, value) => {
              if (activeSideId && open && canConfigure) void setConfigOption(activeSideId, configId, value)
            }}
            onDismissError={() => {
              if (activeSideId) clearSessionError(activeSideId)
            }}
            inlineConfig
            sideChatEnabled={false}
          />
        </div>
      </aside>
    </>
  )
}
