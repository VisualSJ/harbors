import type { AgentConfigChoice, AgentConfigOption, AgentStatus, SessionId, SessionRecord } from '@harbor/contracts'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Badge,
  Banner,
  Button,
  CopyButton,
  CpuIcon,
  DiffIcon,
  EmptyState,
  HistoryPager,
  PastApprovals,
  Panel,
  Select,
  ShieldIcon as LucideShieldIcon,
  SlidersIcon,
  StatusDot,
  Tooltip,
  ZapIcon,
  useT,
  type BadgeVariant,
  type I18nKey,
  type SelectOptionItem,
  type SelectTone,
  type StatusDotTone,
  type TranslatorFn
} from '../../design-system/index.js'
import {
  useAgentsStore,
  type AgentApprovalModel,
  type AgentTurnModel
} from '../../state-agents/index.js'
import { MarkdownContent } from './MarkdownContent.js'
import { ReasoningDisclosure } from './ReasoningDisclosure.js'
import { ToolActivityRun } from './ToolActivityRun.js'
import './agent-chat.css'

export interface AgentChatPaneProps {
  readonly sessionId: SessionId | null
  readonly visible?: boolean
  readonly focused?: boolean
  readonly record?: SessionRecord
  readonly sessionTitle?: string
  readonly sessionSubtitle?: string
  readonly workspaceName?: string
  readonly extraHeaderActions?: ReactNode
  readonly emptyDescription?: string
  readonly starterPromptKeys?: readonly I18nKey[]
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly onOpenDiff?: () => Promise<unknown>
  readonly onLaunchAgent?: () => void
}

const STARTER_PROMPT_KEYS: readonly I18nKey[] = [
  'chat.starter1',
  'chat.starter2',
  'chat.starter3'
]

const AUTO_SCROLL_THRESHOLD_PX = 48

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function formatApprovalPreview(detail: unknown): string {
  if (detail === undefined || detail === null) return ''
  if (typeof detail === 'string') return detail
  if (typeof detail === 'object' && !Array.isArray(detail)) {
    const rec = detail as Record<string, unknown>
    const cmd = rec.command ?? rec.cmd
    if (typeof cmd === 'string' && cmd.trim().length > 0 && Object.keys(rec).length === 1) {
      return cmd.trim()
    }
  }
  return formatJson(detail)
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

function mapStatus(
  status: AgentStatus,
  t: TranslatorFn
): {
  readonly tone: StatusDotTone
  readonly badge: BadgeVariant
  readonly pulse: boolean
  readonly label: string
} {
  switch (status) {
    case 'running':
      return { tone: 'running', badge: 'info', pulse: true, label: t('status.running') }
    case 'waiting_approval':
      return { tone: 'warning', badge: 'warning', pulse: true, label: t('status.waitingApproval') }
    case 'waiting_input':
      return { tone: 'waiting', badge: 'accent', pulse: false, label: t('status.waitingInput') }
    case 'dormant':
      return { tone: 'waiting', badge: 'neutral', pulse: false, label: t('status.dormant') }
    case 'error':
      return { tone: 'error', badge: 'danger', pulse: false, label: t('status.error') }
    case 'exited':
      return { tone: 'muted', badge: 'neutral', pulse: false, label: t('status.exited') }
    case 'idle':
    default:
      return { tone: 'idle', badge: 'success', pulse: false, label: t('status.idle') }
  }
}

function SparkIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2v2.1M8 11.7v2.1M2.2 8h2.1M11.7 8h2.1" />
      <circle cx="8" cy="8" r="2.2" />
    </svg>
  )
}

function ArrowDownIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3.25v9.5" />
      <path d="m4.25 9 3.75 3.75L11.75 9" />
    </svg>
  )
}

function ArrowUpIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 12.75v-9.5" />
      <path d="M4.25 7 8 3.25 11.75 7" />
    </svg>
  )
}

function StopSquareIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  )
}

function ShieldIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 1.75 13.25 4v3.8c0 3.2-2.2 5.45-5.25 6.45-3.05-1-5.25-3.25-5.25-6.45V4L8 1.75Z" />
      <path d="M8 5.75v3" />
      <circle cx="8" cy="10.75" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  )
}

