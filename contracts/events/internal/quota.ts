import type { AgentKind } from '../../primitives/index.js'

export type AgentQuotaSource = 'active' | 'passive'

export type AgentQuotaMode = 'active' | 'passive' | 'both'

export type AgentQuotaStatus =
  | 'available'
  | 'awaiting_turn'
  | 'unauthenticated'
  | 'not_applicable'
  | 'unavailable'
  | 'unsupported'

export type AgentQuotaWindowState = 'ok' | 'warning' | 'exhausted'

export interface AgentQuotaWindow {
  /** Stable key for deduplication and incremental merging (e.g. 'gemini-5h', 'codex:primary', 'five_hour'). */
  readonly id: string
  /** Concise human-readable window title (e.g. '5h', 'Weekly'). */
  readonly label: string
  /** Optional grouping title (e.g. model group name or rate-limit bucket name). */
  readonly group?: string
  /** Remaining percentage in [0, 100]. Optional when upstream omits numeric utilization. */
  readonly remainingPercent?: number
  /** Used percentage in [0, 100]. Optional when upstream omits numeric utilization. */
  readonly usedPercent?: number
  /** Window duration in minutes (e.g. 300 for 5h, 10080 for 7d). */
  readonly windowMinutes?: number
  /** Reset timestamp in Unix milliseconds. */
  readonly resetsAtMs?: number
  /** Normalized severity state derived by the adapter. */
  readonly state: AgentQuotaWindowState
  /** Optional sanitized supplementary note (never credentials/account IDs/emails). */
  readonly detail?: string
}

export interface AgentQuotaCredit {
  readonly label: string
  readonly unlimited?: boolean
  readonly balanceText?: string
}

export interface AgentQuotaSnapshot {
  readonly agentKind: AgentKind
  readonly displayName?: string
  readonly source: AgentQuotaSource
  readonly supportsActiveRefresh: boolean
  readonly status: AgentQuotaStatus
  /** Optional non-sensitive tier label (e.g. 'Pro', 'Max'). Never accountId or email. */
  readonly planLabel?: string
  readonly windows: readonly AgentQuotaWindow[]
  readonly credits?: readonly AgentQuotaCredit[]
  readonly updatedAtMs: number
  readonly stale?: boolean
  readonly reason?: string
}

export interface AgentQuotaEvent {
  readonly type: 'quota.updated'
  readonly snapshot: AgentQuotaSnapshot
  /** Populated when relayed from a paired remote host node. Empty/omitted means local host. */
  readonly hostId?: string
}
