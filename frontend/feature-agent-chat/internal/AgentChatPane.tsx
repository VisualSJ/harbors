import { resourceHost } from '@harbor/contracts'
import type { AgentStatus, SessionId, SessionRecord } from '@harbor/contracts'
import type { ChatSendGuard } from '../../plugin-api/index.js'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Badge,
  Banner,
  Button,
  DiffIcon,
  EmptyState,
  HistoryPager,
  Panel,
  PastApprovals,
  StatusIcon,
  ChatIcon,
  TerminalIcon,
  Tooltip,
  useT,
  type I18nKey
} from '../../design-system/index.js'
import { useAgentsStore, useTextDraft, useSessionQueue, type ChatAttachmentRef } from '../../state-agents/index.js'
import { ArrowDownIcon, mapStatus, SparkIcon } from './chat-helpers.js'
import { ComposerDock } from './ComposerDock.js'
import { TurnView } from './TurnView.js'
import { useChatScroll } from './use-chat-scroll.js'
import './agent-chat.css'

export interface AgentChatPaneProps {
  readonly runDefaults?: { model?: string; effort?: string }
  readonly sessionId: SessionId | null
  readonly visible?: boolean
  readonly focused?: boolean
  readonly record?: SessionRecord
  readonly sessionTitle?: string
  readonly sessionSubtitle?: string
  readonly workspaceName?: string
  readonly conversationGoal?: (fallback: ReactNode, disabled: boolean, guard: ChatSendGuard) => ReactNode
  readonly extraHeaderActions?: ReactNode
  readonly emptyDescription?: string
  readonly starterPromptKeys?: readonly I18nKey[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly onOpenDiff?: () => Promise<unknown>
  readonly workerAction?: (worker: string) => (() => void) | undefined
  readonly onContinueInterrupted?: (resumeChat: () => void) => void
  readonly onLaunchAgent?: () => void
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
  sessionId,
  visible = true,
  focused = true,
  record,
  sessionTitle,
  sessionSubtitle,
  workspaceName,
  conversationGoal,
  extraHeaderActions,
  onOpenDiff,
  emptyDescription,
  starterPromptKeys = STARTER_PROMPT_KEYS,
  resolveLocalImageUrl,
  loadLocalImageUrl,
  workerAction, onLaunchAgent, onContinueInterrupted
}: AgentChatPaneProps) {
  const t = useT()
  const [diffFailed, setDiffFailed] = useState(false)
  const { text: draft, change: setDraft, sent } = useTextDraft(sessionId, visible)

  const agentSession = useAgentsStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const busy = useAgentsStore((s) => (sessionId ? Boolean(s.busyBySession[sessionId]) : false))
  const updatingConfig = useAgentsStore((s) =>
    sessionId ? Boolean(s.updatingConfigBySession[sessionId]) : false
  )
  const catalog = useAgentsStore((s) => s.catalog)
  const unknown = useAgentsStore((s) => Boolean(sessionId && s.outcomeUnknownBySession[sessionId]))
  const sessionError = useAgentsStore((s) =>
    sessionId ? (s.errorBySession[sessionId] ?? null) : null
  )
  const sendGuard = useRef<ChatSendGuard>({})
  const sendTurn = useAgentsStore((s) => s.sendTurn)
  const approve = useAgentsStore((s) => s.approve)
  const setConfigOption = useAgentsStore((s) => s.setConfigOption)
  const hibernateSession = useAgentsStore((s) => s.hibernateSession)
  const clearSessionError = useAgentsStore((s) => s.clearSessionError)
  const history = useAgentsStore((s) => (sessionId ? s.historyBySession[sessionId] : undefined))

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
  const queue = useSessionQueue(sessionId, visible && isStructured && record?.management !== 'archived', isRunning)
  const enqueue = isRunning || (!!queue.queue?.items.length && !queue.queue.paused && status !== 'waiting_input' && !record?.interaction)
  const isExited = status === 'exited'
  const firstTurn = status === 'dormant' && !!record?.botId && !record.externalSessionId && !record.resumable
  const unavailable =
    !firstTurn && status === 'dormant' &&
    !!record?.agentKind && !resourceHost(sessionId) &&
    catalog.length > 0 &&
    !catalog.some((entry) => entry.kind === record.agentKind && entry.installed)
  const canSend = !unavailable && (capabilities?.includes('send') ?? (!isRunning && !isExited))
  const canInterrupt = capabilities?.includes('interrupt') ?? isRunning
  const canConfigure = !unavailable && (capabilities?.includes('configure') ?? !isExited)
  const canApprove = capabilities?.includes('approve') ?? !isExited
  const statusErrorReason = status === 'error' ? (agentSession?.statusReason ?? null) : null
  const turns = agentSession?.turns ?? []

  if (isPlainTerminal) {
    return (
      <Panel
        title={
          <span className="hb-chat__title-row">
            <StatusIcon tone={statusMeta.tone} pulse={statusMeta.pulse} title={statusMeta.label}>
              <TerminalIcon size={15} aria-hidden />
            </StatusIcon>
            <span>{sessionTitle || sessionId}</span>
          </span>
        }
        actions={<Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>}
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
    const text = rawText.trim()
    if (!visible || (!text && !attachments.length) || busy || isExited || queue.busy) return
    const send = async () => {
      if (enqueue) {
        if (await queue.update(insert ? 'insert' : 'add', { content: text, attachments })) {
          for (const item of useAgentsStore.getState().draftsBySession[sessionId] ?? []) {
            if (attachments.some(a => a.id === item.meta?.id)) useAgentsStore.getState().removeAttachment(sessionId, item.key)
          }
          sent(rawText)
        }
      } else if (canSend && !insert) {
        pinToBottom()
        if (await sendTurn(sessionId, text, attachments.length ? { attachments } : undefined)) sent(rawText)
      }
    }
    if (sendGuard.current.beforeSend) sendGuard.current.beforeSend(text, send)
    else await send()
  }

  const handleStop = async () => {
    if (!visible || busy || !canInterrupt) return
    await sendTurn(sessionId, '', { interrupt: true })
  }

  const friendlyMode = isStructured ? t('mode.chat') : t('mode.classicTerminal')
  const agentModeLabel = `${agentSession?.agentKind ?? 'agent'} · ${friendlyMode}`
  const topBannerError = !isStructured ? sessionError : null
  const isDormant = status === 'dormant'
  const canHibernateNow =
    capabilities?.includes('hibernate') ??
    (isStructured &&
      status === 'idle' &&
      Boolean(agentSession?.resumable && agentSession?.externalSessionId))
  const composerPlaceholder = isExited
    ? t('chat.placeholderExited')
    : isRunning
      ? t('chat.placeholderRunning')
      : isDormant && !firstTurn
        ? t('chat.placeholderDormant')
        : t('chat.placeholderReady')

  return (
    <Panel
      className="hb-chat-panel"
      title={
        <span className="hb-chat__title-row">
          <StatusIcon tone={statusMeta.tone} pulse={statusMeta.pulse} title={statusMeta.label}>
            <ChatIcon size={15} aria-hidden />
          </StatusIcon>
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
          {onOpenDiff && (
            <Tooltip content={t('chat.openDiff')}>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('chat.openDiff')}
                onClick={() => {
                  setDiffFailed(false)
                  void onOpenDiff().catch(() => setDiffFailed(true))
                }}
              >
                <DiffIcon size={16} aria-hidden />
              </Button>
            </Tooltip>
          )}
          {extraHeaderActions}
          {canHibernateNow ? (
            <Tooltip content={t('chat.hibernateTitle')}>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void hibernateSession(sessionId)}
              >
                {t('chat.hibernate')}
              </Button>
            </Tooltip>
          ) : null}
        </>
      }
    >
      <div className="hb-chat">
        {!isStructured && turns.length > 0 ? (
          <Banner layout="strip" variant="info">
            {t('chat.classicTerminalBanner')}
          </Banner>
        ) : null}

        {diffFailed && (
          <Banner layout="strip" variant="warning">
            {t('chat.diffUnavailable')}
          </Banner>
        )}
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
                  />
                ))
              )}
            </div>
          </div>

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
            conversationGoal={conversationGoal && ((child, disabled) => conversationGoal(child, disabled, sendGuard.current))}
            interaction={record?.interaction}
            sessionId={sessionId}
            attachmentCapabilities={record?.attachmentCapabilities ?? agentSession?.attachmentCapabilities}
            visible={visible}
            focused={focused}
            draft={draft}
            modeKey={agentSession?.mode}
            placeholder={isExited || isRunning ? composerPlaceholder : t(isDormant && !firstTurn ? 'chat.resumePrompt' : 'chat.prompt')}
            hint={composerPlaceholder}
            busy={busy}
            canSend={canSend}
            canInterrupt={canInterrupt}
            canConfigure={canConfigure}
            canApprove={canApprove}
            isExited={isExited}
            updatingConfig={updatingConfig}
            configOptions={agentSession?.configOptions.filter(o =>
              o.id !== 'mode' || !(record?.botId || record?.createdByBotId) || record.agentKind !== 'antigravity') ?? []}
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
            onResetConfig={runDefaults && agentSession?.configOptions.some(o => o.id === 'model' &&
              o.options.some(c => c.value === (runDefaults.model ?? 'cli-default'))) ? async () => {
                if (!visible || !canConfigure || updatingConfig) return
                if (!await setConfigOption(sessionId, 'model', runDefaults.model ?? 'cli-default')) return
                const level = useAgentsStore.getState().bySession[sessionId]?.configOptions.find(o => o.id === 'thought_level')
                const value = runDefaults.effort ?? 'cli-default'
                if (level?.options.some(c => c.value === value)) await setConfigOption(sessionId, level.id, value)
              } : undefined}
            onConfigChange={(configId, value) => {
              if (visible && canConfigure) void setConfigOption(sessionId, configId, value)
            }}
            onDismissError={() => clearSessionError(sessionId)}
            newBotChat={!!record?.botId}
            onLaunchAgent={onLaunchAgent}
          />
        ) : null}
      </div>
    </Panel>
  )
}