function ReplyMetaBar({
  turn,
  assistantText
}: {
  readonly turn: AgentTurnModel
  readonly assistantText: string
}) {
  const t = useT()
  return (
    <div className="hb-chat__reply-meta hb-tabular">
      <div className="hb-chat__reply-actions">
        {assistantText ? (
          <CopyButton
            text={assistantText}
            size="sm"
            variant="ghost"
            ariaLabel={t('chat.copyResponseAria')}
            className="hb-chat__meta-copy"
          />
        ) : null}

        {turn.status === 'interrupted' ? (
          <Badge variant="warning">{t('chat.interrupted')}</Badge>
        ) : null}
        {turn.status === 'failed' ? <Badge variant="danger">{t('chat.failed')}</Badge> : null}
      </div>

      {turn.usage ? (
        <span className="hb-chat__usage">
          {t('chat.usage', {
            inTokens: formatNumber(turn.usage.inputTokens),
            outTokens: formatNumber(turn.usage.outputTokens)
          })}
          {turn.usage.cacheReadTokens
            ? t('chat.usageCache', { cacheTokens: formatNumber(turn.usage.cacheReadTokens) })
            : ''}
        </span>
      ) : null}
    </div>
  )
}

function TurnView({
  active,
  turn,
  resolveLocalImageUrl
}: {
  readonly active: boolean
  readonly turn: AgentTurnModel
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
}) {
  const t = useT()
  const thinkingMessages = turn.messages.filter((m) => m.role === 'thinking')
  const systemMessages = turn.messages.filter((m) => m.role === 'system')
  const assistantMessages = turn.messages.filter((m) => m.role === 'assistant')
  const combinedAssistantText = assistantMessages.map((m) => m.text).join('\n\n')
  const isTurnRunning = active && turn.status === 'running'
  const isWaitingFirstToken =
    isTurnRunning &&
    thinkingMessages.length === 0 &&
    assistantMessages.length === 0 &&
    turn.tools.length === 0

  return (
    <article data-history-row className="hb-chat__turn">
      {turn.userPrompt ? <div className="hb-chat__user-bubble">{turn.userPrompt}</div> : null}

      {thinkingMessages.length > 0 ? (
        <div className="hb-chat__activity-stack">
          {thinkingMessages.map((msg, idx) => {
            const isLastThinking = idx === thinkingMessages.length - 1
            const isActiveThinking =
              isTurnRunning &&
              isLastThinking &&
              turn.thinkingDurationMs === undefined &&
              assistantMessages.length === 0 &&
              turn.tools.length === 0

            const perMessageDuration =
              msg.startedAtMs !== undefined
                ? Math.max(0, msg.updatedAtMs - msg.startedAtMs)
                : undefined
            const durationMs =
              thinkingMessages.length === 1
                ? (turn.thinkingDurationMs ?? perMessageDuration)
                : (perMessageDuration ?? turn.thinkingDurationMs)

            return (
              <ReasoningDisclosure
                key={msg.messageId}
                text={msg.text}
                isActive={isActiveThinking}
                durationMs={durationMs}
              />
            )
          })}
        </div>
      ) : null}

      {turn.tools.length > 0 ? (
        <ToolActivityRun tools={turn.tools} turnRunning={isTurnRunning} />
      ) : null}

      {systemMessages.map((msg) => (
        <div key={msg.messageId} className="hb-chat__system">
          {msg.text}
        </div>
      ))}

      {assistantMessages.map((msg, idx) => {
        const isStreaming = isTurnRunning && idx === assistantMessages.length - 1
        return (
          <div key={msg.messageId} className="hb-chat__prose">
            <MarkdownContent
              content={msg.text}
              streaming={isStreaming}
              resolveLocalImageUrl={resolveLocalImageUrl}
            />
          </div>
        )
      })}

      {isWaitingFirstToken ? (
        <div className="hb-chat__working" role="status" aria-live="polite">
          <span className="hb-chat-tool__spinner" aria-hidden="true" />
          <span>{t('chat.thinking')}</span>
        </div>
      ) : null}

      {turn.errorMessage ? (
        <div className="hb-chat__turn-error" role="alert">
          {turn.errorMessage}
        </div>
      ) : null}

      {!isTurnRunning ? (
        <ReplyMetaBar turn={turn} assistantText={combinedAssistantText} />
      ) : null}
    </article>
  )
}

