import { sessionAttentionCount, sessionPurpose } from '../../agent-ui/index.js'
import { hostKey, resourceHost, type AgentCatalogEntry, type AgentStatus, type SessionRecord } from '@harbor/contracts'
import { formatRelativeTime, t, type HarborLocale, type TranslatorFn } from '../../design-system/index.js'
import type { ConnectionSnapshot } from '../../protocol-client/index.js'

export { formatRelativeTime }
const INSTALL_CMD_PATTERN = /^(npm|pnpm|yarn|brew|pip|pipx|cargo|curl|npx|uv|go|bun|gh)\s/i

export function resolveDefaultAgentMode(entry: AgentCatalogEntry): 'structured' | 'pty' {
  return entry.supportsStructured ? 'structured' : 'pty'
}

export function canLaunchAgentSelection(
  activeWorkspaceId: string | null,
  selectedEntry: AgentCatalogEntry | null,
  commandOverride: string
): boolean {
  if (!activeWorkspaceId || !selectedEntry) return false
  return selectedEntry.installed || commandOverride.trim().length > 0
}

export function isInstallCommandHint(hint?: string): boolean {
  if (!hint) return false
  return INSTALL_CMD_PATTERN.test(hint.trim())
}

export function formatSessionSubtitle(
  session: Pick<SessionRecord, 'agentKind' | 'agentMode' | 'sessionKind'>,
  status: AgentStatus,
  locale: HarborLocale = 'en'
): string {
  const isTerminal = sessionPurpose(session) === 'terminal'
  if (status === 'exited') {
    return !isTerminal && session.agentKind
      ? t('session.subtitleAgentExited', { agentKind: session.agentKind }, locale)
      : t('session.subtitleTerminalExited', undefined, locale)
  }
  if (!isTerminal && session.agentKind) {
    return t(
      'session.subtitleAgentMode',
      { agentKind: session.agentKind, mode: t('mode.chat', undefined, locale) },
      locale
    )
  }
  if (isTerminal && session.agentKind) {
    return t('session.detectedCli', { name: session.agentKind }, locale)
  }
  return t('session.subtitleTerminal', undefined, locale)
}

/** Group by creation purpose. An agent detected in a shell is transient. */
export function groupSessions(sessions: readonly SessionRecord[]) {
  const groups: Record<'agent' | 'terminal' | 'archived', SessionRecord[]> = {
    agent: [], terminal: [], archived: []
  }
  for (const session of sessions) {
    const kind = sessionPurpose(session)
    groups[session.management === 'archived' ? 'archived' : kind].push(session)
  }
  return groups
}

export function delegationOrigin(
  session: Pick<SessionRecord, 'sessionId' | 'createdByBotId' | 'createdBySessionId' | 'delegatedFrom'>,
  localNodeId?: string
): {
  readonly parentBotId: string
  readonly parentSessionId?: string
  readonly hostId?: string
  readonly hostName?: string
  readonly botName?: string
} | undefined {
  if (session.delegatedFrom) {
    const rawHost = session.delegatedFrom.hostId
    const originHost = !rawHost
      ? resourceHost(session.sessionId)
      : localNodeId && rawHost === localNodeId
        ? ''
        : rawHost
    return {
      parentBotId: hostKey(originHost, session.delegatedFrom.botId),
      parentSessionId: hostKey(originHost, session.delegatedFrom.sessionId),
      ...(rawHost ? { hostId: rawHost } : {}),
      ...(session.delegatedFrom.hostName ? { hostName: session.delegatedFrom.hostName } : {}),
      ...(session.delegatedFrom.botName ? { botName: session.delegatedFrom.botName } : {})
    }
  }
  if (session.createdByBotId) {
    return {
      parentBotId: session.createdByBotId,
      ...(session.createdBySessionId ? { parentSessionId: session.createdBySessionId } : {})
    }
  }
  return undefined
}

export function resolveParentSessionId(
  session: Pick<SessionRecord, 'sessionId' | 'createdByBotId' | 'createdBySessionId' | 'delegatedFrom'>,
  localNodeId?: string
): string | undefined {
  return delegationOrigin(session, localNodeId)?.parentSessionId ?? (session.createdBySessionId || undefined)
}

export function isBotOutboundOrChildWorker(
  session: Pick<
    SessionRecord,
    'sessionId' | 'botId' | 'createdByBotId' | 'createdBySessionId' | 'delegatedFrom'
  >,
  botId: string,
  localNodeId?: string
): boolean {
  const orig = delegationOrigin(session, localNodeId)
  if (session.botId !== botId) {
    return orig?.parentBotId === botId
  }
  if (session.createdBySessionId && (!orig || orig.parentBotId === botId)) {
    return true
  }
  if (orig && orig.parentBotId === botId) {
    return true
  }
  return false
}

export function ownSessionAttentionCount(
  session: Pick<SessionRecord, 'management' | 'pendingApprovalCount' | 'status'>
): number {
  if (session.management === 'archived') return 0
  return session.pendingApprovalCount ?? (session.status === 'waiting_approval' ? 1 : 0)
}

/**
 * Deduplicates parent `execution.pendingApprovalCount` (which already aggregates active child Workers)
 * against the child Worker sessions' own `pendingApprovalCount`, while preserving unrepresented excess
 * (e.g. when a child session is not present in `sessions`) and cross-host 1-hop child approvals.
 */
