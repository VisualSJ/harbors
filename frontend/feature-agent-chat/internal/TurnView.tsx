import {
  Badge,
  BotIcon,
  Button,
  CopyButton,
  QuoteIcon,
  SideChatIcon,
  useT
} from '../../design-system/index.js'
import type { AgentTurnModel } from '../../state-agents/index.js'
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
  const systemMessages = turn.messages.filter((m) => m.role === 'system')
  const assistantMessages = turn.messages.filter((m) => m.role === 'assistant')
  const combinedAssistantText = assistantMessages.map((m) => m.text).join('\n\n')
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
                key={`${msg.role}:${msg.messageId}`}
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
        <div key={`${msg.role}:${msg.messageId}`} className="hb-chat__system">
          {msg.text}
        </div>
      ))}

      {assistantMessages.map((msg, idx) => {
        const isStreaming = isTurnRunning && idx === assistantMessages.length - 1
        return (
          <div
            key={`${msg.role}:${msg.messageId}`}
            data-message-id={msg.messageId}
            className="hb-chat__prose"
          >
            {idx === 0 && <span className="hb-chat__author" aria-hidden="true"><BotIcon size={18} /></span>}
            <MarkdownContent
              content={msg.text}
              resources={sessionId ? resources : undefined}
              streaming={isStreaming}
              resolveLocalImageUrl={resolveLocalImageUrl}
              loadLocalImageUrl={loadLocalImageUrl}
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