function resolveConfigCategory(option: AgentConfigOption): 'model' | 'thought_level' | 'mode' | 'other' {
  const key = (option.category ?? option.id).toLowerCase()
  if (key === 'model') return 'model'
  if (key === 'thought_level' || key === 'thinking' || key === 'reasoning_effort') return 'thought_level'
  if (key === 'mode' || key === 'permission_mode' || key === 'approval_policy') return 'mode'
  return 'other'
}

function localizeConfigCategoryLabel(option: AgentConfigOption, t: TranslatorFn): string {
  const cat = resolveConfigCategory(option)
  if (cat === 'model') return t('chat.configCategoryModel')
  if (cat === 'thought_level') return t('chat.configCategoryThought')
  if (cat === 'mode') return t('chat.configCategoryMode')
  return option.name
}

function localizeConfigChoiceLabel(
  option: AgentConfigOption,
  choice: AgentConfigChoice,
  t: TranslatorFn
): string {
  const cat = resolveConfigCategory(option)
  if (choice.value === 'cli-default') return t('chat.cliDefault')
  const val = choice.value.toLowerCase()
  if (cat === 'thought_level') {
    if (val === 'low' || val === 'fast') return t('chat.configThoughtLow')
    if (val === 'medium' || val === 'balanced') return t('chat.configThoughtMedium')
    if (val === 'high' || val === 'deep') return t('chat.configThoughtHigh')
    if (val === 'xhigh' || val === 'extra') return t('chat.configThoughtXhigh')
  }
  if (cat === 'mode') {
    if (val === 'default') return t('chat.configModeDefault')
    if (val === 'accept-edits' || val === 'accept_edits') return t('chat.configModeAcceptEdits')
    if (val === 'auto') return t('chat.configModeAuto')
    if (val === 'plan') return t('chat.configModePlan')
  }
  return choice.name
}

function localizeConfigChoiceDesc(
  option: AgentConfigOption,
  choice: AgentConfigChoice | undefined,
  t: TranslatorFn
): string | undefined {
  if (!choice) return option.description
  const cat = resolveConfigCategory(option)
  const val = choice.value.toLowerCase()
  if (cat === 'mode') {
    if (val === 'default') return t('chat.configModeDefaultDesc')
    if (val === 'accept-edits' || val === 'accept_edits') return t('chat.configModeAcceptEditsDesc')
    if (val === 'auto') return t('chat.configModeAutoDesc')
    if (val === 'plan') return t('chat.configModePlanDesc')
  }
  return choice.description ?? option.description
}

function ComposerConfigBar({
  options,
  disabled,
  updating,
  onChange
}: {
  readonly options: readonly AgentConfigOption[]
  readonly disabled: boolean
  readonly updating: boolean
  readonly onChange: (configId: string, value: string) => void
}) {
  const t = useT()
  if (options.length === 0) return null

  return (
    <div
      className="hb-chat__config-bar"
      role="group"
      aria-label={t('chat.configToolbarAria')}
    >
      {options.map((option) => {
        const cat = resolveConfigCategory(option)
        const categoryLabel = localizeConfigCategoryLabel(option, t)
        const activeChoice = option.options.find((c) => c.value === option.currentValue)
        const activeDesc = localizeConfigChoiceDesc(option, activeChoice, t)
        const tooltip = activeDesc ? `${categoryLabel}: ${activeDesc}` : categoryLabel

        const isAutoSafety =
          cat === 'mode' &&
          (option.currentValue === 'auto' || option.currentValue === 'accept-edits')
        const isFastThought = cat === 'thought_level' && option.currentValue === 'low'

        const tone: SelectTone = isAutoSafety
          ? 'warning'
          : isFastThought
            ? 'accent'
            : 'neutral'

        const items: readonly SelectOptionItem[] = option.options.map((choice) => ({
          value: choice.value,
          label: localizeConfigChoiceLabel(option, choice, t),
          description: localizeConfigChoiceDesc(option, choice, t)
        }))

        const leadingIcon =
          cat === 'model' ? (
            <CpuIcon size={12} strokeWidth={1.75} />
          ) : cat === 'thought_level' ? (
            <ZapIcon size={12} strokeWidth={1.75} />
          ) : cat === 'mode' ? (
            <LucideShieldIcon size={12} strokeWidth={1.75} />
          ) : (
            <SlidersIcon size={12} strokeWidth={1.75} />
          )

        return (
          <Select
            key={option.id}
            variant="pill"
            tone={tone}
            side="top"
            align="start"
            ariaLabel={categoryLabel}
            title={tooltip}
            leadingIcon={leadingIcon}
            value={option.currentValue}
            options={items}
            disabled={disabled || updating}
            className={
              cat === 'model' ? 'hb-chat__config-select--model' : 'hb-chat__config-select--compact'
            }
            onValueChange={(nextValue) => onChange(option.id, nextValue)}
          />
        )
      })}
    </div>
  )
}

