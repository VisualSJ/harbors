import { useStore, type StoreApi } from 'zustand'
import { SessionTurn, useChatHistory, useChatSession } from './SessionTurn.js'
import type {
  AgentModelOptions,
  AgentStatus,
  SessionId,
  SessionRecord
} from '@harbor/contracts'
import { useEffect, useRef } from 'react'
import {
  ArrowUpRightIcon,
  Banner,
  CloseIcon,
  EmptyState,
  HistoryPager,
  PastApprovals,
  StatusDot,
  Tooltip,
  TrashIcon,
  useDrawerMotion,
  useT
} from '../../design-system/index.js'
import {
  mergeRestoredDraftText,
  useAgentsStore,
  useSessionQueue,
  type ChatAttachmentRef
} from '../../state-agents/index.js'
import { ComposerDock, type ComposerDockProps } from './ComposerDock.js'
import { SelectionQuoteToolbar } from './SelectionQuoteToolbar.js'
import { OptimisticTurnView, type MessageQuotePayload } from './TurnView.js'
import {
  hasTurnSubstantiveProgress,
  mapStatus,
  questionMode,
  resolveFallbackStatusErrorReason
} from './chat-helpers.js'
import type { ChatQuoteItem } from './quote-helpers.js'
import { JumpToLatest } from './JumpToLatest.js'
import { useChatScroll } from './use-chat-scroll.js'

export interface SideChatDrawerProps {
  readonly open: boolean
  readonly hostOffline?: boolean
  readonly historyOffline?: boolean
  readonly parentRecord?: SessionRecord
  readonly sideSession: SessionRecord | null
  readonly draftStore: StoreApi<string>
  readonly quotes: readonly ChatQuoteItem[]
  readonly focusSignal: number
  readonly creating: boolean
  readonly modelOptions?: readonly AgentModelOptions[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly onClose: () => void
  readonly onAddQuote: (payload: MessageQuotePayload) => void
  readonly onRemoveQuote: (quoteId: string) => void
  readonly onQuoteToMain: (payload: MessageQuotePayload) => void
  readonly onSubmit: (
    rawText: string,
    attachments?: readonly ChatAttachmentRef[],
    insert?: boolean
  ) => Promise<void>
  readonly onPromote: (sideSessionId: SessionId) => Promise<void>
  readonly onClear?: (sideSessionId: SessionId) => Promise<void>
}

function SideComposer({ draftStore, ...props }: Omit<ComposerDockProps, 'draft' | 'onDraftChange'> & {
  draftStore: StoreApi<string>
}) {
  const text = useStore(draftStore)
  return <ComposerDock {...props} draft={text} onDraftChange={draftStore.setState} />
}

export function SideChatDrawer({
  open,
  hostOffline = false,
  historyOffline = false,
  parentRecord,
  sideSession,
  draftStore,
  quotes,
  focusSignal,
  creating,
  resolveLocalImageUrl,
  loadLocalImageUrl,
  onClose,
  onAddQuote,
  onRemoveQuote,
  onQuoteToMain,
  onSubmit,
  onPromote,
  onClear
}: SideChatDrawerProps) {
  const t = useT()
  const activeSideId = sideSession?.sessionId ?? null
  const activeRecord = sideSession ?? undefined
  const agentSession = useChatSession(activeSideId)
  const busy = useAgentsStore((s) =>
    activeSideId ? Boolean(s.busyBySession[activeSideId]) : false
  )
  const unknown = useAgentsStore((s) =>
    Boolean(activeSideId && s.outcomeUnknownBySession[activeSideId])
  )
  const sessionError = useAgentsStore((s) =>
    activeSideId ? (s.errorBySession[activeSideId] ?? null) : null
  )
  const history = useChatHistory(activeSideId)
  const optimisticItems = useAgentsStore((s) =>
    activeSideId ? s.optimisticBySession[activeSideId] : undefined
  )
  const sendTurn = useAgentsStore((s) => s.sendTurn)
  const approve = useAgentsStore((s) => s.approve)
  const clearSessionError = useAgentsStore((s) => s.clearSessionError)

  const drawerRef = useRef<HTMLElement | null>(null)
  useDrawerMotion(drawerRef, open, 'sheet')
  const { feedRef, handleFeedScroll, showJumpButton, handleJumpToLatest, pinToBottom, followsTail, unpin } = useChatScroll(open, activeSideId)

  useEffect(() => {
    if (open && activeSideId && !historyOffline) {
      return useAgentsStore.getState().retainHistory(activeSideId, 'live', followsTail)
    }
  }, [open, activeSideId, historyOffline, followsTail])

  const status: AgentStatus = activeRecord
    ? activeRecord.capabilities
      ? activeRecord.status
      : (agentSession?.status ?? 'idle')
    : 'idle'
  const isRunning = Boolean(activeSideId && status === 'running')
  const isWaitingApproval = Boolean(activeSideId && status === 'waiting_approval')
  const isExited = Boolean(activeSideId && status === 'exited')
  const optimisticTurns = (optimisticItems ?? []).filter((it) => it.placement === 'turn')
  const optimisticQueued = (optimisticItems ?? []).filter((it) => it.placement === 'queue')
  const hasStartingOptimisticTurn = optimisticTurns.some((it) => it.status === 'sending')
  const hiddenQueueClientIds = new Set(optimisticTurns.map((it) => it.clientMessageId))
  const queue = useSessionQueue(
    activeSideId,
    open && !hostOffline && Boolean(activeSideId) && activeRecord?.management !== 'archived',
    isRunning || isWaitingApproval
  )
  const enqueue =
    Boolean(activeSideId) &&
    !hostOffline &&
    (isRunning ||
      isWaitingApproval ||
      hasStartingOptimisticTurn ||
      (Boolean(queue.queue?.items.length) && !queue.queue?.paused && status !== 'waiting_input'))

  const capabilities = activeRecord?.capabilities
  const canSend =
    !hostOffline &&
    !creating &&
    (!activeSideId || (capabilities?.includes('send') ?? (!isRunning && !isExited)))
  const canInterrupt =
    Boolean(activeSideId) && !hostOffline && (capabilities?.includes('interrupt') ?? isRunning)
  const canApprove =
    Boolean(activeSideId) && !hostOffline && (capabilities?.includes('approve') ?? !isExited)
  const pendingApprovals = (agentSession?.approvals ?? []).filter((a) => a.status === 'pending')
  const turns = activeSideId ? (agentSession?.turns ?? []) : []
  const activeKind = activeRecord?.agentKind ?? parentRecord?.agentKind ?? null
  const statusMeta = mapStatus(status, t)
  const showStatusDot = Boolean(activeSideId && statusMeta.tone !== 'idle' && statusMeta.tone !== 'muted')
  const drawerState = open ? 'open' : 'closed'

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
    <div
      className="hb-side-drawer-slot"
      data-state={drawerState}
      aria-hidden={!open || undefined}
      inert={!open}
    >
      <div
        className="hb-side-drawer__backdrop"
        data-state={drawerState}
        aria-hidden="true"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className="hb-side-drawer"
        data-state={drawerState}
        aria-label={t('chat.sideChatTitle')}
        aria-hidden={!open || undefined}
        inert={!open}
      >
        <header className="hb-side-drawer__header">
          <div className="hb-side-drawer__title-group">
            {showStatusDot ? <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} /> : null}
            <div className="hb-side-drawer__title-meta">
              <span className="hb-side-drawer__title">{t('chat.sideChatTitle')}</span>
              <span className="hb-side-drawer__subtitle">{t('chat.sideChatReadonlyHint')}</span>
            </div>
          </div>

