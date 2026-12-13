import type { AgentStatus } from '@harbor/contracts'
import type { StatusDotTone, TranslatorFn } from '../../design-system/index.js'
import type { ConnectionSnapshot } from '../../protocol-client/index.js'

export function HarborMark() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="1.5" />
      <path d="M8 5v8.5" />
      <path d="M4.5 7.5h7" />
      <path d="M3 10.5c0 2.2 2.2 3.2 5 3.2s5-1 5-3.2" />
    </svg>
  )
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

export function connectionTone(
  state: ConnectionSnapshot['state'],
  t: TranslatorFn
): {
  readonly tone: StatusDotTone
  readonly pulse: boolean
  readonly label: string
} {
  switch (state) {
    case 'connected':
      return { tone: 'idle', pulse: false, label: t('conn.connected') }
    case 'connecting':
    case 'authenticating':
      return { tone: 'running', pulse: true, label: t('conn.connecting') }
    case 'error':
      return { tone: 'error', pulse: false, label: t('conn.error') }
    case 'disconnected':
    default:
      return { tone: 'muted', pulse: false, label: t('conn.disconnected') }
  }
}
