import type { AgentStatus } from '@harbor/contracts'
import type { BadgeVariant, StatusDotTone, TranslatorFn } from '../../design-system/index.js'

export function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

export function formatApprovalPreview(detail: unknown): string {
  if (detail === undefined || detail === null) return ''
  if (typeof detail === 'string') return detail
  if (typeof detail === 'object' && !Array.isArray(detail)) {
    const rec = detail as Record<string, unknown>
    const cmd = rec.command ?? rec.cmd
    if (typeof cmd === 'string' && cmd.trim().length > 0 && Object.keys(rec).length === 1) {
      return cmd.trim()
    }
  }
  return formatJson(detail)
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

export function hasTurnSubstantiveProgress(turn: {
  readonly tools: readonly unknown[]
  readonly messages: readonly { readonly role: string; readonly text: string }[]
}): boolean {
  return (
    turn.tools.length > 0 ||
    turn.messages.some((m) => m.role === 'assistant' && m.text.trim().length > 0)
  )
}

export function resolveFallbackStatusErrorReason(
  status: AgentStatus,
  statusReason: string | undefined | null,
  turns: readonly { readonly status: string; readonly errorMessage?: string }[]
): string | null {
  if (status !== 'error') return null
  const trimmedReason = statusReason?.trim()
  if (!trimmedReason) return null
  const lastTurn = turns.at(-1)
  if (lastTurn?.status === 'failed' && lastTurn.errorMessage?.trim()) {
    const turnErr = lastTurn.errorMessage.trim()
    if (
      turnErr === trimmedReason ||
      turnErr.includes(trimmedReason) ||
      trimmedReason.includes(turnErr)
    ) {
      return null
    }
  }
  return trimmedReason
}

export function mapStatus(
  status: AgentStatus,
  t: TranslatorFn
): {
  readonly tone: StatusDotTone
  readonly badge: BadgeVariant
  readonly pulse: boolean
  readonly label: string
} {
  switch (status) {
    case 'running':
      return { tone: 'running', badge: 'success', pulse: true, label: t('status.running') }
    case 'waiting_approval':
      return { tone: 'warning', badge: 'warning', pulse: true, label: t('status.waitingApproval') }
    case 'waiting_input':
      return { tone: 'warning', badge: 'warning', pulse: true, label: t('status.waitingInput') }
    case 'error':
      return { tone: 'error', badge: 'danger', pulse: false, label: t('status.error') }
    case 'dormant':
      return { tone: 'muted', badge: 'neutral', pulse: false, label: t('status.idle') }
    case 'exited':
      return { tone: 'muted', badge: 'neutral', pulse: false, label: t('status.exited') }
    case 'idle':
    default:
      return { tone: 'idle', badge: 'success', pulse: false, label: t('status.idle') }
  }
}

export function SparkIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2v2.1M8 11.7v2.1M2.2 8h2.1M11.7 8h2.1" />
      <circle cx="8" cy="8" r="2.2" />
    </svg>
  )
}

export function ArrowDownIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3.25v9.5" />
      <path d="m4.25 9 3.75 3.75L11.75 9" />
    </svg>
  )
}

export function ArrowUpIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 12.75v-9.5" />
      <path d="M4.25 7 8 3.25 11.75 7" />
    </svg>
  )
}

export function StopSquareIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="2" width="8" height="8" rx="1.5" />
    </svg>
  )
}

export function ShieldIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 1.75 13.25 4v3.8c0 3.2-2.2 5.45-5.25 6.45-3.05-1-5.25-3.25-5.25-6.45V4L8 1.75Z" />
      <path d="M8 5.75v3" />
      <circle cx="8" cy="10.75" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function ChevronIcon({ open }: { readonly open: boolean }) {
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

export function questionMode(status: AgentStatus, canSend: boolean, canInterrupt: boolean) {
  if (status === 'waiting_input' && canSend) return 'sync'
  if (status === 'running' && canInterrupt) return 'async'
  return undefined
}
