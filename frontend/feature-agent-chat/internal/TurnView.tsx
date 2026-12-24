import type { AgentTurnRetryInfo } from '@harbor/contracts'
import { useState } from 'react'
import { activityTimeline } from './activity-timeline.js'
import {
  Badge,
  BotIcon,
  Button,
  CopyButton,
  QuoteIcon,
  SideChatIcon,
  useI18n,
  useT,
  type HarborLocale
} from '../../design-system/index.js'
import type {
  AgentMessageModel,
  AgentToolCallModel,
  AgentTurnModel,
  OptimisticSubmission
} from '../../state-agents/index.js'
import {
  MarkdownContent,
  MessageText,
  ResourceContext,
  UnifiedPreviewProvider
} from '../../markdown-renderer/index.js'
import { useResources } from '../../state-resources/index.js'
import { TurnAttachment } from './AttachmentView.js'
import { ReasoningDisclosure } from './ReasoningDisclosure.js'
import { StatusGlyph, ToolStepRow } from './ToolActivityRun.js'
import { formatNumber, hasTurnSubstantiveProgress } from './chat-helpers.js'
import { formatLiveWholeSeconds, useLiveCountdownSeconds, useLiveElapsedMs } from './live-elapsed.js'
import { extractMessageExcerpt, parseUserPromptDisplay } from './quote-helpers.js'

export interface MessageQuotePayload {
  readonly text: string
  readonly lang?: string
  readonly source: 'assistant' | 'user' | 'side'
}

type FlatWorkStep =
  | {
      readonly kind: 'tool'
      readonly key: string
      readonly start: number
      readonly end?: number
      readonly durationMs?: number
      readonly tool: AgentToolCallModel
    }
  | {
      readonly kind: 'thinking'
      readonly key: string
      readonly start: number
      readonly end?: number
      readonly durationMs?: number
      readonly isStreaming: boolean
      readonly message: AgentMessageModel
    }

type TurnRenderSegment =
  | {
      readonly kind: 'workblock'
      readonly key: string
      readonly steps: readonly FlatWorkStep[]
      readonly fallbackEndMs?: number
    }
  | {
      readonly kind: 'message'
      readonly key: string
      readonly message: AgentMessageModel
      readonly isStreaming: boolean
      readonly isFirstReply: boolean
    }

function WorkChevron({ open }: { readonly open: boolean }) {
  return (
    <svg
      className={`hb-chat-row__chevron${open ? ' hb-chat-row__chevron--open' : ''}`}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.25 2.75 7.5 6l-3.25 3.25" />
    </svg>
  )
}

