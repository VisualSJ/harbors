import type { AgentStatus, SessionRecord } from '@harbor/contracts'
import type { StatusDotTone, TranslatorFn } from '../../design-system/index.js'

export function sessionAttentionCount(session: SessionRecord) {
  if (session.management === 'archived') return 0
  const status = session.execution?.status ?? session.status
  const approvals = session.execution?.pendingApprovalCount ?? session.pendingApprovalCount ?? (status === 'waiting_approval' ? 1 : 0)
  return approvals + (session.interaction ? 1 : 0)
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
    case 'dormant':
      return { tone: 'waiting', pulse: false }
    case 'error':
      return { tone: 'error', pulse: false }
    case 'exited':
      return { tone: 'muted', pulse: false }
    case 'idle':
    default:
      return { tone: 'idle', pulse: false }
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
    case 'dormant':
      return t('status.dormant')
    case 'error':
      return t('status.error')
    case 'exited':
      return t('status.exited')
    case 'idle':
    default:
      return t('status.idle')
  }
}
