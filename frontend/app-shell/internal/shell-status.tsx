import type { AgentStatus } from '@harbor/contracts'
import type { StatusDotTone, TranslatorFn } from '../../design-system/index.js'
import type { ConnectionSnapshot } from '../../protocol-client/index.js'

export function HarborMark({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="16" cy="7.5" r="2.8" fill="var(--accent)" />
      <path d="M16 10.5V25.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
      <path d="M10.5 14.5H21.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
      <path
        d="M7 18.5C7 22.8 11 25.5 16 25.5C21 25.5 25 22.8 25 18.5"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
      />
      <path
        d="M5.5 20L7.2 18L9.2 19.6M26.5 20L24.8 18L22.8 19.6"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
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
