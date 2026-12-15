import { randomUUID } from 'node:crypto'
import { CLIENT_CAPABILITIES, type AgentModelOptions, type NodeOperation } from '@harbor/contracts'
import type { DispatcherConnection, DispatcherTransportHandler } from '../../rpc-dispatcher/index.js'

// One dispatcher connection per paired link and originating browser. The node
// protocol allow-list excludes management, credentials, plugins and node routing.
export function openNodeWorkbench(
  handler: DispatcherTransportHandler,
  nodeId: string,
  send: (data: unknown) => void,
  models: () => Promise<AgentModelOptions[]>
) {
  const conn: DispatcherConnection = {
    id: 'peer-' + nodeId.slice(0, 12) + '-' + randomUUID(),
    transport: 'ws',
    clientKind: 'frontend',
    capabilities: CLIENT_CAPABILITIES,
    sendFrame: () => false,
    sendEvent(event) {
      if (['agent', 'agent.historyGap', 'terminal'].includes(event.kind)) send(event)
      return true
    },
    sendPtyData(sessionId, seq, fgPgid, data) {
      send({ kind: 'pty', sessionId, seq, fgPgid, data: Buffer.from(data).toString('base64') })
      return true
    },
    close: () => handler.onDisconnect(conn)
  }
  handler.onConnect(conn)
  return {
    close: conn.close,
    async call({ method, params = {} }: Extract<NodeOperation, { op: 'workbench' }>) {
      if (method === 'agent.models') return { result: await models() }
      if (method.startsWith('pty.')) {
        const { sessionId, data, action, expectedFgPgid } = params
        if (typeof sessionId !== 'string') throw Error()
        if (method === 'pty.flow' && (action === 'pause' || action === 'resume'))
          handler.onPtyFlow(conn, sessionId, action)
        else if (typeof data === 'string') {
          const bytes = Buffer.from(data, 'base64')
          if (method === 'pty.write') handler.onPtyWrite(conn, sessionId, bytes)
          else if (method === 'pty.fencedWrite' && typeof expectedFgPgid === 'number')
            handler.onPtyFencedWrite(conn, sessionId, expectedFgPgid, bytes)
          else throw Error()
        } else throw Error()
        return { result: true }
      }
      if (method === 'agent.sendTurn' && params.attachments) throw Error()
      return handler.onRpcRequest(conn, { id: randomUUID(), method, params })
    }
  }
}