function ApprovalDock({
  approvals,
  busy,
  onDecision
}: {
  readonly approvals: readonly AgentApprovalModel[]
  readonly busy: boolean
  readonly onDecision: (requestId: string, decision: 'allow' | 'deny') => void
}) {
  const t = useT()
  if (approvals.length === 0) return null

  return (
    <div className="hb-chat__approval-dock" role="region" aria-label={t('chat.approvalsAria')}>
      {approvals.map((item) => {
        const preview = formatApprovalPreview(item.detail)
        return (
          <div key={item.requestId} className="hb-chat__approval-card">
            <div className="hb-chat__approval-header">
              <div className="hb-chat__approval-heading">
                <span className="hb-chat__approval-icon">
                  <ShieldIcon />
                </span>
                <Badge variant="warning">{item.action}</Badge>
                <strong className="hb-chat__approval-title" title={item.title}>
                  {item.title}
                </strong>
              </div>
              <div className="hb-chat__approval-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  className="hb-chat__deny-btn"
                  disabled={busy}
                  onClick={() => onDecision(item.requestId, 'deny')}
                >
                  {t('chat.deny')}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => onDecision(item.requestId, 'allow')}
                >
                  {t('chat.allow')}
                </Button>
              </div>
            </div>
            {preview ? <pre className="hb-chat__approval-preview">{preview}</pre> : null}
          </div>
        )
      })}
    </div>
  )
}

export function AgentChatPane(props: AgentChatPaneProps) {
  // Local drafts, scroll pinning and pending sends belong to this session.
  return <SessionChat key={props.sessionId} {...props} />
}

