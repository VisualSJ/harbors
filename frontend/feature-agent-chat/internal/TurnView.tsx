import type { AgentTurnRetryInfo } from '@harbor/contracts'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { QuestionCard } from './QuestionCard.js'
import { SubagentPanel } from './SubagentPanel.js'
import { activityTimeline } from './activity-timeline.js'
import {
  Badge,
  BotIcon,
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
import { describeRunningTool, StatusGlyph, summarizeRunBreakdown, ToolStepRow } from './ToolActivityRun.js'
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
      readonly planTitle?: string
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
  planTitle,
  isBlockRunning,
  fallbackEndMs
}: {
  readonly steps: readonly FlatWorkStep[]
  readonly planTitle?: string
  readonly isBlockRunning: boolean
  readonly fallbackEndMs?: number
}) {
  const { locale, t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [openStepKeys, setOpenStepKeys] = useState<Readonly<Record<string, boolean>>>({})
  const blockStartMs = steps[0]?.start
  const liveElapsedMs = useLiveElapsedMs(isBlockRunning && steps.length >= 2, blockStartMs)

  useEffect(() => {
    if (!isBlockRunning) {
      setExpanded(false)
      setOpenStepKeys(prev => Object.keys(prev).length ? {} : prev)
    }
  }, [isBlockRunning])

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

  const lastToolStep = (() => {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i]!
      if (step.kind === 'tool') return step
    }
    return undefined
  })()
  const lastStatus = lastToolStep?.tool.status
  const isWorkBlockFailed = lastStatus === 'failed'
  const settledStatus = lastStatus === 'interrupted' || isWorkBlockFailed ? lastStatus : 'completed'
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

  const tools = steps.flatMap(step => step.kind === 'tool' ? [step.tool] : [])
  const breakdown = summarizeRunBreakdown(tools, t, false)
  const interrupted = tools.some(tool => tool.status === 'interrupted')
  const failures = tools.filter(tool => tool.status === 'failed').length
  const handleToggleStep = (stepKey: string) => {
    setOpenStepKeys(prev => ({ ...prev, [stepKey]: !prev[stepKey] }))
  }

  return (
    <div
      className={`hb-chat-workblock${isBlockRunning ? ' hb-chat-workblock--running' : ''}${
        isWorkBlockFailed ? ' hb-chat-workblock--failed' : ''
      }`}
    >
      <v-button
        type="button"
        className={`hb-chat-workblock__head hb-chat-workblock__trigger${
          expanded ? ' hb-chat-row--open' : ''
        }`}
        aria-expanded={String(expanded)}
        onClick={() => setExpanded((prev) => !prev)}
      >
        {isBlockRunning ? (
          <span
            className={`hb-chat-workblock__spinner${
              isWorkBlockFailed ? ' hb-chat-workblock__spinner--failed' : ''
            }`}
            aria-hidden="true"
          />
        ) : (
          <span className="hb-chat-workblock__status" aria-hidden="true">
            <StatusGlyph status={settledStatus} />
          </span>
        )}
        <span className="hb-chat-workblock__labels">
          {planTitle && (
            <strong className="hb-chat-workblock__title" title={planTitle}>{planTitle}</strong>
          )}
          <span className="hb-chat-workblock__summary hb-tabular">{summaryLabel}</span>
          {(breakdown || interrupted || failures > 0) && (
            <span className="hb-chat-workblock__counts">
              {breakdown}
              {interrupted && <span>{breakdown && ' · '}{t('tool.statusInterrupted')}</span>}
              {failures > 0 && (
                <span className="hb-chat-workblock__failures">{(breakdown || interrupted) && ' · '}{t('tool.statusFailed')} × {failures}</span>
              )}
            </span>
          )}
        </span>
        <span className="hb-chat-workblock__action">
          <span>{expanded ? t('chat.workblockCollapse') : t('chat.workblockExpandAll')}</span>
          <WorkChevron open={expanded} />
        </span>
      </v-button>

      {expanded && (
        <div className="hb-chat-workblock__viewport">
          {steps.map((step) => {
            const stepOpen = Boolean(openStepKeys[step.key])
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
      )}
    </div>
  )
}

const STREAMING_IDLE_TIMEOUT_MS = 1500
const WORKING_ELAPSED_VISIBLE_MS = 2000
const SUBAGENT_WAKEUP_GAP_MS = 2000

type TurnWaitingContext =
  | { readonly kind: 'subagent'; readonly name?: string }
  | { readonly kind: 'step'; readonly title: string }
  | { readonly kind: 'thinking' }
  | { readonly kind: 'tool'; readonly tool: AgentToolCallModel }
  | { readonly kind: 'response' }

function positiveTimestamp(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

function compactWaitingText(raw: string, max = 72): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, max - 1).trimEnd()}…`
}

function parseToolInputRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
    return null
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input as Record<string, unknown>
}

function pickRecordString(
  record: Record<string, unknown> | null,
  keys: readonly string[]
): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
  }
  return undefined
}

function normalizeToolIdentifier(rawName: string, rawKind?: string): {
  readonly id: string
  readonly titleSuffix?: string
} {
  const trimmedName = rawName.trim()
  const dotParts = trimmedName.split(/\s*·\s*/)
  const headPart = dotParts[0]?.trim() ?? ''
  const dotSuffix = dotParts.length > 1 ? dotParts.slice(1).join(' · ').trim() : undefined

  const normalizeToken = (token: string): string =>
    token
      .trim()
      .toLowerCase()
      .replace(/^(?:run|running|call|calling|use|used|调用|执行)\s+/i, '')
      .replace(/^mcp__[a-z0-9_-]+__/, '')
      .trim()

  const headToken = normalizeToken(headPart)
  const colonMatch = /^(invoke_subagent|run_workflow|spawn_agent)\s*[:—–-]\s*(.+)$/i.exec(headToken)
  if (colonMatch) {
    const inlineSuffix = headPart.replace(/^.*?(?:invoke_subagent|run_workflow|spawn_agent)\s*[:—–-]\s*/i, '').trim()
    return {
      id: colonMatch[1]!.toLowerCase(),
      titleSuffix: dotSuffix || inlineSuffix || undefined
    }
  }

  const kindToken = rawKind ? normalizeToken(rawKind) : ''
  const id =
    headToken && !/^(?:tool|unknown|other|undefined|null)$/.test(headToken)
      ? headToken
      : kindToken || headToken
  return {
    id,
    ...(dotSuffix ? { titleSuffix: dotSuffix } : {})
  }
}

function inspectSubagentLaunch(
  id: string,
  titleSuffix: string | undefined,
  input: Record<string, unknown> | null
): { readonly matched: boolean; readonly name?: string } {
  const isDirectAsyncSubagent =
    id === 'invoke_subagent' || id === 'run_workflow' || id === 'spawn_agent'
  const isBackgroundTask =
    (id === 'task' || id === 'agent' || id === 'dispatch_agent') &&
    input?.run_in_background === true
  const isSwarmAdd = id === 'swarm' && input?.action === 'add'
  const isInferredByInput =
    (!id || id === 'tool' || id === 'unknown' || id === 'other') &&
    ((typeof input?.TypeName === 'string' && typeof input?.Prompt === 'string') ||
      typeof input?.Script === 'string' ||
      typeof input?.ScriptPath === 'string')

  if (!isDirectAsyncSubagent && !isBackgroundTask && !isSwarmAdd && !isInferredByInput) {
    return { matched: false }
  }

  const primaryName =
    titleSuffix ||
    pickRecordString(input, [
      'Role',
      'role',
      'Description',
      'description',
      'title',
      'Title',
      'name',
      'Name',
      'toolSummary'
    ])
  if (primaryName) {
    return { matched: true, name: compactWaitingText(primaryName) }
  }

  const fallbackType = pickRecordString(input, ['TypeName', 'subagent_type', 'agent_type'])
  if (fallbackType && fallbackType.toLowerCase() !== 'self') {
    return { matched: true, name: compactWaitingText(fallbackType) }
  }

  return { matched: true }
}

function inspectStepUpdate(
  id: string,
  input: Record<string, unknown> | null
): {
  readonly isStepTool: boolean
  readonly inProgressTitle?: string
  readonly allStepsSettled: boolean
} {
  const rawList = input?.steps ?? input?.plan ?? input?.todos
  const isKnownId =
    id === 'update_steps' || id === 'update_plan' || id === 'todowrite' || id === 'todo_write'
  if (!isKnownId && !Array.isArray(rawList)) {
    return { isStepTool: false, allStepsSettled: false }
  }
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return { isStepTool: isKnownId, allStepsSettled: false }
  }

  let inProgressTitle: string | undefined
  let hasUnfinished = false
  let validCount = 0

  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
    const item = rawItem as Record<string, unknown>
    const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : ''
    if (!status) continue
    validCount += 1

    if (status === 'in_progress') {
      hasUnfinished = true
      if (!inProgressTitle) {
        const label = pickRecordString(item, ['activeForm', 'title', 'step', 'content'])
        if (label) inProgressTitle = compactWaitingText(label)
      }
    } else if (status === 'pending') {
      hasUnfinished = true
    }
  }

  return {
    isStepTool: true,
    inProgressTitle,
    allStepsSettled: validCount > 0 && !hasUnfinished
  }
}

function isCoordinationMetadataTool(id: string, input: Record<string, unknown> | null): boolean {
  if (
    id === 'update_steps' ||
    id === 'update_plan' ||
    id === 'todowrite' ||
    id === 'todo_write' ||
    id === 'send_message' ||
    id === 'schedule'
  ) {
    return true
  }
  if (id === 'manage_subagents' || id === 'manage_task') {
    const action = pickRecordString(input, ['Action', 'action'])?.toLowerCase()
    return action === 'list' || action === 'status'
  }
  return false
}

function resolveTurnWaitingContext(
  turn: AgentTurnModel,
  segments: readonly TurnRenderSegment[]
): TurnWaitingContext {
  const hasAnyOutput =
    turn.tools.length > 0 ||
    turn.messages.some((m) => m.role === 'thinking' || m.role === 'assistant')
  if (!hasAnyOutput) {
    return { kind: 'thinking' }
  }

  interface IndexedToolEntry {
    readonly tool: AgentToolCallModel
    readonly workblockIndex: number
    readonly id: string
    readonly titleSuffix?: string
    readonly input: Record<string, unknown> | null
  }

  const entries: IndexedToolEntry[] = []
  let wbIndex = 0
  for (const seg of segments) {
    if (seg.kind !== 'workblock') continue
    for (const step of seg.steps) {
      if (step.kind !== 'tool') continue
      const { id, titleSuffix } = normalizeToolIdentifier(step.tool.toolName, step.tool.toolKind)
      entries.push({
        tool: step.tool,
        workblockIndex: wbIndex,
        id,
        titleSuffix,
        input: parseToolInputRecord(step.tool.input)
      })
    }
    wbIndex += 1
  }

  // 1. Check latest non-failed background subagent / workflow launch that hasn't been superseded
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    if (entry.tool.status === 'failed' || entry.tool.status === 'interrupted') continue
    if (turn.subagents?.length && entry.id === 'spawn_agent') continue
    const launch = inspectSubagentLaunch(entry.id, entry.titleSuffix, entry.input)
    if (!launch.matched) continue

    const launchEndMs =
      entry.tool.finishedAtMs ??
      (entry.tool.durationMs !== undefined
        ? entry.tool.startedAtMs + entry.tool.durationMs
        : entry.tool.startedAtMs)

    let concluded = false
    for (let j = i + 1; j < entries.length; j += 1) {
      const later = entries[j]!
      if (later.id === 'manage_subagents') {
        const action = pickRecordString(later.input, ['Action', 'action'])?.toLowerCase()
        if (action === 'kill' || action === 'kill_all') {
          concluded = true
          break
        }
      }
      const stepCheck = inspectStepUpdate(later.id, later.input)
      if (
        stepCheck.isStepTool &&
        later.tool.status !== 'failed' &&
        later.tool.status !== 'interrupted' &&
        stepCheck.allStepsSettled
      ) {
        concluded = true
        break
      }
      const laterLaunch = inspectSubagentLaunch(
        later.id,
        later.titleSuffix,
        later.input
      )
      if (laterLaunch.matched || isCoordinationMetadataTool(later.id, later.input)) {
        continue
      }
      if (
        later.workblockIndex > entry.workblockIndex ||
        (Number.isFinite(later.tool.startedAtMs) &&
          Number.isFinite(launchEndMs) &&
          later.tool.startedAtMs > launchEndMs + SUBAGENT_WAKEUP_GAP_MS)
      ) {
        concluded = true
        break
      }
    }

    if (!concluded) {
      return { kind: 'subagent', ...(launch.name ? { name: launch.name } : {}) }
    }
    break
  }

  // 2. Check latest update_steps / plan tool with an in_progress step
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    if (entry.tool.status === 'failed' || entry.tool.status === 'interrupted') continue
    const stepCheck = inspectStepUpdate(entry.id, entry.input)
    if (!stepCheck.isStepTool) continue
    if (stepCheck.inProgressTitle) {
      return { kind: 'step', title: stepCheck.inProgressTitle }
    }
    break
  }

  return { kind: 'response' }
}

function useStreamingMessageActive(updatedAtMs: number | undefined): boolean {
  const [, setIdleTick] = useState(0)

  const now = Date.now()
  const clampedAnchor =
    updatedAtMs !== undefined && Number.isFinite(updatedAtMs) && updatedAtMs > 0
      ? Math.min(updatedAtMs, now)
      : undefined
  const isActivelyStreaming =
    clampedAnchor !== undefined && now - clampedAnchor < STREAMING_IDLE_TIMEOUT_MS
  const remainingMs = isActivelyStreaming
    ? Math.max(1, STREAMING_IDLE_TIMEOUT_MS - (now - clampedAnchor))
    : 0

  useEffect(() => {
    if (!isActivelyStreaming || remainingMs <= 0) return
    const timerId = globalThis.setTimeout(() => {
      setIdleTick((prev) => prev + 1)
    }, remainingMs)
    return () => {
      globalThis.clearTimeout(timerId)
    }
  }, [isActivelyStreaming, clampedAnchor, remainingMs])

  return isActivelyStreaming
}

function TurnWorkingStatus({
  context,
  startedAtMs
}: {
  readonly context: TurnWaitingContext
  readonly startedAtMs?: number
}) {
  const t = useT()
  const elapsedMs = useLiveElapsedMs(true, startedAtMs)
  const label =
    context.kind === 'subagent'
      ? context.name
        ? t('chat.waitingSubagentNamed', { name: context.name })
        : t('chat.waitingSubagent')
      : context.kind === 'step'
        ? t('chat.workingStep', { title: context.title })
        : context.kind === 'thinking'
          ? t('chat.thinking')
          : context.kind === 'tool'
            ? describeRunningTool(context.tool, t)
            : t('chat.waitingResponse')
  const showElapsed = elapsedMs >= WORKING_ELAPSED_VISIBLE_MS

  return (
    <div className="hb-chat__working hb-tabular" role="status" aria-live="polite">
      <span className="hb-chat-tool__spinner" aria-hidden="true" />
      <span className="hb-chat__working-text">
        <span className="hb-chat__working-label">{label}</span>
        {showElapsed ? (
          <span className="hb-chat__working-elapsed">
            {` · ${formatLiveWholeSeconds(elapsedMs)}`}
          </span>
        ) : null}
      </span>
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
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__meta-action"
            size="sm"
            aria-label={t('chat.quote')}
            title={t('chat.quote')}
            onClick={() => onQuote({ ...excerpt, source: onQuoteToMain ? 'side' : 'assistant' })}
          >
            <QuoteIcon size={13} aria-hidden />
            <span>{t('chat.quote')}</span>
          </v-button>
        ) : null}

        {excerpt && onQuoteToMain ? (
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__meta-action"
            size="sm"
            aria-label={t('chat.quoteToMain')}
            title={t('chat.quoteToMain')}
            onClick={() => onQuoteToMain({ ...excerpt, source: 'side' })}
          >
            <QuoteIcon size={13} aria-hidden />
            <span>{t('chat.quoteToMain')}</span>
          </v-button>
        ) : null}

        {excerpt && !onQuoteToMain && onAskInSide ? (
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-chat__meta-action"
            size="sm"
            aria-label={t('chat.askInSide')}
            title={t('chat.askInSide')}
            onClick={() => onAskInSide({ ...excerpt, source: 'assistant' })}
          >
            <span>{t('chat.askInSide')}</span>
          </v-button>
        ) : null}

        {turn.status === 'interrupted' ? (
          <>
            <Badge variant="warning">
              {turn.interruptedByRestart ? t('chat.interruptedByRestart') : t('chat.interrupted')}
            </Badge>
            {onContinue ? (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onContinue}>
                {t('chat.continue')}
              </v-button>
            ) : null}
          </>
        ) : null}
        {turn.status === 'failed' ? (
          <>
            <Badge variant="danger">{t('chat.failed')}</Badge>
            {onRetryFailed ? (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onRetryFailed}>
                {t(hasTurnSubstantiveProgress(turn) ? 'chat.continue' : 'chat.retry')}
              </v-button>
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
  readonly questionMode?: 'sync' | 'async'
  readonly onOpenWorker?: () => void
  readonly resolveWorkerAction?: (worker: string) => (() => void) | undefined
  readonly sessionId?: string
  readonly workingHost?: HTMLElement | null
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
  questionMode,
  onOpenWorker,
  resolveWorkerAction,
  sessionId,
  active,
  workingHost,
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
  const lastActivity = activities.at(-1)
  const trailingAssistantUpdatedAtMs =
    isTurnRunning &&
    lastActivity?.kind === 'message' &&
    lastActivity.message.role === 'assistant'
      ? lastActivity.message.updatedAtMs
      : undefined
  const isTrailingAssistantStreaming = useStreamingMessageActive(trailingAssistantUpdatedAtMs)

  const segments: TurnRenderSegment[] = (() => {
    const built: TurnRenderSegment[] = []
    let pendingSteps: FlatWorkStep[] = []
    let activePlanTitle: string | undefined
    let workblockOrdinal = 0
    let thinkingOrdinal = 0
    const seenToolIds = new Map<string, number>()

    const flushWork = (fallbackEndMs?: number) => {
      if (pendingSteps.length === 0) return
      let planTitle = activePlanTitle
      for (const step of pendingSteps) {
        if (step.kind !== 'tool') continue
        const tool = step.tool
        if (tool.status === 'failed' || tool.status === 'interrupted') continue
        const { id } = normalizeToolIdentifier(tool.toolName, tool.toolKind)
        const update = inspectStepUpdate(id, parseToolInputRecord(tool.input))
        if (update.isStepTool) {
          activePlanTitle = update.inProgressTitle
          if (activePlanTitle) planTitle = activePlanTitle
        }
      }
      built.push({
        kind: 'workblock',
        planTitle,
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
      const isTailActivity = isTurnRunning && !next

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
        const end = isTailActivity ? undefined : (next?.start ?? turn.finishedAtMs ?? msg.updatedAtMs)
        const fallbackThinkingStart =
          pendingSteps.length === 0 && built.length === 0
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
          isStreaming: isTailActivity,
          message: msg
        })
        thinkingOrdinal += 1
        continue
      }

      flushWork(activity.start)
      built.push({
        kind: 'message',
        key: activity.key,
        message: msg,
        isStreaming: msg.role === 'assistant' && isTailActivity && isTrailingAssistantStreaming,
        isFirstReply: activity === firstReply
      })
    }
    flushWork(turn.finishedAtMs)
    return built
  })()

  const lastSegment = segments.at(-1)
  const hasActiveBottomSegmentIndicator = (() => {
    if (!lastSegment) return false
    if (lastSegment.kind === 'message') {
      return lastSegment.isStreaming
    }
    if (lastSegment.steps.length >= 2) {
      return false
    }
    const single = lastSegment.steps[0]
    if (!single) return false
    return single.kind === 'tool' ? single.tool.status === 'running' : single.isStreaming
  })()
  const showBottomWorking = isTurnRunning && !activeRetry && !hasActiveBottomSegmentIndicator
  const waitingStartedAtMs = (() => {
    if (!showBottomWorking) return undefined
    if (!lastSegment) return positiveTimestamp(turn.startedAtMs)
    if (lastSegment.kind === 'message') {
      return (
        positiveTimestamp(lastSegment.message.updatedAtMs) ??
        positiveTimestamp(lastSegment.message.startedAtMs) ??
        positiveTimestamp(turn.startedAtMs)
      )
    }
    const latest = lastSegment.steps.at(-1)
    return (
      positiveTimestamp(latest?.end) ??
      positiveTimestamp(latest?.start) ??
      positiveTimestamp(turn.startedAtMs)
    )
  })()
  const waitingContext = ((): TurnWaitingContext | null => {
    if (!showBottomWorking) return null
    const context = resolveTurnWaitingContext(turn, segments)
    if (lastSegment?.kind !== 'workblock' || lastSegment.steps.length < 2) return context
    if (context.kind === 'subagent') return context
    const latest = lastSegment.steps.at(-1)
    if (latest?.kind === 'thinking' && latest.isStreaming) return { kind: 'thinking' }
    const running = lastSegment.steps.find(step => step.kind === 'tool' && step.tool.status === 'running')
    if (running?.kind === 'tool') return { kind: 'tool', tool: running.tool }
    return { kind: 'response' }
  })()

  const workingStatus = showBottomWorking && waitingContext ? (
    <TurnWorkingStatus
      key={waitingStartedAtMs ?? 'turn-start'}
      context={waitingContext}
      startedAtMs={waitingStartedAtMs}
    />
  ) : null
  const parsedPrompt = turn.userPrompt ? parseUserPromptDisplay(turn.userPrompt) : null
  const userExcerpt = parsedPrompt?.body ? extractMessageExcerpt(parsedPrompt.body) : null

  return (
    <UnifiedPreviewProvider>
    <ResourceContext.Provider value={sessionId ? resources : undefined}>
    <article data-history-row data-turn-id={turn.turnId} className="hb-chat__turn">
      {turn.workerNotice &&
        (turn.workerNotice.batch && turn.workerNotice.batch.length > 1
          ? turn.workerNotice.batch.map((entry) => {
              const openEntry = resolveWorkerAction?.(entry.worker)
              return openEntry ? (
                <v-button
                  key={`${entry.dispatchId ?? entry.worker}:${entry.seq}`}
                  type="button"
                  className="hb-chat__system hb-chat__worker-notice"
                  onClick={openEntry}
                >
                  <span>{t(`chat.worker.${entry.outcome}`, { title: entry.title })}</span>
                  <span className="hb-chat__worker-notice-cta">{t('chat.openWorker')}</span>
                </v-button>
              ) : (
                <div
                  key={`${entry.dispatchId ?? entry.worker}:${entry.seq}`}
                  className="hb-chat__system"
                >
                  {t(`chat.worker.${entry.outcome}`, { title: entry.title })}
                </div>
              )
            })
          : onOpenWorker ? (
              <v-button
                type="button"
                className="hb-chat__system hb-chat__worker-notice"
                onClick={onOpenWorker}
              >
                <span>
                  {t(`chat.worker.${turn.workerNotice.outcome}`, {
                    title: turn.workerNotice.title
                  })}
                </span>
                <span className="hb-chat__worker-notice-cta">{t('chat.openWorker')}</span>
              </v-button>
            ) : (
              <div className="hb-chat__system">
                {t(`chat.worker.${turn.workerNotice.outcome}`, {
                  title: turn.workerNotice.title
                })}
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
                <v-button
                  type="button"
                  className="hb-chat__user-action-btn"
                  aria-label={t('chat.quote')}
                  title={t('chat.quote')}
                  onClick={() => onQuote({ ...userExcerpt, source: onQuoteToMain ? 'side' : 'user' })}
                >
                  <QuoteIcon size={12} aria-hidden />
                </v-button>
              ) : null}
              {!onQuoteToMain && onAskInSide ? (
                <v-button
                  type="button"
                  className="hb-chat__user-action-btn"
                  aria-label={t('chat.askInSide')}
                  title={t('chat.askInSide')}
                  onClick={() => onAskInSide({ ...userExcerpt, source: 'user' })}
                >
                  <SideChatIcon size={12} aria-hidden />
                </v-button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {segments.map((seg, segIdx) => {
        if (seg.kind === 'workblock') {
          const isBlockRunning = isTurnRunning && segIdx === segments.length - 1
          return (
            <ActivityWorkBlock
              key={seg.key}
              planTitle={seg.planTitle}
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
            {msg.card && sessionId ? (
              <QuestionCard key={sessionId + '/' + turn.turnId + '/' + msg.card.requestId}
                sessionId={sessionId} turnId={turn.turnId} card={msg.card}
                answered={msg.answered}
                enabled={questionMode === msg.card.delivery && turn.status === 'running'} />
            ) : <MarkdownContent
              content={msg.text}
              resources={sessionId ? resources : undefined}
              streaming={seg.isStreaming}
              resolveLocalImageUrl={resolveLocalImageUrl}
              loadLocalImageUrl={loadLocalImageUrl}
            />}
          </div>
        )
      })}

      {turn.subagents?.length ? (
        <SubagentPanel rows={turn.subagents} live={isTurnRunning} />
      ) : null}
      {activeRetry ? <RateLimitRetryBanner retry={activeRetry} /> : null}

      {workingHost && workingStatus ? createPortal(workingStatus, workingHost) : workingStatus}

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
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              onClick={() => onRetry(item.clientMessageId)}
            >
              {t('chat.retry')}
            </v-button>
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
              size="sm"
              onClick={() => onWithdraw(item.clientMessageId)}
            >
              {t('chat.returnToInput')}
            </v-button>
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
