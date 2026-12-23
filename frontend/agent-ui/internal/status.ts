import type { AgentStatus, SessionRecord } from '@harbor/contracts'
import type { StatusDotTone, TranslatorFn } from '../../design-system/index.js'

export function sessionAttentionCount(session: SessionRecord) {
  if (session.management === 'archived') return 0
  const status = session.execution?.status ?? session.status
  return session.execution?.pendingApprovalCount ?? session.pendingApprovalCount ?? (status === 'waiting_approval' ? 1 : 0)
}

// A shell can detect a CLI transiently. Keep its creation purpose stable.
export function sessionPurpose(session: Pick<SessionRecord, 'sessionKind' | 'agentMode'>) {
  return session.sessionKind ?? (session.agentMode === 'structured' ? 'agent' : 'terminal')
}

export function agentStatusIndicator(status: AgentStatus): {
  readonly tone: StatusDotTone
  readonly pulse: boolean
} {
  switch (status) {
    case 'running':
      return { tone: 'running', pulse: true }
    case 'waiting_approval':
      return { tone: 'warning', pulse: true }
    case 'waiting_input':
      return { tone: 'waiting', pulse: false }
    case 'error':
      return { tone: 'error', pulse: false }
    case 'exited':
      return { tone: 'muted', pulse: false }
    case 'dormant':
    case 'idle':
    default:
      return { tone: 'idle', pulse: false }
  }
}

export function formatAgentShortLabel(agentKind?: string | null): string | undefined {
  const raw = agentKind?.trim()
  if (!raw) return undefined
  switch (raw.toLowerCase()) {
    case 'antigravity':
    case 'agy':
      return 'AGY'
    case 'codex':
      return 'Codex'
    case 'claude':
    case 'claude-code':
      return 'Claude'
    case 'acp':
      return 'ACP'
    case 'generic':
      return 'CLI'
    default:
      return raw === raw.toLowerCase() ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw
  }
}

export function agentStatusLabel(status: AgentStatus, t: TranslatorFn): string {
  switch (status) {
    case 'running':
      return t('status.running')
    case 'waiting_approval':
      return t('status.waitingApproval')
    case 'waiting_input':
      return t('status.waitingInput')
    case 'error':
      return t('status.error')
    case 'exited':
      return t('status.exited')
    case 'dormant':
    case 'idle':
    default:
      return t('status.idle')
  }
}