function SessionChat({
  sessionId,
  visible = true,
  focused = true,
  record,
  sessionTitle,
  sessionSubtitle,
  workspaceName,
  extraHeaderActions,
  onOpenDiff,
  emptyDescription,
  starterPromptKeys = STARTER_PROMPT_KEYS,
  resolveLocalImageUrl,
  onLaunchAgent
}: AgentChatPaneProps) {
  const t = useT()
  const [diffFailed, setDiffFailed] = useState(false)
  const [draft, setDraft] = useState('')
  const [showJumpButton, setShowJumpButton] = useState(false)

  const feedRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const isPinnedRef = useRef(true)

  const agentSession = useAgentsStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const busy = useAgentsStore((s) => (sessionId ? Boolean(s.busyBySession[sessionId]) : false))
  const updatingConfig = useAgentsStore((s) =>
    sessionId ? Boolean(s.updatingConfigBySession[sessionId]) : false
  )
  const catalog = useAgentsStore(s => s.catalog)
  const unknown = useAgentsStore(s => sessionId && s.outcomeUnknownBySession[sessionId])
  const sessionError = useAgentsStore((s) =>
    sessionId ? (s.errorBySession[sessionId] ?? null) : null
  )
  const sendTurn = useAgentsStore((s) => s.sendTurn)
  const approve = useAgentsStore((s) => s.approve)
  const setConfigOption = useAgentsStore((s) => s.setConfigOption)
  const hibernateSession = useAgentsStore((s) => s.hibernateSession)
  const clearSessionError = useAgentsStore((s) => s.clearSessionError)

  const history = useAgentsStore(s => sessionId ? s.historyBySession[sessionId] : undefined)
  useEffect(() => {
    if (sessionId && visible) return useAgentsStore.getState().retainHistory(sessionId, 'live')
  }, [sessionId, visible])
  // A hidden tab must not read zero geometry or overwrite its scroll position.
  useEffect(() => {
    const el = feedRef.current
    if (!visible || !el || !isPinnedRef.current) return
    el.scrollTop = el.scrollHeight
  }, [visible, agentSession?.lastSeq])

  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const textarea = textareaRef.current
    if (!visible || !textarea) return
    textarea.style.height = 'auto'
    const nextHeight = Math.min(textarea.scrollHeight, 180)
    textarea.style.height = `${Math.max(nextHeight, 24)}px`
  }, [draft, visible, agentSession?.mode])

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current
    if (!visible || !el || el.clientHeight === 0) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distanceFromBottom < AUTO_SCROLL_THRESHOLD_PX
    isPinnedRef.current = nearBottom
    setShowJumpButton(!nearBottom)
  }, [visible])

  const handleJumpToLatest = useCallback(() => {
    const el = feedRef.current
    if (!el) return
    isPinnedRef.current = true
    setShowJumpButton(false)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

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
  const status: AgentStatus = capabilities ? record.status : agentSession?.status ?? 'idle'
  const statusMeta = mapStatus(status, t)
  const pendingApprovals = (agentSession?.approvals ?? []).filter((a) => a.status === 'pending')
  const mode = record?.runtimeKind ?? agentSession?.mode ?? 'none'
  const isPlainTerminal = mode === 'none'
  const isStructured = mode === 'structured'
  const isRunning = status === 'running'
  const isExited = status === 'exited'
  const unavailable = status === 'dormant' && !!record?.agentKind && catalog.length > 0 &&
    !catalog.some(entry => entry.kind === record.agentKind && entry.installed)
  const canSend = !unavailable && (capabilities?.includes('send') ?? (!isRunning && !isExited))
  const canInterrupt = capabilities?.includes('interrupt') ?? isRunning
  const canConfigure = !unavailable && (capabilities?.includes('configure') ?? !isExited)
  const canApprove = capabilities?.includes('approve') ?? !isExited
  const statusErrorReason = status === 'error' ? (agentSession?.statusReason ?? null) : null
  const turns = agentSession?.turns ?? []

  if (isPlainTerminal) {
    const bannerError = sessionError
    return (
      <Panel
        title={
          <span className="hb-chat__title-row">
            <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} title={statusMeta.label} />
            <span>{sessionTitle || sessionId}</span>
          </span>
        }
        actions={<Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>}
      >
        <div className="hb-chat">
          {bannerError ? (
            <Banner layout="strip" variant="danger">
              {bannerError}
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

  const submitPrompt = async (rawText: string) => {
    const text = rawText.trim()
    if (!visible || !text || busy || !canSend) return
    isPinnedRef.current = true
    setShowJumpButton(false)
    const ok = await sendTurn(sessionId, text)
    if (ok) {
      setDraft(current => current === rawText ? '' : current)
    }
  }

  const handleStop = async () => {
    if (!visible || busy || !canInterrupt) return
    await sendTurn(sessionId, '', { interrupt: true })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!visible || !focused) return
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (canSend) {
        void submitPrompt(draft)
      }
    }
  }

  const friendlyMode = isStructured ? t('mode.chat') : t('mode.classicTerminal')
  const agentModeLabel = `${agentSession?.agentKind ?? 'agent'} · ${friendlyMode}`
  const topBannerError = !isStructured ? sessionError : null
  const isDormant = status === 'dormant'
  const canHibernateNow = capabilities?.includes('hibernate') ??
    (isStructured && status === 'idle' && Boolean(agentSession?.resumable && agentSession?.externalSessionId))
  const composerPlaceholder = isExited
    ? t('chat.placeholderExited')
    : isRunning
      ? t('chat.placeholderRunning')
      : isDormant
        ? t('chat.placeholderDormant')
        : t('chat.placeholderReady')

  return (
    <Panel
      title={
        <span className="hb-chat__title-row">
          <StatusDot tone={statusMeta.tone} pulse={statusMeta.pulse} title={statusMeta.label} />
          <span>{sessionTitle || agentSession?.agentKind || sessionId}</span>
        </span>
      }
      subtitle={sessionSubtitle ?? (agentSession?.agentKind ? agentModeLabel : undefined)}
      actions={
        <>
          <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>
          {pendingApprovals.length > 0 ? (
            <Badge variant="warning">
              {t('chat.pendingApprovalsCount', { count: pendingApprovals.length })}
            </Badge>
          ) : null}
          {onOpenDiff && <Tooltip content={t('chat.openDiff')}>
            <Button size="sm" variant="ghost" aria-label={t('chat.openDiff')} onClick={() => {
              setDiffFailed(false)
              void onOpenDiff().catch(() => setDiffFailed(true))
            }}><DiffIcon size={16} aria-hidden /></Button>
          </Tooltip>}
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

        {diffFailed && <Banner layout="strip" variant="warning">{t('chat.diffUnavailable')}</Banner>}
        {topBannerError ? (
          <Banner layout="strip" variant="danger">
            {topBannerError}
          </Banner>
        ) : null}

        {unavailable ? (
          <Banner layout="strip" action={<Button size="sm" variant="ghost"
            onClick={() => void useAgentsStore.getState().loadCatalog()}>{t('workbench.retry')}</Button>}>
            {t('history.cliMissing')}
          </Banner>
        ) : !canSend && (isDormant || record?.management === 'archived') &&
          <Banner layout="strip">{t('history.readonly')}</Banner>}
        <div className="hb-chat__viewport">
          <div ref={feedRef} className="hb-chat__feed" onScroll={handleFeedScroll}>
            <div className="hb-chat__feed-inner">
              <HistoryPager page={history} viewport={feedRef} visible={visible}
                onEarlier={() => useAgentsStore.getState().loadOlder(sessionId)}
                onRetry={() => void useAgentsStore.getState().retryHistory(sessionId)}
                unpin={() => { isPinnedRef.current = false; setShowJumpButton(true) }} />
              {history && <PastApprovals entries={history.approvals} />}
              {turns.length === 0 ? (
                !history || history.loading || history.error ? null :
                !canSend || history.incomplete || history.hasOlder ? <p>{t('history.empty')}</p> :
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
              ) : (
                turns.map((turn, index) => (
                  <TurnView
                    key={turn.turnId}
                    active={isRunning && index === turns.length - 1}
                    turn={turn}
                    resolveLocalImageUrl={resolveLocalImageUrl}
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
          <div className="hb-chat__dock">
            <div className="hb-chat__dock-inner">
              <ApprovalDock
                approvals={pendingApprovals}
                busy={busy || !canApprove}
                onDecision={(requestId, decision) => {
                  if (visible && canApprove) void approve(sessionId, requestId, decision)
                }}
              />

              {sessionError ? (
                <Banner
                  variant="danger"
                  action={
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => clearSessionError(sessionId)}
                    >
                      {t('common.dismiss')}
                    </Button>
                  }
                >
                  {unknown ? t('chat.outcomeUnknown') : sessionError}
                </Banner>
              ) : null}

              {statusErrorReason && statusErrorReason !== sessionError ? (
                <Banner variant="danger">{statusErrorReason}</Banner>
              ) : null}

              {isExited ? (
                <Banner
                  variant="warning"
                  action={
                    onLaunchAgent ? (
                      <Button size="sm" variant="primary" onClick={onLaunchAgent}>
                        {t('chat.startNewAgent')}
                      </Button>
                    ) : undefined
                  }
                >
                  {t('chat.sessionEndedBanner')}
                </Banner>
              ) : null}

              <div
                className={`hb-chat__composer-card${
                  isExited ? ' hb-chat__composer-card--disabled' : ''
                }`}
              >
                <textarea
                  ref={textareaRef}
                  rows={1}
                  enterKeyHint="send"
                  className="hb-chat__textarea"
                  placeholder={composerPlaceholder}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                  disabled={busy || !canSend}
                />

                <div className="hb-chat__composer-toolbar">
                  <div className="hb-chat__composer-meta">
                    {(agentSession?.configOptions.length ?? 0) > 0 ? (
                      <ComposerConfigBar
                        options={agentSession?.configOptions ?? []}
                        disabled={!canConfigure}
                        updating={updatingConfig}
                        onChange={(configId, value) => {
                          if (visible && canConfigure) void setConfigOption(sessionId, configId, value)
                        }}
                      />
                    ) : (
                      <span className="hb-chat__mode-pill">{agentModeLabel}</span>
                    )}
                    {workspaceName ? (
                      <span className="hb-chat__workspace-label" title={workspaceName}>
                        {workspaceName}
                      </span>
                    ) : null}
                  </div>

                  {canInterrupt && !canSend ? (
                    <button
                      type="button"
                      className="hb-chat__primary-btn hb-chat__primary-btn--stop"
                      disabled={busy}
                      onClick={() => void handleStop()}
                    >
                      <StopSquareIcon />
                      <span>{t('chat.stop')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="hb-chat__primary-btn hb-chat__primary-btn--send"
                      disabled={busy || !canSend || !draft.trim()}
                      onClick={() => void submitPrompt(draft)}
                    >
                      <ArrowUpIcon />
                      <span>{t('chat.send')}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </Panel>
  )
}
