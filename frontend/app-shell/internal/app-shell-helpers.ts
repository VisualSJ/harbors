import type { AgentCatalogEntry, AgentStatus, SessionRecord } from '@harbor/contracts'
import { t, type HarborLocale } from '../../design-system/index.js'

const botStatusPriority: Record<AgentStatus, number> = {
  waiting_approval: 6,
  waiting_input: 5,
  running: 4,
  error: 3,
  idle: 2,
  dormant: 1,
  exited: 0
}

export function botConversationStatus(
  chats: readonly Pick<SessionRecord, 'status' | 'management' | 'pendingApprovalCount'>[]
): AgentStatus {
  let highest: AgentStatus | undefined
  for (const chat of chats) {
    if (chat.management === 'archived') continue
    if ((chat.pendingApprovalCount ?? 0) > 0) return 'waiting_approval'
    if (!highest || botStatusPriority[chat.status] > botStatusPriority[highest]) {
      highest = chat.status
    }
  }
  return highest ?? 'idle'
}

const PREFERRED_AGENT_KINDS: readonly string[] = ['antigravity', 'codex']
const INSTALL_CMD_PATTERN = /^(npm|pnpm|yarn|brew|pip|pipx|cargo|curl|npx|uv|go|bun|gh)\s/i

export function pickDefaultCatalogEntry(
  catalog: readonly AgentCatalogEntry[],
  picked?: AgentCatalogEntry['kind']
): AgentCatalogEntry | null {
  if (catalog.length === 0) return null
  const selected = picked && catalog.find(entry => entry.kind === picked)
  if (selected) return selected

  for (const preferred of PREFERRED_AGENT_KINDS) {
    const match = catalog.find(
      (entry) => entry.kind === preferred && entry.installed && entry.supportsStructured
    )
    if (match) return match
  }

  const installedStructured = catalog.find(
    (entry) => entry.installed && entry.supportsStructured
  )
  if (installedStructured) return installedStructured

  const firstInstalled = catalog.find((entry) => entry.installed)
  if (firstInstalled) return firstInstalled

  const firstStructured = catalog.find((entry) => entry.supportsStructured)
  if (firstStructured) return firstStructured

  return catalog[0] ?? null
}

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
  session: Pick<SessionRecord, 'agentKind' | 'agentMode'>,
  status: AgentStatus,
  locale: HarborLocale = 'en'
): string {
  if (status === 'exited') {
    return session.agentKind
      ? t('session.subtitleAgentExited', { agentKind: session.agentKind }, locale)
      : t('session.subtitleTerminalExited', undefined, locale)
  }
  if (status === 'dormant' && session.agentKind) {
    return t('session.subtitleAgentDormant', { agentKind: session.agentKind }, locale)
  }
  if (session.agentKind) {
    const modeLabel =
      session.agentMode === 'structured'
        ? t('mode.chat', undefined, locale)
        : t('mode.terminal', undefined, locale)
    return t('session.subtitleAgentMode', { agentKind: session.agentKind, mode: modeLabel }, locale)
  }
  return t('session.subtitleTerminal', undefined, locale)
}

/** Group by creation purpose. An agent detected in a shell is transient. */
export function groupSessions(sessions: readonly SessionRecord[]) {
  const groups: Record<'agent' | 'terminal' | 'archived', SessionRecord[]> = {
    agent: [], terminal: [], archived: []
  }
  for (const session of sessions) {
    const kind = session.sessionKind ?? (session.agentMode === 'structured' ? 'agent' : 'terminal')
    groups[session.management === 'archived' ? 'archived' : kind].push(session)
  }
  return groups
}
