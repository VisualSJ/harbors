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
import type { AgentMessageModel, AgentToolCallModel, AgentTurnModel } from '../../state-agents/index.js'
import { MarkdownContent, MessageText } from '../../markdown-renderer/index.js'
import { useResources } from '../../state-resources/index.js'
import { TurnAttachment } from './AttachmentView.js'
import { ReasoningDisclosure } from './ReasoningDisclosure.js'
import { ToolActivityRun } from './ToolActivityRun.js'
import { formatNumber } from './chat-helpers.js'
import { extractMessageExcerpt, parseUserPromptDisplay } from './quote-helpers.js'

export interface MessageQuotePayload {
  readonly text: string
  readonly lang?: string
  readonly source: 'assistant' | 'user' | 'side'
}

type WorkEntry =
  | {
      readonly kind: 'tools'
      readonly key: string
      readonly start: number
      readonly end?: number
      readonly durationMs?: number
      readonly tools: readonly AgentToolCallModel[]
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
      readonly entries: readonly WorkEntry[]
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
  if (secs < 60) {
    const val = Math.round(secs)
    return locale === 'zh' ? `${val} 秒` : `${val}s`
  }
  const mins = Math.floor(secs / 60)
  const rem = Math.round(secs % 60)
  if (locale === 'zh') {
    return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分`
  }
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function summarizeEntriesDurationMs(entries: readonly WorkEntry[]): number | undefined {
  if (entries.length === 0) return undefined
  let earliest = Infinity
  let latest = -Infinity
  let hasWallBounds = true
  let summed = 0
  let hasSummed = false

  for (const entry of entries) {
    if (Number.isFinite(entry.start)) earliest = Math.min(earliest, entry.start)
    else hasWallBounds = false

    if (entry.end !== undefined && Number.isFinite(entry.end)) {
      latest = Math.max(latest, entry.end)
    } else {
      hasWallBounds = false
    }

    if (entry.durationMs !== undefined && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
      summed += entry.durationMs
      hasSummed = true
    }
  }

  if (hasWallBounds && latest >= earliest && latest - earliest > 0) {
    return latest - earliest
  }
  return hasSummed ? summed : undefined
}

function countToolsInEntries(entries: readonly WorkEntry[]): number {
  let total = 0
  for (const entry of entries) {
    if (entry.kind === 'tools') total += entry.tools.length
  }
  return total
}

function renderSingleWorkEntry(entry: WorkEntry, autoExpandFailed: boolean) {
  if (entry.kind === 'tools') {
    return <ToolActivityRun key={entry.key} tools={entry.tools} autoExpandFailed={autoExpandFailed} />
  }
  return (
    <div key={entry.key} className="hb-chat__activity-stack">
      <ReasoningDisclosure
        text={entry.message.text}
        isActive={entry.isStreaming}
        durationMs={entry.durationMs}
      />
    </div>
  )
}

function ActivityWorkBlock({
  entries,
  isBlockRunning,
  unrecoveredTurnFailure
}: {
  readonly entries: readonly WorkEntry[]
  readonly isBlockRunning: boolean
  readonly unrecoveredTurnFailure: boolean
}) {
  const { locale } = useI18n()
  const [doneOpen, setDoneOpen] = useState(false)
  const [earlierOpen, setEarlierOpen] = useState(false)

  if (entries.length === 0) return null

  // Live running block: keep ONLY the latest active group visible and fold completed earlier multi-groups
  if (isBlockRunning) {
    const earlier = entries.slice(0, -1)
    const latest = entries[entries.length - 1]!

    if (earlier.length < 2) {
      return (
        <>
          {earlier.map((entry) => renderSingleWorkEntry(entry, false))}
          {renderSingleWorkEntry(latest, true)}
        </>
      )
    }

    const earlierTools = countToolsInEntries(earlier)
    const earlierDur = formatWorkBlockDuration(summarizeEntriesDurationMs(earlier), locale)
    const earlierLabel =
      locale === 'zh'
        ? earlierTools > 0
          ? `已完成前 ${earlierTools} 个步骤${earlierDur ? ` · ${earlierDur}` : ''}`
          : `前期思考${earlierDur ? ` · ${earlierDur}` : ''}`
        : earlierTools > 0
          ? `Completed ${earlierTools} earlier ${earlierTools === 1 ? 'step' : 'steps'}${earlierDur ? ` · ${earlierDur}` : ''}`
          : `Earlier thinking${earlierDur ? ` · ${earlierDur}` : ''}`

    return (
      <div className="hb-chat-workblock hb-chat-workblock--running">
        <button
          type="button"
          className={`hb-chat-row hb-chat-workblock__trigger${earlierOpen ? ' hb-chat-row--open' : ''}`}
          aria-expanded={earlierOpen}
          onClick={() => setEarlierOpen((v) => !v)}
        >
          <WorkChevron open={earlierOpen} />
          <span className="hb-chat-workblock__summary hb-tabular">{earlierLabel}</span>
        </button>
        {earlierOpen ? (
          <div className="hb-chat-workblock__body">
            {earlier.map((entry) => renderSingleWorkEntry(entry, false))}
          </div>
        ) : null}
        {renderSingleWorkEntry(latest, true)}
      </div>
    )
  }

  // Completed block with only 1 entry: already 1 single line, avoid redundant double-fold
  if (entries.length === 1) {
    return renderSingleWorkEntry(entries[0]!, unrecoveredTurnFailure)
  }

  // Completed multi-entry block: collapse all thinking + tool runs into 1 Codex-style summary line
  const totalTools = countToolsInEntries(entries)
  const totalDur = formatWorkBlockDuration(summarizeEntriesDurationMs(entries), locale)
  const stepsPart =
    totalTools > 0
      ? locale === 'zh'
        ? `${totalTools} 个步骤`
        : `${totalTools} ${totalTools === 1 ? 'step' : 'steps'}`
      : ''
  const summaryLabel = totalDur
    ? locale === 'zh'
      ? `用时 ${totalDur}${stepsPart ? ` · ${stepsPart}` : ''}`
      : `Worked for ${totalDur}${stepsPart ? ` · ${stepsPart}` : ''}`
    : stepsPart || (locale === 'zh' ? '执行过程' : 'Activity')

  return (
    <div className="hb-chat-workblock">
      <button
        type="button"
        className={`hb-chat-row hb-chat-workblock__trigger${doneOpen ? ' hb-chat-row--open' : ''}`}
        aria-expanded={doneOpen}
        onClick={() => setDoneOpen((v) => !v)}
      >
        <span className="hb-chat-workblock__summary hb-tabular">{summaryLabel}</span>
        <WorkChevron open={doneOpen} />
      </button>
      {doneOpen ? (
        <div className="hb-chat-workblock__body">
          {entries.map((entry) => renderSingleWorkEntry(entry, unrecoveredTurnFailure))}
        </div>
      ) : null}
    </div>
  )
}

function ReplyMetaBar({
  turn,
  assistantText,
  onContinue,
  onQuote,
  onAskInSide,
  onQuoteToMain
}: {
  readonly turn: AgentTurnModel
  readonly assistantText: string
  readonly onContinue?: () => void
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

export interface TurnViewProps {
  readonly onOpenWorker?: () => void
  readonly sessionId?: string
  readonly active: boolean
  readonly turn: AgentTurnModel
  readonly onContinue?: () => void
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
  resolveLocalImageUrl,
  loadLocalImageUrl,
  onQuote,
  onAskInSide,
  onQuoteToMain
}: TurnViewProps) {
  const t = useT()
  const resources = useResources({sessionId,turnId:turn.turnId})
  const thinkingMessages = turn.messages.filter((m) => m.role === 'thinking')
  const activities = activityTimeline(turn)
  const assistantMessages = turn.messages.filter((m) => m.role === 'assistant')
  const combinedAssistantText = assistantMessages.map((m) => m.text).join('\n\n')
  const firstReply = activities.find(item => item.kind === 'message' && item.message.role === 'assistant')
  const isTurnRunning = active && turn.status === 'running'
  const isWaitingFirstToken =
    isTurnRunning &&
    thinkingMessages.length === 0 &&
    assistantMessages.length === 0 &&
    turn.tools.length === 0

  const parsedPrompt = turn.userPrompt ? parseUserPromptDisplay(turn.userPrompt) : null
  const userExcerpt = parsedPrompt?.body ? extractMessageExcerpt(parsedPrompt.body) : null

  return (
    <article data-history-row data-turn-id={turn.turnId} className="hb-chat__turn">
      {turn.workerNotice && (
        onOpenWorker ? (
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
        )
      )}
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
              <div className="hb-chat__user-body"><MessageText text={parsedPrompt.body} /></div>
            ) : null}
            {turn.attachments?.length ? (
              <div className="hb-chat__attachments">
                {turn.attachments.map(item => sessionId
                  ? <TurnAttachment key={item.id} sessionId={sessionId} item={item} />
                  : <span key={item.id}>{item.name} · {t('chat.attachmentUnavailable')}</span>)}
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
        const unrecoveredTurnFailure =
          !isTurnRunning && turn.status === 'failed' && combinedAssistantText.trim().length === 0
        const segments: TurnRenderSegment[] = []
        let pendingWork: WorkEntry[] = []

        const flushWork = () => {
          if (pendingWork.length === 0) return
          segments.push({
            kind: 'workblock',
            key: `wb:${pendingWork[0]!.key}`,
            entries: pendingWork
          })
          pendingWork = []
        }

        for (let idx = 0; idx < activities.length; idx += 1) {
          const activity = activities[idx]!
          const next = activities[idx + 1]
          const isStreaming = isTurnRunning && !next

          if (activity.kind === 'tools') {
            let toolStart = activity.start
            let toolEnd: number | undefined
            let allFinished = true
            for (const tool of activity.tools) {
              toolStart = Math.min(toolStart, tool.startedAtMs)
              const tEnd =
                tool.finishedAtMs ??
                (tool.durationMs !== undefined ? tool.startedAtMs + tool.durationMs : undefined)
              if (tool.status === 'running' || tEnd === undefined) {
                allFinished = false
              } else {
                toolEnd = toolEnd === undefined ? tEnd : Math.max(toolEnd, tEnd)
              }
            }
            const effectiveEnd = allFinished ? (toolEnd ?? next?.start ?? turn.finishedAtMs) : undefined
            pendingWork.push({
              kind: 'tools',
              key: activity.key,
              start: toolStart,
              end: effectiveEnd,
              durationMs:
                effectiveEnd !== undefined ? Math.max(0, effectiveEnd - toolStart) : undefined,
              tools: activity.tools
            })
            continue
          }

          const msg = activity.message
          if (msg.role === 'thinking') {
            const end = isStreaming ? undefined : (next?.start ?? turn.finishedAtMs ?? msg.updatedAtMs)
            const durationMs =
              msg.startedAtMs === undefined
                ? thinkingMessages.length === 1
                  ? turn.thinkingDurationMs
                  : undefined
                : end !== undefined
                  ? Math.max(0, end - msg.startedAtMs)
                  : undefined
            pendingWork.push({
              kind: 'thinking',
              key: activity.key,
              start: msg.startedAtMs ?? turn.thinkingStartedAtMs ?? activity.start,
              end,
              durationMs,
              isStreaming,
              message: msg
            })
            continue
          }

          flushWork()
          segments.push({
            kind: 'message',
            key: activity.key,
            message: msg,
            isStreaming,
            isFirstReply: activity === firstReply
          })
        }
        flushWork()

        return segments.map((seg, segIdx) => {
          if (seg.kind === 'workblock') {
            const isBlockRunning = isTurnRunning && segIdx === segments.length - 1
            return (
              <ActivityWorkBlock
                key={seg.key}
                entries={seg.entries}
                isBlockRunning={isBlockRunning}
                unrecoveredTurnFailure={unrecoveredTurnFailure}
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
          onQuote={onQuote}
          onAskInSide={onAskInSide}
          onQuoteToMain={onQuoteToMain}
        />
      ) : null}
    </article>
  )
}
