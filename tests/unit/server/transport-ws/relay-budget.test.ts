import { once } from 'node:events'
import { WebSocket } from 'ws'
import { expect, it } from 'vitest'
import {
  COMPAT_PROTOCOL_TAG, HUB_CAPABILITIES, MAX_HUB_FRAME_BYTES, generateEd25519KeyPair,
  nodeIdFromPublicKey, signHubChallenge, encodeBinaryRelay
} from '@harbor/contracts'
import { runHubCli, type HubServerHandle } from '../../../../hub/index.js'
import { createRelayBudget } from '../../../../hub/server/internal/relay-budget.js'

it('shares a daily allowance across reconnects, rotates on UTC boundaries and retains the monthly total', () => {
  let time = Date.UTC(2026, 0, 30)
  const logs: string[] = []
  const budget = createRelayBudget({
    dailyBytes: 100, monthlyBytes: 120, nodeDailyBytes: 60, ipDailyBytes: 50
  }, line => logs.push(line), () => time)
  expect(budget.reserve('ip-a', 'node-a', 50)).toBe(true)
  expect(budget.reserve('ip-a', 'node-b', 1)).toBe(false)
  expect(budget.reserve('ip-b', 'node-a', 11)).toBe(false)
  expect(budget.reserve('ip-b', 'node-b', 50)).toBe(true)
  expect(budget.reserve('ip-c', 'node-c', 1)).toBe(false)
  expect(budget.reserve('ip-d', 'node-d', 1)).toBe(false)
  budget.summary()
  expect(logs.join(' ')).not.toMatch(/ip-a|node-b/)
  expect(logs.filter(line => line.includes('dailyBytes/rejected'))).toHaveLength(1)
  expect(logs).toContain('Relay budget dailyBytes/80%')
  expect(logs).toContain('Relay budget monthlyBytes/80%')
  expect(logs.at(-1)).toContain('dailyBytes=100 monthlyBytes=100 rejected=4')
  time += 86400000
  expect(budget.reserve('ip-a', 'node-a', 21)).toBe(false)
  expect(budget.reserve('ip-a', 'node-a', 20)).toBe(true)
  time += 86400000
  expect(budget.reserve('ip-a', 'node-a', 50)).toBe(true)
})

it('limits the aggregate rate across unrelated peers and never charges a rejected reservation', () => {
  let time = 0
  const budget = createRelayBudget({ bytesPerSecond: 1024, dailyBytes: MAX_HUB_FRAME_BYTES + 1024 }, () => {}, () => time)
  expect(budget.reserve('a', 'a', MAX_HUB_FRAME_BYTES)).toBe(true)
  expect(budget.reserve('b', 'b', 1024)).toBe(false)
  time += 1000
  expect(budget.reserve('b', 'b', 1024)).toBe(true)
  expect(() => createRelayBudget({ dailyBytes: -1 }, () => {})).toThrow()
})

it('meters real forwarded text and binary envelopes together, closes only the sender and excludes control messages', async () => {
  const host = generateEd25519KeyPair()
  const client = generateEd25519KeyPair()
  const nodeId = nodeIdFromPublicKey(host.publicKey)
  const clientId = nodeIdFromPublicKey(client.publicKey)
  const sockets: WebSocket[] = []
  const logs: string[] = []
  let hub!: HubServerHandle
  const hello = { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: 1, capabilities: HUB_CAPABILITIES }
  async function connect(node: boolean) {
    const ws = new WebSocket(hub.wsUrl)
    sockets.push(ws)
    const { nonce } = JSON.parse(String((await once(ws, 'message'))[0]))
    ws.send(JSON.stringify(node ? {
      ...hello, type: 'hub.auth', role: 'node', nodeId, publicKey: host.publicKey,
      signature: signHubChallenge('node', nonce, nodeId, nodeId, host.secretKey), allowedClients: [clientId]
    } : {
      ...hello, type: 'hub.auth_client', clientId, publicKey: client.publicKey, targetNodeId: nodeId,
      signature: signHubChallenge('client', nonce, clientId, nodeId, client.secretKey)
    }))
    expect(JSON.parse(String((await once(ws, 'message'))[0])).type).toBe('hub.welcome')
    return ws
  }
  const frame = { type: 'hub.relay', toId: nodeId, channelId: 'test', payload: { kind: 'e2ee.frame', seq: 1, data: 'abc' } }
  const packet = { kind: 'e2ee.frame' as const, seq: 1, data: new Uint8Array(32) }
  const quota = Buffer.byteLength(JSON.stringify({ ...frame, fromId: clientId })) +
    encodeBinaryRelay(clientId, 'test', packet, nodeId).byteLength
  const args = ['start', '--public', '--host', '127.0.0.1', '--port', '0', '--no-web', '--relay-node-daily-bytes']
  const io = { env: {}, stdout() {}, stderr(line: string) { logs.push(line) }, onServerStarted(s: HubServerHandle) { hub = s } }
  expect(await runHubCli([...args, '1MB'], io)).toBe(2)
  try {
    expect(await runHubCli([...args, String(quota)], io)).toBe(0)
    const node = await connect(true)
    const browser = await connect(false)
    browser.send(JSON.stringify(frame))
    expect(JSON.parse(String((await once(node, 'message'))[0])).payload).toEqual(frame.payload)
    node.send(encodeBinaryRelay(clientId, 'test', packet))
    expect((await once(browser, 'message'))[1]).toBe(true)
    browser.send(JSON.stringify(frame))
    expect((await once(browser, 'close'))[0]).toBe(1008)
    expect(logs).toContain('Relay budget nodeDailyBytes/rejected')
    expect(node.readyState).toBe(WebSocket.OPEN)
    const second = await connect(false)
    second.send(JSON.stringify(frame))
    expect((await once(second, 'close'))[0]).toBe(1008)
  } finally {
    for (const ws of sockets) ws.terminate()
    await hub?.close()
  }
})
