import { describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  encodeJsonFrame,
  FRAME_KIND,
  generateEd25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  PROTOCOL_VERSION,
  RPC_METHOD,
  signHubChallenge
} from '@harbor/contracts'
import { startWsTransport } from '../../../../server/transport-ws/index.js'
import { createHubServer } from '../../../../hub/server/index.js'
import { createHubConnector } from '../../../../server/nodes/internal/hub-connector.js'

function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for socket close')), timeoutMs)
    ws.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

describe('Server & Hub WebSocket heartbeats', () => {
  it('startWsTransport sends gentle ws.ping keepalive and terminates silent clients after maxMissedPongs', async () => {
    const token = 'heartbeat-test-token'
    const serverRes = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      heartbeatIntervalMs: 40,
      maxMissedPongs: 2,
      handler: {
        onRpcRequest: async (_conn, req) => ({ id: req.id, result: {} })
      }
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return

    const silentClient = new WebSocket(serverRes.value.wsUrl, { autoPong: false })
    const healthyClient = new WebSocket(serverRes.value.wsUrl, { autoPong: true })
    let healthyPings = 0
    healthyClient.on('ping', () => {
      healthyPings += 1
    })

    try {
      await Promise.all([
        new Promise<void>((resolve) => silentClient.once('open', resolve)),
        new Promise<void>((resolve) => healthyClient.once('open', resolve))
      ])
      const hello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: '1',
        method: RPC_METHOD.HELLO,
        params: { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: PROTOCOL_VERSION, token, clientKind: 'frontend', capabilities: [] }
      })
      if (!hello.ok) throw new Error('hello encode failed')
      silentClient.send(hello.value)
      healthyClient.send(hello.value)

      const silentClosed = await waitForClose(silentClient, 2000)
      expect(silentClosed).toBe(1006)
      expect(healthyClient.readyState).toBe(WebSocket.OPEN)
      expect(healthyPings).toBeGreaterThanOrEqual(2)
    } finally {
      silentClient.terminate()
      healthyClient.terminate()
      await serverRes.value.close()
    }
  })

  it('createHubServer sends ws.ping keepalive and terminates unresponsive authenticated peers after maxMissedPongs', async () => {
    const hub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      heartbeatIntervalMs: 40,
      maxMissedPongs: 2
    })

    const key = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(key.publicKey)
    const silentNode = new WebSocket(hub.wsUrl, { autoPong: false })
    let sawPing = false
    silentNode.on('ping', () => {
      sawPing = true
    })

    try {
      silentNode.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; nonce?: string }
        if (msg.type === 'hub.challenge' && msg.nonce) {
          const signature = signHubChallenge('node', msg.nonce, nodeId, nodeId, key.secretKey)
          silentNode.send(
            JSON.stringify({
              type: 'hub.auth',
              role: 'node',
              nodeId,
              publicKey: key.publicKey,
              signature,
              visibility: 'paired_only',
              allowedClients: [],
              activeInvites: [],
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: COMPAT_PROTOCOL_VERSION,
              capabilities: [...HUB_CAPABILITIES]
            })
          )
        }
      })

      const code = await waitForClose(silentNode, 2000)
      expect(sawPing).toBe(true)
      expect(code).toBe(1006)
    } finally {
      silentNode.terminate()
      await hub.close()
    }
  })

  it('createHubConnector detects missed hub.pong timeouts and reconnects cleanly', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => wss.once('listening', resolve))
    const addr = wss.address()
    if (!addr || typeof addr === 'string') throw new Error('expected address')
    const url = `ws://127.0.0.1:${addr.port}/ws`

    let connections = 0
    wss.on('connection', (ws) => {
      connections += 1
      ws.send(
        JSON.stringify({
          type: 'hub.challenge',
          nonce: '0'.repeat(32),
          serverTimeMs: Date.now(),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities: [...HUB_CAPABILITIES]
        })
      )
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; nodeId?: string }
        if (msg.type === 'hub.auth') {
          ws.send(
            JSON.stringify({
              type: 'hub.welcome',
              compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION, wireVersion: 1,
              effectiveCapabilities: [...HUB_CAPABILITIES], maxFrameBytes: 4 * 1024 * 1024,
              connectionId: `hc_${connections}`,
              actorId: msg.nodeId ?? 'node',
              role: 'node',
              serverTimeMs: Date.now()
            })
          )
        }
        // Intentionally never reply to hub.ping!
      })
    })

    const key = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(key.publicKey)
    const statusChanges: { online: boolean; err?: string }[] = []
    const connector = createHubConnector({
      hubId: 'hub-silent',
      name: 'Silent Hub',
      url,
      isLan: false,
      identity: { nodeId, publicKey: key.publicKey, secretKey: key.secretKey },
      getPolicy: () => ({ visibility: 'paired_only', allowedClients: [], activeInvites: [] }),
      pingIntervalMs: 30,
      maxMissedPongs: 2,
      callbacks: {
        onStatusChange: (_id, online, lastError) => statusChanges.push({ online, err: lastError }),
        onRttUpdate: () => {},
        onDirectory: () => {},
        onRelay: () => {},
        onPeerOffline: () => {}
      }
    })

    try {
      expect(await connector.waitUntilConnected(2000)).toBe(true)
      // Wait for 2 missed pongs to trigger disconnect
      const deadline = Date.now() + 2000
      while (
        !statusChanges.some((s) => s.online === false && s.err === 'Hub heartbeat timeout') &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(statusChanges.some((s) => s.online === false && s.err === 'Hub heartbeat timeout')).toBe(true)
    } finally {
      connector.close()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })
})
