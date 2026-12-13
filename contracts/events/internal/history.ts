import type { SessionId } from '../../primitives/index.js'
import type { AgentConfigOption, AgentEventEnvelope } from './agent-events.js'

export interface AgentHistoryQuery {
  readonly beforeSeq?: number
  readonly afterSeq?: number
  readonly throughSeq?: number
  readonly limit?: number
  readonly maxBytes?: number
}

export interface AgentHistoryGap {
  readonly fromSeq: number
  readonly toSeq: number
  readonly reason: 'missing' | 'invalid' | 'oversized'
}

export interface AgentHistoryPage {
  readonly sessionId: SessionId
  readonly throughSeq: number
  readonly fromSeq: number
  readonly toSeq: number
  readonly events: readonly AgentEventEnvelope[]
  readonly gaps: readonly AgentHistoryGap[]
  readonly hasOlder: boolean
  readonly hasNewer: boolean
  readonly partialStart: boolean
  readonly partialEnd: boolean
  /** Authoritative runtime snapshot. Historical requests alone never grant approval rights. */
  readonly pendingApprovals?: readonly AgentEventEnvelope[]
  readonly configOptions?: readonly AgentConfigOption[]
}
