import { Badge, BotIcon, Button, CopyButton, useT } from '../../design-system/index.js'
import type { AgentTurnModel } from '../../state-agents/index.js'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import { useResources } from '../../state-resources/index.js'
import { TurnAttachment } from './AttachmentView.js'
import { ReasoningDisclosure } from './ReasoningDisclosure.js'
import { ToolActivityRun } from './ToolActivityRun.js'
import { formatNumber } from './chat-helpers.js'

function ReplyMetaBar({
  turn,
  assistantText,
  onContinue
}: {
  readonly turn: AgentTurnModel
  readonly assistantText: string
  readonly onContinue?: () => void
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
}

export function TurnView({
  onOpenWorker,
  sessionId,
  active,
  turn,
  onContinue,
  resolveLocalImageUrl,
  loadLocalImageUrl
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

  return (
    <article data-history-row className="hb-chat__turn">
      {turn.workerNotice && (
        <div className="hb-chat__system">
          {t(`chat.worker.${turn.workerNotice.outcome}`, {title: turn.workerNotice.title})}
          {onOpenWorker && <Button size="sm" variant="ghost" onClick={onOpenWorker}>{t('session.details')}</Button>}
        </div>
      )}
      {turn.userPrompt || turn.attachments?.length ? (
        <div className="hb-chat__user-bubble">
          {turn.userPrompt}
          {turn.attachments?.length ? (
            <div className="hb-chat__attachments">
              {turn.attachments.map(item => sessionId
                ? <TurnAttachment key={item.id} sessionId={sessionId} item={item} />
                : <span key={item.id}>{item.name} · {t('chat.attachmentUnavailable')}</span>)}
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
          <div key={`${msg.role}:${msg.messageId}`} className="hb-chat__prose">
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
        <ReplyMetaBar turn={turn} assistantText={combinedAssistantText} onContinue={onContinue} />
      ) : null}
    </article>
  )
}