function formatWorkBlockDuration(durationMs: number | undefined, locale: HarborLocale): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return null
  const secs = durationMs / 1000
  if (secs < 10) {
    const val = Math.max(0.1, secs).toFixed(1)
    return locale === 'zh' ? `${val} 秒` : `${val}s`
  }
  const roundedSecs = Math.round(secs)
  if (roundedSecs < 60) {
    return locale === 'zh' ? `${roundedSecs} 秒` : `${roundedSecs}s`
  }
  const mins = Math.floor(roundedSecs / 60)
  const rem = roundedSecs % 60
  if (locale === 'zh') {
    return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分`
  }
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function summarizeStepsDurationMs(steps: readonly FlatWorkStep[]): number | undefined {
  if (steps.length === 0) return undefined
  let earliest = Infinity
  let latest = -Infinity
  let hasWallBounds = true
  let summed = 0
  let hasSummed = false

  for (const step of steps) {
    if (Number.isFinite(step.start)) earliest = Math.min(earliest, step.start)
    else hasWallBounds = false

    if (step.end !== undefined && Number.isFinite(step.end)) {
      latest = Math.max(latest, step.end)
    } else {
      hasWallBounds = false
    }

    if (step.durationMs !== undefined && Number.isFinite(step.durationMs) && step.durationMs > 0) {
      summed += step.durationMs
      hasSummed = true
    }
  }

  if (hasWallBounds && latest >= earliest && latest - earliest > 0) {
    return latest - earliest
  }
  return hasSummed ? summed : undefined
}

function ActivityWorkBlock({
  steps,
  isBlockRunning,
  fallbackEndMs
}: {
  readonly steps: readonly FlatWorkStep[]
  readonly isBlockRunning: boolean
  readonly fallbackEndMs?: number
}) {
  const { locale, t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [openStepKeys, setOpenStepKeys] = useState<Readonly<Record<string, boolean>>>({})
  const blockStartMs = steps[0]?.start
  const liveElapsedMs = useLiveElapsedMs(isBlockRunning && steps.length >= 2, blockStartMs)

  if (steps.length === 0) return null

  // Single-step minimal special case: no outer workblock summary header
  if (steps.length === 1) {
    const single = steps[0]!
    if (single.kind === 'tool') {
      return (
        <div className="hb-chat-activity">
          <ToolStepRow tool={single.tool} />
        </div>
      )
    }
    return (
      <div className="hb-chat__activity-stack">
        <ReasoningDisclosure
          text={single.message.text}
          isActive={single.isStreaming}
          startedAtMs={single.start}
          durationMs={single.durationMs}
        />
      </div>
    )
  }

  const hasFailedStep = steps.some((step) => step.kind === 'tool' && step.tool.status === 'failed')
  const boundedFallbackMs =
    fallbackEndMs !== undefined &&
    blockStartMs !== undefined &&
    Number.isFinite(blockStartMs) &&
    fallbackEndMs > blockStartMs
      ? fallbackEndMs - blockStartMs
      : undefined
  const settledDurationMs =
    summarizeStepsDurationMs(steps) ??
    (liveElapsedMs > 0 ? liveElapsedMs : boundedFallbackMs)
  const settledDurationLabel = formatWorkBlockDuration(settledDurationMs, locale)

  const summaryLabel = isBlockRunning
    ? blockStartMs !== undefined && Number.isFinite(blockStartMs)
      ? t('chat.workblockRunningWithDuration', {
          count: steps.length,
          duration: formatLiveWholeSeconds(liveElapsedMs)
        })
      : t('chat.workblockRunningStepsOnly', { count: steps.length })
    : settledDurationLabel
      ? t('chat.workblockSettledWithDuration', {
          duration: settledDurationLabel,
          count: steps.length
        })
      : t('chat.workblockSettledStepsOnly', { count: steps.length })

  const visibleSteps = expanded || steps.length <= 3 ? steps : steps.slice(-3)
  const previewRows = Math.min(3, steps.length)
  const showTopFade = !expanded && steps.length > 3

  const handleToggleStep = (stepKey: string) => {
    if (!expanded) {
      setExpanded(true)
      setOpenStepKeys((prev) => ({ ...prev, [stepKey]: true }))
      return
    }
    setOpenStepKeys((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }))
  }

  return (
    <div
      className={`hb-chat-workblock${isBlockRunning ? ' hb-chat-workblock--running' : ''}${
        hasFailedStep ? ' hb-chat-workblock--failed' : ''
      }`}
    >
      <button
        type="button"
        className={`hb-chat-workblock__head hb-chat-workblock__trigger${
          expanded ? ' hb-chat-row--open' : ''
        }`}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {isBlockRunning ? (
          <span
            className={`hb-chat-workblock__spinner${
              hasFailedStep ? ' hb-chat-workblock__spinner--failed' : ''
            }`}
            aria-hidden="true"
          />
        ) : (
          <span className="hb-chat-workblock__status" aria-hidden="true">
            <StatusGlyph status={hasFailedStep ? 'failed' : 'completed'} />
          </span>
        )}
        <span className="hb-chat-workblock__summary hb-tabular">{summaryLabel}</span>
        <span className="hb-chat-workblock__action">
          <span>{expanded ? t('chat.workblockCollapse') : t('chat.workblockExpandAll')}</span>
          <WorkChevron open={expanded} />
        </span>
      </button>

      <div
        className={`hb-chat-workblock__viewport${
          expanded ? ' hb-chat-workblock__viewport--expanded' : ''
        }${showTopFade ? ' hb-chat-workblock__viewport--faded' : ''}`}
        data-rows={expanded ? undefined : previewRows}
      >
        {visibleSteps.map((step) => {
          const stepOpen = expanded && Boolean(openStepKeys[step.key])
          if (step.kind === 'tool') {
            return (
              <ToolStepRow
                key={step.key}
                tool={step.tool}
                inWorkBlock
                open={stepOpen}
                onToggle={() => handleToggleStep(step.key)}
              />
            )
          }
          return (
            <ReasoningDisclosure
              key={step.key}
              text={step.message.text}
              isActive={step.isStreaming}
              startedAtMs={step.start}
              durationMs={step.durationMs}
              inWorkBlock
              showExcerpt={!stepOpen}
              open={stepOpen}
              onToggle={() => handleToggleStep(step.key)}
            />
          )
        })}
      </div>
    </div>
  )
}

function RateLimitRetryBanner({ retry }: { readonly retry: AgentTurnRetryInfo }) {
  const t = useT()
  const seconds = useLiveCountdownSeconds(true, retry.retryAtMs)
  const label =
    seconds > 0
      ? t('chat.rateLimitRetrying', {
          seconds,
          attempt: retry.attempt,
          max: retry.maxAttempts
        })
      : t('chat.rateLimitRetryingNow', {
          attempt: retry.attempt,
          max: retry.maxAttempts
        })
  return (
    <div className="hb-chat__retry-status hb-tabular" role="status" aria-live="polite">
      <span className="hb-chat-tool__spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  )
}

function ReplyMetaBar({
  turn,
  assistantText,
  onContinue,
  onRetryFailed,
  onQuote,
  onAskInSide,
  onQuoteToMain
}: {
  readonly turn: AgentTurnModel
  readonly assistantText: string
  readonly onContinue?: () => void
  readonly onRetryFailed?: () => void
  readonly onQuote?: (input: MessageQuotePayload) => void
  readonly onAskInSide?: (input: MessageQuotePayload) => void
  readonly onQuoteToMain?: (input: MessageQuotePayload) => void
}) {
  const t = useT()
  const excerpt = assistantText ? extractMessageExcerpt(assistantText) : null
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

        {excerpt && onQuote ? (
          <Button
            size="sm"
            variant="ghost"
            className="hb-chat__meta-action"
            aria-label={t('chat.quote')}
            title={t('chat.quote')}
            onClick={() => onQuote({ ...excerpt, source: onQuoteToMain ? 'side' : 'assistant' })}
          >
            <QuoteIcon size={13} aria-hidden />
            <span>{t('chat.quote')}</span>
          </Button>
        ) : null}

        {excerpt && onQuoteToMain ? (
          <Button
            size="sm"
            variant="ghost"
            className="hb-chat__meta-action"
            aria-label={t('chat.quoteToMain')}
            title={t('chat.quoteToMain')}
            onClick={() => onQuoteToMain({ ...excerpt, source: 'side' })}
          >
            <QuoteIcon size={13} aria-hidden />
            <span>{t('chat.quoteToMain')}</span>
          </Button>
        ) : null}

        {excerpt && !onQuoteToMain && onAskInSide ? (
          <Button
            size="sm"
            variant="ghost"
            className="hb-chat__meta-action"
            aria-label={t('chat.askInSide')}
            title={t('chat.askInSide')}
            onClick={() => onAskInSide({ ...excerpt, source: 'assistant' })}
          >
            <span>{t('chat.askInSide')}</span>
          </Button>
        ) : null}

        {turn.status === 'interrupted' ? (
          <>
            <Badge variant="warning">
              {turn.interruptedByRestart ? t('chat.interruptedByRestart') : t('chat.interrupted')}
            </Badge>
            {onContinue ? (
              <Button size="sm" variant="secondary" onClick={onContinue}>
                {t('chat.continue')}
              </Button>
            ) : null}
          </>
        ) : null}
        {turn.status === 'failed' ? (
          <>
            <Badge variant="danger">{t('chat.failed')}</Badge>
            {onRetryFailed ? (
              <Button size="sm" variant="secondary" onClick={onRetryFailed}>
                {t(hasTurnSubstantiveProgress(turn) ? 'chat.continue' : 'chat.retry')}
              </Button>
            ) : null}
          </>
         ) : null}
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

export interface TurnViewProps {
  readonly onOpenWorker?: () => void
  readonly sessionId?: string
  readonly active: boolean
  readonly turn: AgentTurnModel
  readonly onContinue?: () => void
  readonly onRetryFailed?: () => void
  readonly resolveLocalImageUrl?: (localPath: string) => string | null
  readonly loadLocalImageUrl?: (localPath: string, signal: AbortSignal) => Promise<string | null>
  readonly onQuote?: (input: MessageQuotePayload) => void
  readonly onAskInSide?: (input: MessageQuotePayload) => void
  readonly onQuoteToMain?: (input: MessageQuotePayload) => void
}

export function TurnView({
  onOpenWorker,
  sessionId,
  active,
  turn,
  onContinue,
  onRetryFailed,
  resolveLocalImageUrl,
  loadLocalImageUrl,
  onQuote,
  onAskInSide,
  onQuoteToMain
}: TurnViewProps) {
  const t = useT()
  const resources = useResources({ sessionId, turnId: turn.turnId })
  const thinkingMessages = turn.messages.filter((m) => m.role === 'thinking')
  const activities = activityTimeline(turn)
  const assistantMessages = turn.messages.filter((m) => m.role === 'assistant')
  const combinedAssistantText = assistantMessages.map((m) => m.text).join('\n\n')
  const firstReply = activities.find(
    (item) => item.kind === 'message' && item.message.role === 'assistant'
  )
  const isTurnRunning = active && turn.status === 'running'
  const activeRetry = isTurnRunning ? turn.retry : undefined
  const isWaitingFirstToken =
    isTurnRunning &&
    !activeRetry &&
    thinkingMessages.length === 0 &&
    assistantMessages.length === 0 &&
    turn.tools.length === 0

  const parsedPrompt = turn.userPrompt ? parseUserPromptDisplay(turn.userPrompt) : null
  const userExcerpt = parsedPrompt?.body ? extractMessageExcerpt(parsedPrompt.body) : null

  return (
    <UnifiedPreviewProvider>
    <ResourceContext.Provider value={sessionId ? resources : undefined}>
    <article data-history-row data-turn-id={turn.turnId} className="hb-chat__turn">
      {turn.workerNotice &&
        (onOpenWorker ? (
          <button
            type="button"
            className="hb-chat__system hb-chat__worker-notice"
            onClick={onOpenWorker}
          >
            <span>{t(`chat.worker.${turn.workerNotice.outcome}`, { title: turn.workerNotice.title })}</span>
            <span className="hb-chat__worker-notice-cta">{t('chat.openWorker')}</span>
          </button>
        ) : (
          <div className="hb-chat__system">
            {t(`chat.worker.${turn.workerNotice.outcome}`, { title: turn.workerNotice.title })}
          </div>
        ))}
      {turn.userPrompt || turn.attachments?.length ? (
        <div className="hb-chat__user-turn">
          <div className="hb-chat__user-bubble">
            {parsedPrompt?.hasSideContext ? (
              <div className="hb-chat__side-context-badge" title={parsedPrompt.sideContextText}>
                <Badge variant="neutral">{t('chat.sideContextAttached')}</Badge>
              </div>
            ) : null}
            {parsedPrompt && parsedPrompt.quotes.length > 0 ? (
              <div className="hb-chat__quote-cards" aria-label={t('chat.quotedExcerptLabel')}>
                {parsedPrompt.quotes.map((quote, qIdx) => (
                  <div key={qIdx} className="hb-chat__quote-card">
                    <div className="hb-chat__quote-card-head">
                      <QuoteIcon size={11} aria-hidden />
                      <span>{t('chat.quotedExcerptLabel')}</span>
                      {quote.lang ? <Badge variant="neutral">{quote.lang}</Badge> : null}
                    </div>
                    {quote.lang ? (
                      <pre className="hb-chat__quote-card-code">
                        <code className={`language-${quote.lang}`}>{quote.text}</code>
                      </pre>
                    ) : (
                      <div className="hb-chat__quote-card-text">{quote.text}</div>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
            {parsedPrompt && parsedPrompt.body ? (
              <div className="hb-chat__user-body">
                <MessageText text={parsedPrompt.body} resources={sessionId ? resources : undefined} />
              </div>
            ) : null}
            {turn.attachments?.length ? (
              <div className="hb-chat__attachments">
                {turn.attachments.map((item) =>
                  sessionId ? (
                    <TurnAttachment key={item.id} sessionId={sessionId} item={item} />
                  ) : (
                    <span key={item.id}>
                      {item.name} · {t('chat.attachmentUnavailable')}
                    </span>
                  )
                )}
              </div>
            ) : null}
          </div>
          {userExcerpt && (onQuote || onAskInSide) ? (
            <div className="hb-chat__user-actions">
              {onQuote ? (
                <button
                  type="button"
                  className="hb-chat__user-action-btn"
                  aria-label={t('chat.quote')}
                  title={t('chat.quote')}
                  onClick={() => onQuote({ ...userExcerpt, source: onQuoteToMain ? 'side' : 'user' })}
                >
                  <QuoteIcon size={12} aria-hidden />
                </button>
              ) : null}
              {!onQuoteToMain && onAskInSide ? (
                <button
                  type="button"
                  className="hb-chat__user-action-btn"
                  aria-label={t('chat.askInSide')}
                  title={t('chat.askInSide')}
                  onClick={() => onAskInSide({ ...userExcerpt, source: 'user' })}
                >
                  <SideChatIcon size={12} aria-hidden />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {(() => {
        const segments: TurnRenderSegment[] = []
        let pendingSteps: FlatWorkStep[] = []
        let workblockOrdinal = 0
        let thinkingOrdinal = 0
        const seenToolIds = new Map<string, number>()

        const flushWork = (fallbackEndMs?: number) => {
          if (pendingSteps.length === 0) return
          segments.push({
            kind: 'workblock',
            key: `wb:${workblockOrdinal}`,
            steps: pendingSteps,
            fallbackEndMs
          })
          workblockOrdinal += 1
          thinkingOrdinal = 0
          seenToolIds.clear()
          pendingSteps = []
        }

        for (let idx = 0; idx < activities.length; idx += 1) {
          const activity = activities[idx]!
          const next = activities[idx + 1]
          const isStreaming = isTurnRunning && !next

          if (activity.kind === 'tools') {
            for (const tool of activity.tools) {
              const dupCount = seenToolIds.get(tool.toolCallId) ?? 0
              seenToolIds.set(tool.toolCallId, dupCount + 1)
              const stepKey =
                dupCount === 0 ? `tool:${tool.toolCallId}` : `tool:${tool.toolCallId}:${dupCount}`
              const stepStart = Number.isFinite(tool.startedAtMs) ? tool.startedAtMs : activity.start
              const explicitEnd =
                tool.finishedAtMs ??
                (tool.durationMs !== undefined ? stepStart + tool.durationMs : undefined)
              const stepEnd = tool.status === 'running' ? undefined : explicitEnd
              const stepDurationMs =
                tool.status === 'running'
                  ? undefined
                  : (tool.durationMs ??
                    (stepEnd !== undefined ? Math.max(0, stepEnd - stepStart) : undefined))

              pendingSteps.push({
                kind: 'tool',
                key: stepKey,
                start: stepStart,
                end: stepEnd,
                durationMs: stepDurationMs,
                tool
              })
            }
            continue
          }

          const msg = activity.message
          if (msg.role === 'thinking') {
            const end = isStreaming ? undefined : (next?.start ?? turn.finishedAtMs ?? msg.updatedAtMs)
            const fallbackThinkingStart =
              pendingSteps.length === 0 && segments.length === 0
                ? (turn.thinkingStartedAtMs ?? turn.startedAtMs ?? activity.start)
                : (turn.thinkingStartedAtMs ?? activity.start)
            const stepStart = msg.startedAtMs ?? fallbackThinkingStart
            const durationMs =
              msg.startedAtMs === undefined
                ? thinkingMessages.length === 1
                  ? turn.thinkingDurationMs
                  : undefined
                : end !== undefined
                  ? Math.max(0, end - msg.startedAtMs)
                  : undefined

            pendingSteps.push({
              kind: 'thinking',
              key: `thinking:${msg.messageId}:${thinkingOrdinal}`,
              start: stepStart,
              end,
              durationMs,
              isStreaming,
              message: msg
            })
            thinkingOrdinal += 1
            continue
          }

          flushWork(activity.start)
          segments.push({
            kind: 'message',
            key: activity.key,
            message: msg,
            isStreaming,
            isFirstReply: activity === firstReply
          })
        }
        flushWork(turn.finishedAtMs)

        return segments.map((seg, segIdx) => {
          if (seg.kind === 'workblock') {
            const isBlockRunning = isTurnRunning && segIdx === segments.length - 1
            return (
              <ActivityWorkBlock
                key={seg.key}
                steps={seg.steps}
                isBlockRunning={isBlockRunning}
                fallbackEndMs={seg.fallbackEndMs}
              />
            )
          }
          const msg = seg.message
          if (msg.role === 'system') {
            return (
              <div key={seg.key} className="hb-chat__system">
                {msg.text}
              </div>
            )
          }
          return (
            <div key={seg.key} data-message-id={msg.messageId} className="hb-chat__prose">
              {seg.isFirstReply && (
                <span className="hb-chat__author" aria-hidden="true">
                  <BotIcon size={18} />
                </span>
              )}
              <MarkdownContent
                content={msg.text}
                resources={sessionId ? resources : undefined}
                streaming={seg.isStreaming}
                resolveLocalImageUrl={resolveLocalImageUrl}
                loadLocalImageUrl={loadLocalImageUrl}
              />
            </div>
          )
        })
      })()}

      {activeRetry ? <RateLimitRetryBanner retry={activeRetry} /> : null}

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
        <ReplyMetaBar
          turn={turn}
          assistantText={combinedAssistantText}
          onContinue={onContinue}
          onRetryFailed={onRetryFailed}
          onQuote={onQuote}
          onAskInSide={onAskInSide}
          onQuoteToMain={onQuoteToMain}
        />
      ) : null}
    </article>
    </ResourceContext.Provider>
    </UnifiedPreviewProvider>
  )
}

export function OptimisticTurnView({
  item,
  waking = false,
  onRetry,
  onWithdraw
}: {
  readonly item: OptimisticSubmission
  readonly waking?: boolean
  readonly onRetry: (clientMessageId: string) => void
  readonly onWithdraw: (clientMessageId: string) => void
}) {
  const t = useT()
  const parsedPrompt = item.content ? parseUserPromptDisplay(item.content) : null
  const isFailed = item.status === 'failed'

  return (
    <article
      data-optimistic-turn={item.clientMessageId}
      data-optimistic-status={item.status}
      className="hb-chat__turn hb-chat__turn--optimistic"
    >
      {item.content || item.attachments.length ? (
        <div className="hb-chat__user-turn">
          <div className="hb-chat__user-bubble">
            {parsedPrompt?.hasSideContext ? (
              <div className="hb-chat__side-context-badge" title={parsedPrompt.sideContextText}>
                <Badge variant="neutral">{t('chat.sideContextAttached')}</Badge>
              </div>
            ) : null}
            {parsedPrompt && parsedPrompt.quotes.length > 0 ? (
              <div className="hb-chat__quote-cards" aria-label={t('chat.quotedExcerptLabel')}>
                {parsedPrompt.quotes.map((quote, qIdx) => (
                  <div key={qIdx} className="hb-chat__quote-card">
                    <div className="hb-chat__quote-card-head">
                      <QuoteIcon size={11} aria-hidden />
                      <span>{t('chat.quotedExcerptLabel')}</span>
                      {quote.lang ? <Badge variant="neutral">{quote.lang}</Badge> : null}
                    </div>
                    {quote.lang ? (
                      <pre className="hb-chat__quote-card-code">
                        <code className={`language-${quote.lang}`}>{quote.text}</code>
                      </pre>
                    ) : (
                      <div className="hb-chat__quote-card-text">{quote.text}</div>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
            {parsedPrompt && parsedPrompt.body ? (
              <div className="hb-chat__user-body">
                <MessageText text={parsedPrompt.body} />
              </div>
            ) : null}
            {item.attachments.length ? (
              <div className="hb-chat__attachments">
                {item.attachments.map((att) => (
                  <TurnAttachment key={att.id} sessionId={item.sessionId} item={att} />
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {isFailed ? (
        <div className="hb-chat__optimistic-failure" role="alert">
          <div className="hb-chat__turn-error">
            {item.errorMessage || t('chat.optimisticFailed')}
          </div>
          <div className="hb-chat__optimistic-actions">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => onRetry(item.clientMessageId)}
            >
              {t('chat.retry')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onWithdraw(item.clientMessageId)}
            >
              {t('chat.returnToInput')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="hb-chat__working" role="status" aria-live="polite">
          <span className="hb-chat-tool__spinner" aria-hidden="true" />
          <span>{t(waking ? 'chat.optimisticWaking' : 'chat.optimisticSending')}</span>
        </div>
      )}
    </article>
  )
}
