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
    case 'reconnecting':
      return { tone: 'warning', pulse: true, label: t('conn.reconnecting') }
    case 'host_offline':
      return { tone: 'warning', pulse: false, label: t('conn.hostOffline') }
    case 'revoked':
      return { tone: 'error', pulse: false, label: t('conn.revoked') }
    case 'auth_failed':
      return { tone: 'error', pulse: false, label: t('conn.authFailed') }
    case 'unknown':
      return { tone: 'muted', pulse: false, label: t('conn.unknown') }
    case 'error':
      return { tone: 'error', pulse: false, label: t('conn.error') }
    case 'disconnected':
    default:
      return { tone: 'muted', pulse: false, label: t('conn.disconnected') }
  }
}
