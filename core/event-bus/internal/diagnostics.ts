import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createTrace, DiagnosticBuffer, type Result, type ServerEvent, type TraceContext
} from '@harbor/contracts'

type Entry = Parameters<DiagnosticBuffer['record']>[0]
type Draft = Omit<Entry, 'trace'> & { readonly trace?: TraceContext }

/** One instance per daemon, shared only through the composition root. */
export class RuntimeDiagnostics {
  private readonly contexts = new AsyncLocalStorage<TraceContext>()
  private readonly entries = new DiagnosticBuffer(1000)

  current() {
    return this.contexts.getStore()
  }

  run<T>(trace: TraceContext, action: () => T): T {
    return this.contexts.run(trace, action)
  }

  atAdapter<T>(
    ids: Pick<Draft, 'name' | 'sessionId' | 'workspaceId' | 'approvalId' | 'seq' | 'turnId'>,
    action: (trace: TraceContext) => Promise<Result<T>>
  ): Promise<Result<T>> {
    const trace = createTrace(this.current())
    return this.run(trace, async () => {
      const started = performance.now()
      this.record({ ...ids, source: 'service', target: 'adapter', phase: 'request' })
      let result: Result<T> | undefined
      try {
        result = await action(trace)
        return result
      } finally {
        this.record({
          ...ids, source: 'adapter', target: 'service', durationMs: performance.now() - started,
          ...(result?.ok ? { phase: 'completed', outcome: 'ok' } : {
            phase: 'failed', code: result?.error.code ?? 'INTERNAL',
            outcome: !result || result.error.code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'error'
          })
        })
      }
    })
  }

  record(draft: Draft): void {
    try {
      this.entries.record({ ...draft, trace: draft.trace ?? this.current() ?? createTrace() })
    } catch {
      // Recording is never part of the transaction, retry path or error channel.
    }
  }

  read(query: { after?: number; limit?: number }) {
    return this.entries.read(query)
  }

  dispose(): void {
    this.contexts.disable()
  }
}

/** Project only whitelisted identifiers. Never serialize an event for diagnostics. */
export function eventMetadata(event: ServerEvent) {
  switch (event.kind) {
    case 'agent': {
      const { sessionId, workspaceId, seq, event: data } = event.payload
      return {
        name: data.type, sessionId, workspaceId, seq,
        turnId: 'turnId' in data ? data.turnId : undefined,
        approvalId: 'requestId' in data ? data.requestId : undefined
      }
    }
    case 'agent.historyGap':
      return { name: event.kind, sessionId: event.payload.sessionId, seq: event.payload.seq }
    case 'session': {
      const session = 'session' in event.payload ? event.payload.session : event.payload
      return {
        name: event.payload.type, sessionId: session.sessionId,
        workspaceId: 'workspaceId' in session ? session.workspaceId : undefined
      }
    }
    case 'workspace':
      return {
        name: event.payload.type,
        workspaceId: ('workspace' in event.payload ? event.payload.workspace : event.payload).workspaceId
      }
    case 'terminal':
      return { name: event.payload.type, sessionId: event.payload.sessionId }
    case 'queue':
      return { name: event.payload.type, sessionId: event.payload.sessionId }
    default:
      return { name: event.payload.type }
  }
}
