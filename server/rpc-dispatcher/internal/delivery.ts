import type { ServerEvent } from '@harbor/contracts'
import { eventMetadata, type RuntimeDiagnostics } from '@harbor/core'
import { remoteView } from './management-view.js'
import { localAdmin, endpoint, type Peer } from './requests.js'

interface Destination extends Peer {
  sendEvent(event: ServerEvent): boolean
  close?(reason?: string): void
}

function disconnect(conn: Destination) {
  try {
    const closing: unknown = conn.close?.('delivery failed')
    if (closing !== undefined) void Promise.resolve(closing).catch(() => {})
  } catch {
    // A failing peer is independent from the other recipients.
  }
}

// Only a successful local enqueue is known here. This is not an acknowledgement
// that the receiving client has applied the corresponding domain change.
function enqueue(action: () => boolean, done: (ok: boolean) => void) {
  try {
    const queued: unknown = action()
    if (typeof queued === 'boolean') return done(queued)
    void Promise.resolve(queued).then(ok => done(ok === true), () => done(false))
  } catch {
    done(false)
  }
}

export function createDelivery(diagnostics: Readonly<RuntimeDiagnostics>) {
  function send(conn: Destination, event: ServerEvent, oversized = false) {
    const trace = event.trace ?? diagnostics.current()
    const metadata = { ...eventMetadata(event), trace, connectionId: conn.id, source: 'server' as const, target: endpoint(conn) }
    const done = (queued: boolean) => {
      if (queued) {
        diagnostics.record({ ...metadata, phase: metadata.name === 'message.delta' ? 'stream' : 'sent' })
        return
      }
      diagnostics.record({ ...metadata, phase: 'dropped', code: oversized ? 'BACKPRESSURE' : 'UNAVAILABLE', outcome: 'error' })
      if (event.kind === 'agent') {
        const { sessionId, seq } = event.payload
        // A small gap can repair a skipped message without dropping the socket.
        send(conn, { kind: 'agent.historyGap', trace, payload: { sessionId, seq } })
      } else {
        disconnect(conn)
      }
    }
    if (oversized) return done(false)
    const outgoing = (event.kind === 'hub' || event.kind === 'node') && !localAdmin(conn)
      ? remoteView(event) as ServerEvent : event
    enqueue(() => conn.sendEvent(outgoing), done)
  }
  return {
    send,
    pty(conn: Destination, sessionId: string, seq: number, action: () => boolean) {
      enqueue(action, queued => {
        diagnostics.record({
          name: 'pty.data', sessionId, seq, connectionId: conn.id, source: 'server', target: endpoint(conn),
          ...(queued ? { phase: 'stream' } : { phase: 'dropped', outcome: 'error', code: 'UNAVAILABLE' })
        })
        if (!queued) disconnect(conn)
      })
    }
  }
}