export function computeTotalAttentionCount(
  sessions: readonly SessionRecord[],
  localNodeId?: string
): number {
  const ownById = new Map<string, number>()
  const childrenOwnByParent = new Map<string, number>()
  let ownTotal = 0

  for (const session of sessions) {
    if (session.management === 'archived') continue
    const own = ownSessionAttentionCount(session)
    ownById.set(session.sessionId, own)
    ownTotal += own
  }

  for (const session of sessions) {
    if (session.management === 'archived') continue
    const own = ownById.get(session.sessionId) ?? 0
    if (own <= 0) continue
    const parentId = session.sideOfSessionId || resolveParentSessionId(session, localNodeId)
    if (parentId && parentId !== session.sessionId) {
      childrenOwnByParent.set(parentId, (childrenOwnByParent.get(parentId) ?? 0) + own)
    }
  }

  let unrepresentedExcess = 0
  for (const session of sessions) {
    if (session.management === 'archived') continue
    const aggregated = sessionAttentionCount(session)
    const own = ownById.get(session.sessionId) ?? 0
    const childrenOwn = childrenOwnByParent.get(session.sessionId) ?? 0
    const excess = aggregated - own - childrenOwn
    if (excess > 0) {
      unrepresentedExcess += excess
    }
  }

  return ownTotal + unrepresentedExcess
}

export const RECONNECT_NOTICE_DELAY_MS = 2_000
export const RECONNECT_INITIAL_DELAY_MS = 1_000
export const RECONNECT_MAX_DELAY_MS = 30_000
export const RECONNECT_BACKGROUND_MAX_DELAY_MS = 60_000
export const RECONNECT_JITTER_RATIO = 0.2
export const RECONNECT_STABLE_RESET_MS = 3_000
export const RECONNECT_TRIGGER_COOLDOWN_MS = 1_000

export function computeReconnectBackoffMs(
  attempt: number,
  random: () => number = Math.random,
  maxDelayMs = RECONNECT_MAX_DELAY_MS
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt))
  const base = Math.min(maxDelayMs, RECONNECT_INITIAL_DELAY_MS * 2 ** safeAttempt)
  const clampedRandom = Math.min(1, Math.max(0, random()))
  const jitterFactor = 1 + (clampedRandom * 2 - 1) * RECONNECT_JITTER_RATIO
  return Math.round(base * jitterFactor)
}

export function isUnrecoverableConnectionError(conn: ConnectionSnapshot): boolean {
  return Boolean(
    conn.needsLaunch ||
      conn.revoked ||
      conn.lanStopped ||
      conn.authFailed ||
      conn.versionMismatch ||
      conn.compatError ||
      conn.state === 'revoked' ||
      conn.state === 'auth_failed'
  )
}

export function deriveBotRailStatus(
  chats: readonly SessionRecord[],
  outboundWorkers: readonly SessionRecord[] = [],
  localNodeId?: string
): { readonly pending: boolean; readonly running: boolean; readonly error: boolean } {
  const activeChats = chats.filter((s) => s.management !== 'archived')
  const activeWorkers = outboundWorkers.filter((s) => s.management !== 'archived')
  const hasWaitingInput =
    activeChats.some(
      (s) =>
        (s.execution?.status ?? s.status) === 'waiting_input' ||
        s.dispatchStatus === 'waiting_input'
    ) ||
    activeWorkers.some(
      (s) =>
        (s.execution?.status ?? s.status) === 'waiting_input' ||
        s.dispatchStatus === 'waiting_input'
    )
  const pending =
    computeTotalAttentionCount([...activeChats, ...activeWorkers], localNodeId) > 0 ||
    hasWaitingInput
  const running =
    activeChats.some((s) => (s.execution?.status ?? s.status) === 'running') ||
    activeWorkers.some((s) => (s.execution?.status ?? s.status) === 'running')
  const error =
    activeChats.some((s) => (s.execution?.status ?? s.status) === 'error') ||
    activeWorkers.some(
      (s) =>
        (s.execution?.status ?? s.status) === 'error' ||
        s.dispatchStatus === 'failed'
    )
  return { pending, running, error }
}

export function formatParentActiveWorkerSummary(
  childWorkers: readonly SessionRecord[],
  translate: TranslatorFn
): { readonly text: string; readonly tone: 'warning' | 'danger' | 'running' } | undefined {
  let approvalCount = 0
  let inputCount = 0
  let failedCount = 0
  let runningCount = 0

  for (const w of childWorkers) {
    if (w.management === 'archived') continue
    const status = w.execution?.status ?? w.status
    const approvals = sessionAttentionCount(w)
    if (approvals > 0) {
      approvalCount += approvals
    } else if (
      status === 'waiting_input' ||
      w.dispatchStatus === 'waiting_input' ||
      w.dispatchStatus === 'uncertain'
    ) {
      inputCount += 1
    } else if (status === 'error') {
      failedCount += 1
    } else if (status === 'running') {
      runningCount += 1
    } else if (w.dispatchStatus === 'failed') {
      failedCount += 1
    } else if (
      w.dispatchStatus === 'running' ||
      w.dispatchStatus === 'pending'
    ) {
      runningCount += 1
    }
  }

  const parts: string[] = []
  if (approvalCount > 0) {
    parts.push(translate('worker.summaryApproval', { count: approvalCount }))
  }
  if (inputCount > 0) {
    parts.push(translate('worker.summaryAttention', { count: inputCount }))
  }
  if (failedCount > 0) {
    parts.push(translate('worker.summaryFailed', { count: failedCount }))
  }
  if (runningCount > 0) {
    parts.push(
      translate(
        runningCount === 1 ? 'worker.parentSubRunning' : 'worker.parentSubRunningPlural',
        { count: runningCount }
      )
    )
  }

  if (parts.length === 0) return undefined
  const tone: 'warning' | 'danger' | 'running' =
    approvalCount > 0 || inputCount > 0 ? 'warning' : failedCount > 0 ? 'danger' : 'running'
  return { text: parts.join(' · '), tone }
}
