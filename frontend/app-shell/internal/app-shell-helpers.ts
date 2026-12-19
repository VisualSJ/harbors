import { sessionPurpose } from '../../agent-ui/index.js'
import { hostKey, resourceHost, type AgentCatalogEntry, type AgentStatus, type SessionRecord } from '@harbor/contracts'
import { t, type HarborLocale } from '../../design-system/index.js'

export { pickDefaultCatalogEntry } from '../../agent-ui/index.js'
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

export function formatRelativeTime(
  timestampMs: number,
  nowMs = Date.now(),
  locale: HarborLocale = 'en'
): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 60) return t('time.now', undefined, locale)
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('time.minutes', { count: diffMin }, locale)
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return t('time.hours', { count: diffHr }, locale)
  const diffDay = Math.floor(diffHr / 24)
  return t('time.days', { count: diffDay }, locale)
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
