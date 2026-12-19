import type { TraceContext } from '../../primitives/index.js'
import { RPC_METHOD } from './rpc-schema.js'

const sources = ['workbench', 'plugin', 'panel', 'client', 'server', 'service', 'adapter',
  'cli', 'device', 'state', 'transport', 'observer'] as const
const phases = ['request', 'received', 'dispatched', 'committed', 'sent', 'applied', 'completed',
  'failed', 'dropped', 'stream'] as const
const outcomes = ['ok', 'error', 'unknown', 'cancelled'] as const
const codes = new Set(['INVALID_ARGUMENT', 'UNAUTHORIZED', 'NOT_FOUND', 'CONFLICT', 'BOT_MEMORY_CONFLICT', 'FENCE_MISMATCH',
  'UNSAFE_PATH', 'BACKPRESSURE', 'TIMEOUT', 'UNAVAILABLE', 'INTERNAL', 'OUTCOME_UNKNOWN', 'CANCELLED'])
const streams = new Set(['message.delta', 'pty.data', 'pty.write', 'pty.fencedWrite', 'pty.flow', 'terminal.resize'])
const names = new Set<string>([
  ...Object.values(RPC_METHOD), ...streams, 'settings.open', 'settings.changed', 'diff.open', 'diff.opened', 'event.listener', 'event.reporter', 'event', 'workbench.request',
  'agent.detected', 'agent.exited', 'agent.historyGap', 'agent.session_bound', 'session.status',
  'session.created', 'session.updated', 'session.archived', 'session.restored', 'session.removed',
  'session.exited', 'workspace.created', 'workspace.updated', 'workspace.removed', 'bot.created', 'bot.updated', 'bot.removed',
  'approval.requested', 'approval.resolved', 'turn.started', 'turn.finished', 'tool.started',
  'tool.finished', 'config.updated', 'commands.updated', 'opened', 'activated', 'visibilityChanged', 'closed', 'layout.changed',
  'plugin.activate', 'plugin.deactivate', 'panel.load', 'panel.dispose', 'panel.render', 'connection'
])
export interface DiagnosticInput {
  readonly trace: TraceContext
  readonly source: typeof sources[number]
  readonly target: typeof sources[number]
  readonly phase: typeof phases[number]
  readonly name: string
  readonly rpcId?: string
  readonly pluginId?: string
  readonly instanceId?: string
  readonly connectionId?: string
  readonly sessionId?: string
  readonly workspaceId?: string
  readonly turnId?: string
  readonly approvalId?: string
  readonly seq?: number
  readonly durationMs?: number
  readonly code?: string
  readonly outcome?: typeof outcomes[number]
  readonly count?: number
}

export interface DiagnosticRecord extends DiagnosticInput {
  readonly cursor: number
  readonly bucket?: number
  readonly timestampMs: number
  readonly count: number
}
export interface DiagnosticPage {
  readonly records: readonly DiagnosticRecord[]
  readonly cursor: number
  readonly dropped: number
  readonly hasMore: boolean
}
export interface DiagnosticsSnapshot extends DiagnosticPage {
  readonly runtime: { readonly connections: number; readonly sessions: number; readonly subscriptions: number }
}

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
// External providers choose their own turn and request IDs. Retain a correlation
// label for these opaque strings, never their original spelling or an object.
function label(value?: string) {
  if (typeof value !== 'string' || !value || value.length > 1024) return undefined
  if (uuid.test(value)) return value
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
  return '#' + (hash >>> 0).toString(16).padStart(8, '0')
}
function number(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export class DiagnosticBuffer {
  private readonly rows = new Map<number, DiagnosticRecord>()
  private readonly buckets = new Map<string, number>()
  private cursor = 0
  private dropped = 0
  private readonly capacity: number

  constructor(capacity = 1000) {
    this.capacity = Number.isSafeInteger(capacity) ? Math.max(1, Math.min(10000, capacity)) : 1000
  }

  record(input: DiagnosticInput): void {
    try {
      const { source, target, phase, name, trace } = input
      if (name === RPC_METHOD.DIAGNOSTICS_READ || name === 'hello' || name.startsWith('lan.')) return
      if (!sources.includes(source) || !sources.includes(target) || !phases.includes(phase) ||
          !names.has(name) || typeof trace.traceId !== 'string' || typeof trace.spanId !== 'string' ||
          !uuid.test(trace.traceId) || !uuid.test(trace.spanId)) return
      const timestampMs = Date.now()
      const sessionId = label(input.sessionId)
      const connectionId = label(input.connectionId)
      const stream = streams.has(name) && phase !== 'failed' && input.outcome !== 'error'
      const key = stream ? [name, sessionId, connectionId, source, target, phase].join('/') : undefined
      const last = key && this.rows.get(this.buckets.get(key) ?? -1)
      let count = number(input.count) || 1
      let bucket = key ? this.cursor + 1 : undefined
      if (last && timestampMs - last.timestampMs < 1000) {
        bucket = last.bucket
        this.rows.delete(last.cursor)
        count += last.count
      }
      const row: DiagnosticRecord = Object.freeze({
        trace: Object.freeze({
          traceId: trace.traceId, spanId: trace.spanId,
          parentSpanId: typeof trace.parentSpanId === 'string' && uuid.test(trace.parentSpanId)
            ? trace.parentSpanId : undefined
        }),
        cursor: ++this.cursor, bucket, timestampMs, name, source, target, phase, count,
        rpcId: label(input.rpcId), sessionId, workspaceId: label(input.workspaceId),
        connectionId, instanceId: label(input.instanceId),
        pluginId: typeof input.pluginId === 'string' && /^harbor\.(chat|diff|terminal|developer)$/.test(input.pluginId)
          ? input.pluginId : label(input.pluginId),
        turnId: label(input.turnId), approvalId: label(input.approvalId), seq: number(input.seq),
        durationMs: number(input.durationMs),
        code: input.code && codes.has(input.code) ? input.code : undefined,
        outcome: input.outcome && outcomes.includes(input.outcome) ? input.outcome : undefined
      })
      this.rows.set(row.cursor, row)
      if (key) this.buckets.set(key, row.cursor)
      if (this.rows.size > this.capacity) {
        this.rows.delete(this.rows.keys().next().value!)
        this.dropped++
      }
      if (this.buckets.size > this.capacity) this.buckets.delete(this.buckets.keys().next().value!)
    } catch { this.dropped++ }
  }

  reset() {
    this.rows.clear()
    this.buckets.clear()
    this.dropped = 0
    this.cursor = 0
  }

  read({ after = 0, limit = 200 }: { after?: number; limit?: number } = {}): DiagnosticPage {
    const records: DiagnosticRecord[] = []
    const bound = Number.isSafeInteger(limit) ? Math.min(500, Math.max(1, limit)) : 200
    // A new daemon or client starts its cursor at zero.
    const start = after > this.cursor ? 0 : after
    for (const row of this.rows.values()) {
      if (row.cursor <= start) continue
      records.push(row)
      if (records.length === bound) break
    }
    const cursor = records.at(-1)?.cursor ?? this.cursor
    return { records, cursor, dropped: this.dropped, hasMore: cursor < this.cursor }
  }
}
