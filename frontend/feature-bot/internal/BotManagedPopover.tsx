import { ComposerPerchAction } from '../../plugin-api/index.js'
import { useContext, useEffect, useId, useMemo, useState } from 'react'
import type { AgentStatus, BotRecord, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import {
  Badge,
  BotIcon,
  ChevronDownIcon,
  FolderIcon,
  LayersIcon,
  ActionSurface,
  ScopeIcon,
  SessionKindIcon,
  StatusIcon,
  useI18n,
  type TranslatorFn
} from '../../design-system/index.js'
import {
  WorkerGroup,
  agentStatusIndicator,
  agentStatusLabel,
  formatAgentShortLabel,
  sessionPurpose
} from '../../agent-ui/index.js'

export interface BotHeaderActionsProps {
  readonly bot: BotRecord
  readonly managedSessions: readonly SessionRecord[]
  readonly workspacesById: ReadonlyMap<string, WorkspaceInfo>
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onHibernateSession?: (sessionId: string) => void
  readonly onInspect?: (id: string) => void
  readonly onOpenSession: (sessionId: string) => void
}

export function BotHeaderActions({
  managedSessions,
  workspacesById,
  open,
  onOpenChange,
  onInspect,
  onOpenSession
}: BotHeaderActionsProps) {
  const { t } = useI18n()
  if (managedSessions.length === 0) return null

  return (
    <ActionSurface
      open={open}
      onOpenChange={onOpenChange}
      align="end"
      side="bottom"
      className="hb-bot-managed-popover"
      trigger={
        <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-worker-trigger"
          size="sm"
          title={t('bot.managedButton', { count: managedSessions.length })}
          aria-label={t('bot.managedButton', { count: managedSessions.length })}
        >
          <LayersIcon size={16} strokeWidth={1.8} aria-hidden />
          <span aria-hidden>{managedSessions.length}</span>
        </v-button>
      }
    >
      <div className="hb-bot-managed">
        <div className="hb-bot-managed__header">
          <span>{t('bot.managedTitle')}</span>
          <Badge variant="neutral">{managedSessions.length}</Badge>
        </div>
        <div className="hb-bot-managed__list">
          <WorkerGroup
            sessions={managedSessions}
            render={(ms) => {
              const kind = sessionPurpose(ms) === 'terminal' ? 'terminal' : 'worker'
              const dot = agentStatusIndicator(ms.execution?.status ?? ms.status)
              const statusText = agentStatusLabel(ms.execution?.status ?? ms.status, t)
              const project = workspacesById.get(ms.workspaceId)

              return (
                <div key={ms.sessionId} className="hb-bot-managed__row">
                  <div className="hb-bot-managed__meta">
                    <div className="hb-bot-managed__title-row">
                      <StatusIcon {...dot} title={statusText}>
                        <SessionKindIcon kind={kind} size={15} />
                      </StatusIcon>
                      <span className="hb-bot-managed__title" title={ms.title}>
                        {ms.title || ms.sessionId}
                      </span>
                    </div>
                    <span className="hb-bot-managed__sub">
                      {project?.name ?? ms.workspaceId} · {statusText}
                    </span>
                  </div>
                  <div className="hb-bot-managed__actions">
                    {onInspect && (
                      <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
                        size="sm"
                        onClick={() => {
                          onOpenChange(false)
                          onInspect(ms.sessionId)
                        }}
                      >
                        {t('session.details')}
                      </v-button>
                    )}
                    <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                      size="sm"
                      onClick={() => {
                        onOpenChange(false)
                        onOpenSession(ms.sessionId)
                      }}
                    >
                      {t('common.open')}
                    </v-button>
                  </div>
                </div>
              )
            }}
          />
        </div>
      </div>
    </ActionSurface>
  )
}

export type WorkerMascotVisualState = 'idle' | 'running' | 'warning' | 'error' | 'child'
export type WorkerPopoverItemTier = 'attention' | 'running' | 'done'
export type WorkerAttentionKind = 'approval' | 'input' | 'uncertain' | 'failed' | null

export interface WorkerMascotItem {
  readonly sessionId: string
  readonly title: string
  readonly status: AgentStatus
  readonly dispatchStatus?: string
  readonly pendingApprovalCount: number
  readonly updatedAtMs: number
  readonly scopeKind: 'project' | 'bot'
  readonly scopeLabel: string
  readonly scopeIcon?: string | null
  readonly scopeSeed?: string
  readonly agentKind?: string | null
  readonly relativeTime: string
  readonly archived?: boolean
}

export interface WorkerMascotParentRef {
  readonly sessionId: string
  readonly title: string
}

export interface WorkerMascotPerchProps {
  readonly workers: readonly WorkerMascotItem[]
  readonly currentSessionId: string
  readonly isInsideChildWorker?: boolean
  readonly parentSession?: WorkerMascotParentRef
  readonly onOpenSession: (sessionId: string) => void
}

export interface ClassifiedWorkerItem {
  readonly item: WorkerMascotItem
  readonly tier: WorkerPopoverItemTier
  readonly attentionKind: WorkerAttentionKind
  readonly approvalCount: number
}

export const COMPLETED_FOLD_THRESHOLD = 4
export const COMPLETED_COLLAPSED_VISIBLE = 3

export function classifyWorkerItem(item: WorkerMascotItem): ClassifiedWorkerItem {
  if (item.archived) {
    return { item, tier: 'done', attentionKind: null, approvalCount: 0 }
  }
  const approvalCount =
    item.pendingApprovalCount > 0
      ? item.pendingApprovalCount
      : item.status === 'waiting_approval' || item.dispatchStatus === 'waiting_approval'
        ? 1
        : 0
  if (approvalCount > 0) {
    return { item, tier: 'attention', attentionKind: 'approval', approvalCount }
  }
  if (item.status === 'waiting_input' || item.dispatchStatus === 'waiting_input') {
    return { item, tier: 'attention', attentionKind: 'input', approvalCount: 0 }
  }
  if (item.dispatchStatus === 'uncertain') {
    return { item, tier: 'attention', attentionKind: 'uncertain', approvalCount: 0 }
  }
  if (item.status === 'error') {
    return { item, tier: 'attention', attentionKind: 'failed', approvalCount: 0 }
  }
  if (item.status === 'running') {
    return { item, tier: 'running', attentionKind: null, approvalCount: 0 }
  }
  if (item.dispatchStatus === 'failed') {
    return { item, tier: 'attention', attentionKind: 'failed', approvalCount: 0 }
  }
  if (
    item.dispatchStatus === 'running' ||
    item.dispatchStatus === 'pending'
  ) {
    return { item, tier: 'running', attentionKind: null, approvalCount: 0 }
  }
  return { item, tier: 'done', attentionKind: null, approvalCount: 0 }
}

const ATTENTION_ORDER: Record<Exclude<WorkerAttentionKind, null>, number> = {
  approval: 0,
  input: 1,
  uncertain: 2,
  failed: 3
}

const TIER_ORDER: Record<WorkerPopoverItemTier, number> = {
  attention: 0,
  running: 1,
  done: 2
}

export function sortWorkersForPopover(
  workers: readonly WorkerMascotItem[]
): readonly ClassifiedWorkerItem[] {
  return workers
    .map(classifyWorkerItem)
    .sort((a, b) => {
      if (TIER_ORDER[a.tier] !== TIER_ORDER[b.tier]) {
        return TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
      }
      if (a.attentionKind && b.attentionKind && a.attentionKind !== b.attentionKind) {
        return ATTENTION_ORDER[a.attentionKind] - ATTENTION_ORDER[b.attentionKind]
      }
      return b.item.updatedAtMs - a.item.updatedAtMs
    })
}

export function partitionCompletedWorkers(
  sorted: readonly ClassifiedWorkerItem[],
  expanded: boolean
): {
  readonly visible: readonly ClassifiedWorkerItem[]
  readonly hiddenCompletedCount: number
  readonly canFoldCompleted: boolean
} {
  const active = sorted.filter((entry) => entry.tier !== 'done')
  const completed = sorted.filter((entry) => entry.tier === 'done')
  const canFoldCompleted = completed.length > COMPLETED_FOLD_THRESHOLD
  if (!canFoldCompleted || expanded) {
    return {
      visible: [...active, ...completed],
      hiddenCompletedCount: 0,
      canFoldCompleted
    }
  }
  const shownCompleted = completed.slice(0, COMPLETED_COLLAPSED_VISIBLE)
  return {
    visible: [...active, ...shownCompleted],
    hiddenCompletedCount: completed.length - shownCompleted.length,
    canFoldCompleted: true
  }
}

export function deriveWorkerMascotPresentation(params: {
  readonly sorted: readonly ClassifiedWorkerItem[]
  readonly currentSessionId: string
  readonly isInsideChildWorker: boolean
  readonly t: TranslatorFn
}): {
  readonly visualState: WorkerMascotVisualState
  readonly bubbleText: string
  readonly showSpinner: boolean
  readonly ariaLabel: string
  readonly approvalCount: number
  readonly inputOrUncertainCount: number
  readonly failedCount: number
  readonly runningCount: number
  readonly currentPosition: number
} {
  const { sorted, currentSessionId, isInsideChildWorker, t } = params
  let approvalCount = 0
  let inputOrUncertainCount = 0
  let failedCount = 0
  let runningCount = 0

  let siblingApprovalCount = 0
  let siblingInputOrUncertainCount = 0
  let siblingFailedCount = 0

  for (const entry of sorted) {
    const isSibling = entry.item.sessionId !== currentSessionId
    if (entry.tier === 'running') {
      runningCount += 1
    } else if (entry.attentionKind === 'approval') {
      const count = Math.max(1, entry.approvalCount)
      approvalCount += count
      if (isSibling) siblingApprovalCount += count
    } else if (entry.attentionKind === 'input' || entry.attentionKind === 'uncertain') {
      inputOrUncertainCount += 1
      if (isSibling) siblingInputOrUncertainCount += 1
    } else if (entry.attentionKind === 'failed') {
      failedCount += 1
      if (isSibling) siblingFailedCount += 1
    }
  }

  const foundIdx = sorted.findIndex((e) => e.item.sessionId === currentSessionId)
  const currentPosition = foundIdx >= 0 ? foundIdx + 1 : 1
  const total = sorted.length

  if (isInsideChildWorker) {
    const ariaBase = t('worker.mascotAriaSibling', { current: currentPosition, total })
    if (siblingApprovalCount > 0) {
      const bubbleText = t('worker.bubbleApproval', { count: siblingApprovalCount })
      return {
        visualState: 'warning',
        bubbleText,
        showSpinner: false,
        ariaLabel: `${ariaBase} · ${bubbleText}`,
        approvalCount,
        inputOrUncertainCount,
        failedCount,
        runningCount,
        currentPosition
      }
    }
    if (siblingInputOrUncertainCount > 0) {
      const bubbleText = t('worker.bubbleAttention', { count: siblingInputOrUncertainCount })
      return {
        visualState: 'warning',
        bubbleText,
        showSpinner: false,
        ariaLabel: `${ariaBase} · ${bubbleText}`,
        approvalCount,
        inputOrUncertainCount,
        failedCount,
        runningCount,
        currentPosition
      }
    }
    if (siblingFailedCount > 0) {
      const bubbleText = t('worker.bubbleFailed', { count: siblingFailedCount })
      return {
        visualState: 'error',
        bubbleText,
        showSpinner: false,
        ariaLabel: `${ariaBase} · ${bubbleText}`,
        approvalCount,
        inputOrUncertainCount,
        failedCount,
        runningCount,
        currentPosition
      }
    }
    const bubbleText = t('worker.bubblePosition', { current: currentPosition, total })
    return {
      visualState: 'child',
      bubbleText,
      showSpinner: false,
      ariaLabel: ariaBase,
      approvalCount,
      inputOrUncertainCount,
      failedCount,
      runningCount,
      currentPosition
    }
  }

  const ariaBase = t('worker.mascotAriaParent', { count: total })
  if (approvalCount > 0) {
    const bubbleText = t('worker.bubbleApproval', { count: approvalCount })
    return {
      visualState: 'warning',
      bubbleText,
      showSpinner: false,
      ariaLabel: `${ariaBase} · ${bubbleText}`,
      approvalCount,
      inputOrUncertainCount,
      failedCount,
      runningCount,
      currentPosition
    }
  }
  if (inputOrUncertainCount > 0) {
    const bubbleText = t('worker.bubbleAttention', { count: inputOrUncertainCount })
    return {
      visualState: 'warning',
      bubbleText,
      showSpinner: false,
      ariaLabel: `${ariaBase} · ${bubbleText}`,
      approvalCount,
      inputOrUncertainCount,
      failedCount,
      runningCount,
      currentPosition
    }
  }
  if (failedCount > 0) {
    const bubbleText = t('worker.bubbleFailed', { count: failedCount })
    return {
      visualState: 'error',
      bubbleText,
      showSpinner: false,
      ariaLabel: `${ariaBase} · ${bubbleText}`,
      approvalCount,
      inputOrUncertainCount,
      failedCount,
      runningCount,
      currentPosition
    }
  }
  if (runningCount > 0) {
    const bubbleText = t('worker.bubbleRunning', { count: runningCount })
    return {
      visualState: 'running',
      bubbleText,
      showSpinner: true,
      ariaLabel: `${ariaBase} · ${bubbleText}`,
      approvalCount,
      inputOrUncertainCount,
      failedCount,
      runningCount,
      currentPosition
    }
  }
  return {
    visualState: 'idle',
    bubbleText: String(total),
    showSpinner: false,
    ariaLabel: ariaBase,
    approvalCount,
    inputOrUncertainCount,
    failedCount,
    runningCount,
    currentPosition
  }
}

function PeekingRobotSvg({
  visualState,
  open
}: {
  readonly visualState: WorkerMascotVisualState
  readonly open: boolean
}) {
  const rawClipId = useId()
  const headClipId = `hb-mascot-head-clip-${rawClipId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const glowing =
    visualState === 'running' || visualState === 'warning' || visualState === 'error'
  const eyeCy = open ? 14.2 : glowing ? 15.3 : 15.45
  const eyeRadius = glowing ? 1.65 : 1.45
  const visorY = open ? 11.5 : 12

  return (
    <span className="hb-worker-mascot__figure" aria-hidden="true">
      <svg
        className="hb-worker-mascot__svg"
        viewBox="-14 -20 68 52"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <clipPath id={headClipId}>
            <rect x="-14" y="-20" width="68" height="43.8" />
          </clipPath>
        </defs>
        <g clipPath={`url(#${headClipId})`}>
          <g className="hb-worker-mascot__head-group">
            {glowing ? (
              <circle
                className="hb-worker-mascot__antenna-halo"
                cx="20"
                cy="2.6"
                r={visualState === 'running' ? '4.2' : '4.5'}
              />
            ) : null}
            <line
              className="hb-worker-mascot__antenna-stem"
              x1="20"
              y1="3"
              x2="20"
              y2="7.5"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
            <circle
              className="hb-worker-mascot__antenna-tip"
              cx="20"
              cy="2.6"
              r={glowing ? '2.15' : '1.9'}
            />
            <rect
              className="hb-worker-mascot__ear"
              x="5.5"
              y="13.5"
              width="2.5"
              height="5"
              rx="1.2"
            />
            <rect
              className="hb-worker-mascot__ear"
              x="32"
              y="13.5"
              width="2.5"
              height="5"
              rx="1.2"
            />
            <path
              className="hb-worker-mascot__head"
              d="M8 15C8 10.58 11.58 7.5 16 7.5H24C28.42 7.5 32 10.58 32 15V26.2H8V15Z"
              strokeWidth="1.6"
            />
            <rect
              className="hb-worker-mascot__visor"
              x="11.5"
              y={visorY}
              width="17"
              height="7"
              rx="3.5"
            />
            <circle className="hb-worker-mascot__eye" cx="16" cy={eyeCy} r={eyeRadius} />
            <circle className="hb-worker-mascot__eye" cx="24" cy={eyeCy} r={eyeRadius} />
          </g>
          <line
            className="hb-worker-mascot__head-base"
            x1="8"
            y1="23"
            x2="32"
            y2="23"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </g>
        <g className="hb-worker-mascot__paws">
          <rect
            className="hb-worker-mascot__paw"
            x="6.5"
            y="21"
            width="6.5"
            height="4.6"
            rx="2.3"
            strokeWidth="1.4"
          />
          <rect
            className="hb-worker-mascot__paw"
            x="27"
            y="21"
            width="6.5"
            height="4.6"
            rx="2.3"
            strokeWidth="1.4"
          />
        </g>
      </svg>
    </span>
  )
}

export function WorkerMascotPerch({
  workers,
  currentSessionId,
  isInsideChildWorker = false,
  parentSession,
  onOpenSession
}: WorkerMascotPerchProps) {
  const action = useContext(ComposerPerchAction)
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  const sorted = useMemo(() => sortWorkersForPopover(workers), [workers])

  const currentIsHiddenOlderDone = useMemo(() => {
    if (!isInsideChildWorker) return false
    const completed = sorted.filter((entry) => entry.tier === 'done')
    if (completed.length <= COMPLETED_FOLD_THRESHOLD) return false
    return completed
      .slice(COMPLETED_COLLAPSED_VISIBLE)
      .some((entry) => entry.item.sessionId === currentSessionId)
  }, [sorted, isInsideChildWorker, currentSessionId])

  const [showAllCompleted, setShowAllCompleted] = useState(currentIsHiddenOlderDone)

  useEffect(() => {
    setShowAllCompleted(currentIsHiddenOlderDone)
  }, [currentSessionId, currentIsHiddenOlderDone])

  if (workers.length === 0 && !isInsideChildWorker) {
    return null
  }

  const presentation = deriveWorkerMascotPresentation({
    sorted,
    currentSessionId,
    isInsideChildWorker,
    t
  })

  const { visible, hiddenCompletedCount, canFoldCompleted } = partitionCompletedWorkers(
    sorted,
    showAllCompleted
  )

  const summaryNodes: Array<{ readonly key: string; readonly tone: 'warn' | 'error' | 'run'; readonly text: string }> = []
  if (presentation.approvalCount > 0) {
    summaryNodes.push({
      key: 'approval',
      tone: 'warn',
      text: t('worker.summaryApproval', { count: presentation.approvalCount })
    })
  }
  if (presentation.inputOrUncertainCount > 0) {
    summaryNodes.push({
      key: 'input',
      tone: 'warn',
      text: t('worker.summaryAttention', { count: presentation.inputOrUncertainCount })
    })
  }
  if (presentation.failedCount > 0) {
    summaryNodes.push({
      key: 'failed',
      tone: 'error',
      text: t('worker.summaryFailed', { count: presentation.failedCount })
    })
  }
  if (presentation.runningCount > 0) {
    summaryNodes.push({
      key: 'running',
      tone: 'run',
      text: t('worker.summaryRunning', { count: presentation.runningCount })
    })
  }

  const perchClassName = [
    'hb-worker-perch',
    `hb-worker-perch--${presentation.visualState}`,
    open ? 'hb-worker-perch--open' : ''
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <ActionSurface
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="end"
      sideOffset={8}
      className="hb-worker-popover"
      trigger={
        <v-button
          type="button"
          className={perchClassName}
          data-mascot-state={presentation.visualState}
          aria-label={presentation.ariaLabel}
          title={presentation.ariaLabel}
        >
          <PeekingRobotSvg visualState={presentation.visualState} open={open} />
          <span
            className={`hb-worker-mascot__bubble hb-worker-mascot__bubble--${presentation.visualState} hb-tabular`}
            aria-hidden="true"
          >
            {presentation.showSpinner ? (
              <span className="hb-worker-mascot__spinner" aria-hidden="true" />
            ) : null}
            <span>{presentation.bubbleText}</span>
          </span>
        </v-button>
      }
    >
      <div className="hb-worker-popover__panel">
        {parentSession ? (
          <v-button
            type="button"
            className="hb-worker-popover__parent-bar"
            onClick={() => {
              setOpen(false)
              onOpenSession(parentSession.sessionId)
            }}
          >
            <span className="hb-worker-popover__parent-title">
              {t('worker.backToMainBar', { title: parentSession.title })}
            </span>
            <span className="hb-worker-popover__parent-tag">{t('worker.mainChatTag')}</span>
          </v-button>
        ) : null}

        <div className="hb-worker-popover__header">
          <div className="hb-worker-popover__heading">
            <span>
              {isInsideChildWorker
                ? t('worker.popoverTitleSibling')
                : t('worker.popoverTitleParent')}
            </span>
            <span className="hb-worker-popover__count hb-tabular">{sorted.length}</span>
          </div>
          {summaryNodes.length > 0 ? (
            <div className="hb-worker-popover__summary">
              {summaryNodes.map((node, index) => (
                <span key={node.key} className="hb-worker-popover__summary-entry">
                  {index > 0 ? (
                    <span className="hb-worker-popover__summary-sep" aria-hidden="true">
                      ·
                    </span>
                  ) : null}
                  <span className={`hb-worker-popover__stat--${node.tone}`}>{node.text}</span>
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="hb-worker-popover__list" role="list">
          {visible.map((entry) => {
            const { item, tier, attentionKind, approvalCount } = entry
            const isCurrent = item.sessionId === currentSessionId
            const engineShort = formatAgentShortLabel(item.agentKind)
            const hasScopeIdentity = item.scopeIcon != null || Boolean(item.scopeSeed)
            const FallbackScopeGlyph = item.scopeKind === 'bot' ? BotIcon : FolderIcon

            let pillText: string | null = null
            let pillVariant: 'warn' | 'error' | 'run' | 'current' | 'muted' = 'current'
            if (isCurrent) {
              pillText = t('worker.pillCurrent')
              pillVariant = 'current'
            } else if (item.archived) {
              pillText = t('worker.pillArchived')
              pillVariant = 'muted'
            } else if (attentionKind === 'approval') {
              pillText = t('worker.pillApproval', { count: Math.max(1, approvalCount) })
              pillVariant = 'warn'
            } else if (attentionKind === 'input') {
              pillText = t('worker.pillInput')
              pillVariant = 'warn'
            } else if (attentionKind === 'uncertain') {
              pillText = t('worker.pillUncertain')
              pillVariant = 'warn'
            } else if (attentionKind === 'failed') {
              pillText = t('worker.pillFailed')
              pillVariant = 'error'
            } else if (tier === 'running') {
              pillText = t('worker.pillRunning')
              pillVariant = 'run'
            }

            const itemModifier = isCurrent
              ? ' hb-worker-popover__item--current'
              : attentionKind === 'failed'
                ? ' hb-worker-popover__item--error'
                : tier === 'attention'
                  ? ' hb-worker-popover__item--warning'
                  : tier === 'done'
                    ? ' hb-worker-popover__item--done'
                    : ''

            return (
              <v-button
                key={item.sessionId}
                type="button"
                role="listitem"
                aria-current={isCurrent ? 'true' : undefined}
                className={`hb-worker-popover__item${itemModifier}`}
                onClick={() => {
                  setOpen(false)
                  onOpenSession(item.sessionId)
                }}
              >
                <span className="hb-worker-popover__row1">
                  {tier === 'running' ? (
                    <span
                      className="hb-worker-mascot__spinner hb-worker-popover__spinner"
                      aria-hidden="true"
                    />
                  ) : (
                    <span
                      className={`hb-worker-popover__dot hb-worker-popover__dot--${
                        attentionKind === 'failed'
                          ? 'error'
                          : tier === 'attention'
                            ? 'warn hb-worker-popover__dot--pulse'
                            : item.archived || item.status === 'dormant' || item.status === 'exited'
                              ? 'muted'
                              : 'done'
                      }`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="hb-worker-popover__title" title={item.title}>
                    {item.title}
                  </span>
                  {pillText ? (
                    <span
                      className={`hb-worker-popover__pill hb-worker-popover__pill--${pillVariant} hb-tabular`}
                    >
                      {pillText}
                    </span>
                  ) : null}
                </span>

                <span className="hb-worker-popover__row2">
                  <span className="hb-worker-popover__scope-tag" title={item.scopeLabel}>
                    {hasScopeIdentity ? (
                      <ScopeIcon
                        kind={item.scopeKind}
                        icon={item.scopeIcon}
                        seed={item.scopeSeed || item.scopeLabel}
                        size={11}
                      />
                    ) : (
                      <FallbackScopeGlyph size={11} aria-hidden />
                    )}
                    <span>{item.scopeLabel}</span>
                  </span>
                  {engineShort ? <span>{engineShort}</span> : null}
                  {engineShort && item.relativeTime ? (
                    <span aria-hidden="true">·</span>
                  ) : null}
                  {item.relativeTime ? (
                    <span className="hb-tabular">{item.relativeTime}</span>
                  ) : null}
                </span>
              </v-button>
            )
          })}
        </div>

        {canFoldCompleted ? (
          <v-button
            type="button"
            className="hb-worker-popover__more"
            aria-expanded={String(showAllCompleted)}
            onClick={() => setShowAllCompleted((prev) => !prev)}
          >
            <span>
              {showAllCompleted
                ? t('worker.collapseOlderDone')
                : t('worker.expandOlderDone', { count: hiddenCompletedCount })}
            </span>
            <ChevronDownIcon
              size={13}
              aria-hidden
              className={
                showAllCompleted
                  ? 'hb-worker-popover__more-chevron hb-worker-popover__more-chevron--open'
                  : 'hb-worker-popover__more-chevron'
              }
            />
          </v-button>
        ) : null}
        {action && <div className="hb-worker-popover__footer">{action}</div>}
      </div>
    </ActionSurface>
  )
}
