import {
  createTrace, DiagnosticBuffer, type ServerEvent, type TraceContext
} from '@harbor/contracts'

export const clientDiagnostics = new DiagnosticBuffer(1000)
type Entry = Parameters<DiagnosticBuffer['record']>[0]

// Diagnostics must never become a condition for sending a request or applying
// a business event. Only pass correlation keys, never payloads or error text.
export function clientTrace(parent?: TraceContext): TraceContext | undefined {
  try { return createTrace(parent) } catch { return undefined }
}

export function recordClientDiagnostic(entry: Omit<Entry, 'trace'> & { trace?: TraceContext }): void {
  try {
    clientDiagnostics.record({ ...entry, trace: entry.trace ?? createTrace() })
  } catch {
    // Ignore a failing observer.
  }
}

export function recordDelivery(event: ServerEvent) {
  try {
    const agent = event.kind === 'agent' ? event.payload : undefined
    const body = agent?.event
    const name = 'type' in event.payload ? event.payload.type : body?.type ?? event.kind
    if (!name) return
    recordClientDiagnostic({
      source: 'server', target: 'client', name, trace: event.trace,
      phase: name === 'message.delta' ? 'stream' : 'received',
      sessionId: 'sessionId' in event.payload ? event.payload.sessionId :
        'session' in event.payload ? event.payload.session.sessionId : undefined,
      workspaceId: 'workspaceId' in event.payload ? event.payload.workspaceId :
        'workspace' in event.payload ? event.payload.workspace.workspaceId : undefined,
      seq: 'seq' in event.payload ? event.payload.seq : undefined,
      approvalId: body && 'requestId' in body ? body.requestId : undefined,
      turnId: body && 'turnId' in body ? body.turnId : undefined
    })
  } catch {
    // A malformed event cannot prevent delivery of the next frame.
  }
}

export function notify<T>(listener: (value: T) => void, value: T, name: string, trace?: TraceContext) {
  const failed = () => recordClientDiagnostic({
    source: 'client', target: 'observer', phase: 'failed', name, outcome: 'error', trace
  })
  try {
    const result: unknown = listener(value)
    if (result && typeof result === 'object' && 'then' in result) void Promise.resolve(result).catch(failed)
  } catch {
    failed()
  }
}