          <div className="hb-side-drawer__actions">
            {activeSideId && onClear && !isRunning ? (
              <Tooltip content={t('chat.sideChatArchive')}>
                <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                  size="sm"
                  aria-label={t('chat.sideChatClear')}
                  disabled={creating || hostOffline}
                  onClick={() => void onClear(activeSideId)}
                >
                  <TrashIcon size={14} aria-hidden />
                </v-button>
              </Tooltip>
            ) : null}
            {activeSideId ? (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                title={t('chat.sideChatPromote')}
                disabled={creating || hostOffline}
                onClick={() => void onPromote(activeSideId)}
              >
                <ArrowUpRightIcon size={13} aria-hidden />
                <span>{t('chat.sideChatPromote')}</span>
              </v-button>
            ) : null}
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
              size="sm"
              title={t('common.close')}
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <CloseIcon size={15} aria-hidden />
            </v-button>
          </div>
        </header>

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
                  {!historyOffline && <HistoryPager
                    key={activeSideId}
                    page={history}
                    viewport={feedRef}
                    visible={open}
                    hideLiveError
                    onEarlier={() => useAgentsStore.getState().loadOlder(activeSideId)}
                    onRetry={() => void useAgentsStore.getState().retryHistory(activeSideId)}
                    unpin={unpin} followsTail={followsTail}
                  />}
                  <PastApprovals entries={history.approvals} />
                </>
              ) : null}

              {turns.length === 0 && optimisticTurns.length === 0 ? (
                historyOffline && activeSideId ? <p>{t('history.noCachedMessages')}</p> : <EmptyState
                  compact
                  title={t('chat.sideChatEmptyTitle')}
                  description={t('chat.sideChatEmptyDesc')}
                />
              ) : (
                turns.map((turn, index) => (
                  <SessionTurn
                    key={turn.turnId}
                    sessionId={activeSideId ?? undefined}
                    active={isRunning && index === turns.length - 1}
                    questionMode={index === turns.length - 1 && !unknown && !busy &&
                      open && !creating && activeRecord?.management !== 'archived'
                        ? questionMode(status, canSend, canInterrupt) : undefined}
                    turn={turn}
                    onContinue={
                      activeSideId &&
                      index === turns.length - 1 &&
                      turn.status === 'interrupted' &&
                      canSend &&
                      !busy
                        ? () => {
                            pinToBottom()
                            void sendTurn(activeSideId, t('chat.continuePrompt'))
                          }
                        : undefined
                    }
                    onRetryFailed={
                      activeSideId &&
                      index === turns.length - 1 &&
                      turn.status === 'failed' &&
                      canSend &&
                      !busy
                        ? () => {
                            const targetId = activeSideId
                            const hasProgress = hasTurnSubstantiveProgress(turn)
                            const attachmentRefs = !hasProgress && turn.attachments?.length
                              ? turn.attachments.map((a) => ({ id: a.id }))
                              : undefined
                            const retryText = hasProgress
                              ? t('chat.continuePrompt')
                              : (turn.userPrompt?.trim() || (attachmentRefs?.length ? '' : t('chat.retryPrompt')))
                            pinToBottom()
                            void sendTurn(
                              targetId,
                              retryText,
                              attachmentRefs?.length ? { attachments: attachmentRefs } : undefined
                            )
                          }
                        : undefined
                    }
                    resolveLocalImageUrl={resolveLocalImageUrl}
                    loadLocalImageUrl={loadLocalImageUrl}
                    onQuote={onAddQuote}
                    onQuoteToMain={onQuoteToMain}
                  />
                ))
              )}
              {activeSideId &&
                optimisticTurns.map((opt) => (
                  <OptimisticTurnView
                    key={opt.clientMessageId}
                    item={opt}
                    waking={status === 'dormant'}
                    onRetry={(cid) =>
                      void useAgentsStore.getState().retryOptimisticMessage(activeSideId, cid)
                    }
                    onWithdraw={(cid) => {
                      const removedItem = useAgentsStore
                        .getState()
                        .withdrawOptimisticMessage(activeSideId, cid, { skipDraftRestore: true })
                      if (removedItem?.rawText) {
                        draftStore.setState(draft => mergeRestoredDraftText(draft, removedItem.rawText))
                      }
                    }}
                  />
                ))}
            </div>
          </div>

          <SelectionQuoteToolbar
            containerRef={feedRef}
            enabled={open}
            isSideChat
            onQuote={onAddQuote}
            onQuoteToMain={onQuoteToMain}
          />
          <JumpToLatest visible={showJumpButton} onJump={handleJumpToLatest} />
        </div>

        <div className="hb-side-drawer__composer">
          <SideComposer
            queue={activeSideId ? queue : undefined}
            hiddenQueueClientIds={hiddenQueueClientIds}
            optimisticQueueItems={optimisticQueued}
            onWithdrawQueuedText={(restored) => {
              draftStore.setState(draft => mergeRestoredDraftText(draft, restored))
            }}
            onRetryOptimistic={
              activeSideId
                ? (cid) => void useAgentsStore.getState().retryOptimisticMessage(activeSideId, cid)
                : undefined
            }
            onWithdrawOptimistic={
              activeSideId
                ? (cid) => {
                    const removedItem = useAgentsStore
                      .getState()
                      .withdrawOptimisticMessage(activeSideId, cid, { skipDraftRestore: true })
                    if (removedItem?.rawText) {
                      draftStore.setState(draft => mergeRestoredDraftText(draft, removedItem.rawText))
                    }
                  }
                : undefined
            }
            onDismissOptimistic={
              activeSideId
                ? (cid) => useAgentsStore.getState().dismissOptimisticMessage(activeSideId, cid)
                : undefined
            }
            enqueue={enqueue}
            running={isRunning || isWaitingApproval}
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
            draftStore={draftStore}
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
            canConfigure={false}
            canApprove={canApprove}
            isExited={isExited}
            updatingConfig={false}
            configOptions={[]}
            agentModeLabel="Plan"
            pendingApprovals={pendingApprovals}
            historySyncError={
              activeSideId && !historyOffline && history?.error && !history.olderFailed
                ? {
                    message: history.error,
                    retrying: history.loading || history.loadingOlder,
                    onRetry: () => void useAgentsStore.getState().retryHistory(activeSideId)
                  }
                : null
            }
            sessionError={sessionError}
            outcomeUnknown={unknown}
            statusErrorReason={resolveFallbackStatusErrorReason(
              status,
              agentSession?.statusReason,
              turns
            )}
            onSubmit={(text, attachments, insert) =>
              void handleSideSubmit(text, attachments, insert)
            }
            onStop={() => void handleStop()}
            onApprove={(requestId, decision) => {
              if (activeSideId && open && canApprove) void approve(activeSideId, requestId, decision)
            }}
            onConfigChange={() => {}}
            onDismissError={() => {
              if (activeSideId) clearSessionError(activeSideId)
            }}
            inlineConfig={false}
            minimalSideChat
            sideChatEnabled={false}
          />
        </div>
      </aside>
    </div>
  )
}
