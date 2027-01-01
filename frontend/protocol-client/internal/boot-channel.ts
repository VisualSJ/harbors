import { foreground, onWake } from './retry.js'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  FRAME_KIND,
  FrameDecoder,
  OFFICIAL_HUB_NAME,
  encodeJsonFrame,
  officialBrowserOrigin,
  validateHelloResult,
  relayHostNodeId
} from '@harbor/contracts'
import {
  createHubE2eeSocket,
  hubBrowserAccess,
  resolveHubEndpointConfig,
  type SocketLike
} from './hub-e2ee.js'

export const capability = 'host-workbench-v1'
export function frame(kind: typeof FRAME_KIND.CTRL_RPC_REQ | typeof FRAME_KIND.CTRL_RPC_RES, value: unknown) {
  const result = encodeJsonFrame(kind, value)
  if (!result.ok) throw Error('Frame')
  return result.value
}

export async function authenticate(onPair: (code: string) => void, deadline = Infinity) {
  // Only a freshly opened invitation may submit a pairing request. A cached
  // ticket after a network failure authorizes a status check only.
  const freshPair = location.hash.includes('pair=')
  const id = relayHostNodeId(location.hostname, OFFICIAL_HUB_NAME)
  const endpoint = resolveHubEndpointConfig()
  if (
    !id ||
    location.origin !== officialBrowserOrigin(id) ||
    endpoint.targetNodeId !== id ||
    endpoint.hubWsUrl !== 'wss://' + location.host + '/ws'
  )
    throw Error('target')
  let access = await hubBrowserAccess(
    freshPair && endpoint.mode === 'pair' ? 'request' : 'status',
    'Browser-' + crypto.randomUUID().slice(0, 8),
    ...Number.isFinite(deadline) ? [{ deadline }] as const : [] as const
  )
  while (access.state === 'pending') {
    if (access.code) onPair(access.code)
    await new Promise((resolve) => setTimeout(resolve, 800))
    if (!foreground()) await new Promise<void>(resolve => {
      const stop = onWake(() => { stop(); resolve() })
    })
    access = await hubBrowserAccess('status', undefined, { deadline })
    if (access.state === 'expired') throw Error('interrupted')
  }
  if (access.state !== 'authorized') {
    if (access.revoked || access.state === 'denied' || access.state === 'expired') throw Error('access')
    if (access.ambiguousAdmission) throw Error('admission')
    throw Error(access.hostOffline ? 'offline' : 'access')
  }
  return { id, socket: createHubE2eeSocket({ deadline }) }
}

export function session(socket: SocketLike, destroyed: (code?: number) => void) {
  let closed = false
  let serial = 0
  let receive: ((bytes: Uint8Array) => void) | undefined
  let pending: { id: string; finish(value?: unknown): void } | undefined
  function close(code?: number) {
    if (closed) return
    closed = true
    pending?.finish()
    socket.close()
    destroyed(code)
  }
  socket.onclose = (event) => close(event.code)
  // The close event carries the transport vs policy distinction.
  socket.onerror = null
  socket.onmessage = ({ data }) => {
    if (closed) return
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer)
    if (receive && !pending) return receive(bytes)
    const decoded = new FrameDecoder().push(bytes)
    if (!decoded.ok) return close()
    let offset = 0
    for (const f of decoded.value) {
      const raw = bytes.slice(offset, (offset += 5 + f.payload.length))
      if (f.kind !== FRAME_KIND.CTRL_RPC_RES || !pending) {
        receive?.(raw)
        continue
      }
      try {
        const reply = JSON.parse(new TextDecoder().decode(f.payload))
        if (reply.id === pending.id) pending.finish(reply.result)
        else receive?.(raw)
      } catch {
        close()
      }
    }
  }
  function request(method: string, params: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      if (pending || closed || (receive && method !== 'agent.subscribe' && method !== 'node.call')) return reject(Error('session'))
      const id = 'boot-' + ++serial
      const timer = setTimeout(() => pending?.finish(), 15000)
      pending = {
        id,
        finish(value) {
          clearTimeout(timer)
          pending = undefined
          if (value === undefined) reject(Error('transfer'))
          else resolve(value)
        }
      }
      try {
        socket.send(frame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params }))
      } catch {
        pending.finish()
      }
    })
  }
  return {
    close,
    async hello() {
      if (socket.readyState !== 1)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('offline')), 12000)
          socket.onopen = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      const capabilities = socket.negotiated?.capabilities
      if (!capabilities?.includes(capability)) throw Error('legacy')
      const result = (await request('hello', {
        token: 'e2ee',
        clientKind: 'frontend',
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities
      })) as {
        authenticated: boolean
        capabilities: string[]
        approvedAtMs: number
        expiresAtMs: number
        deviceId: string
        bootId?: unknown
      }
      // Validate the grant and negotiation independently. The bootstrap checks
      // the original bootId after expiry and before any resource or draft access.
      const checked = validateHelloResult({ ...result, bootId: undefined }, COMPAT_PROTOCOL_VERSION, capabilities)
      if (
        !checked.ok ||
        checked.value.wireVersion !== socket.negotiated?.wireVersion ||
        !result.authenticated ||
        !socket.authenticatedDeviceId ||
        result.deviceId !== socket.authenticatedDeviceId ||
        !result.capabilities.includes(capability)
      )
        throw Error('access')
      return result
    },
    async approvals(sessionId: string, nodeId?: string) {
      const params = { sessionId, paged: true, limit: 1 }
      if (!nodeId) return request('agent.subscribe', params)
      const reply = await request('node.call', {
        nodeId, input: { op: 'workbench', method: 'agent.subscribe', params }
      }) as { result?: unknown; error?: unknown }
      if (reply.error || !reply.result) throw Error('approval')
      return reply.result
    },
    resource: (params: unknown) => request('workbench.resource', params),
    attach(handler: (bytes: Uint8Array) => void) {
      if (closed || receive || pending) throw Error('session')
      receive = handler
    }
  }
}
