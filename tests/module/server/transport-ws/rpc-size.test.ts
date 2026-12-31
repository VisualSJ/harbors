import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPAT_PROTOCOL_TAG, decodeJsonPayload, encodeJsonFrame, FRAME_KIND, FrameDecoder,
  MAX_FRAME_PAYLOAD_BYTES, PROTOCOL_VERSION, RPC_METHOD, type RpcRequest, type RpcResponse
} from '@harbor/contracts'
import { expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { RpcDelivery } from '../../../../server/transport-common/index.js'
import { startUnixTransport } from '../../../../server/transport-unix/index.js'
import { startWsTransport } from '../../../../server/transport-ws/index.js'

const token = 'isolated-frame-test'
const deliveries: RpcDelivery[] = []
const handler = {
  onRpcDelivery(_conn: unknown, _method: string, delivery: RpcDelivery) {
    deliveries.push(delivery)
  },
  async onRpcRequest(_conn: unknown, { id, method }: RpcRequest): Promise<RpcResponse> {
    if (method === 'unencodable') return { id, result: BigInt(1) }
    return { id, result: method === 'large' ? 'x'.repeat(MAX_FRAME_PAYLOAD_BYTES) : 'ok' }
  }
}

async function checkResponses(exchange: (request: Uint8Array) => Promise<Uint8Array>) {
  deliveries.length = 0
  const decoder = new FrameDecoder()
  const rpc = async (method: string, params?: unknown, trace?: unknown) => {
    const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id: method, method, params, trace })
    if (!frame.ok) throw new Error(frame.error.message)
    const decoded = decoder.push(await exchange(frame.value))
    if (!decoded.ok || decoded.value[0]?.kind !== FRAME_KIND.CTRL_RPC_RES) throw new Error('Expected an RPC response')
    const reply = decodeJsonPayload<RpcResponse>(decoded.value[0].payload)
    if (!reply.ok) throw new Error(reply.error.message)
    return reply.value
  }
  const hello = await rpc(RPC_METHOD.HELLO, {
    compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: PROTOCOL_VERSION, token, clientKind: 'cli'
  })
  expect(hello.result).toMatchObject({ clientKind: 'cli', authenticated: true })
  expect(await rpc(RPC_METHOD.HELLO, { clientKind: 'frontend' })).toEqual(hello)
  expect(await rpc(RPC_METHOD.AGENT_SUBSCRIBE)).toMatchObject({ error: { code: 'UNAVAILABLE' } })
  expect(await rpc(RPC_METHOD.TERMINAL_ATTACH)).toMatchObject({ error: { code: 'UNAVAILABLE' } })
  expect(await rpc('large')).toMatchObject({ id: 'large', error: { code: 'BACKPRESSURE' } })
  expect(await rpc('ping', {}, { traceId: 'invalid' })).toMatchObject({ id: 'ping', error: { code: 'INVALID_ARGUMENT' } })
  expect(await rpc('unencodable')).toMatchObject({ id: 'unencodable', error: { code: 'OUTCOME_UNKNOWN' } })
  expect(await rpc('ping')).toEqual({ id: 'ping', result: 'ok' })
  expect(deliveries).toEqual([
    { id: 'large', code: 'BACKPRESSURE', sent: true },
    { id: 'unencodable', code: 'OUTCOME_UNKNOWN', sent: true },
    { id: 'ping', sent: true }
  ])
}

it('answers an oversized WebSocket response with the request id and keeps the connection usable', async () => {
  const server = await startWsTransport({ host: '127.0.0.1', port: 0, handler, token })
  if (!server.ok) throw new Error(server.error.message)
  const client = new WebSocket(server.value.wsUrl)
  try {
    await once(client, 'open')
    await checkResponses(async request => {
      const message = once(client, 'message')
      client.send(request)
      return (await message)[0] as Buffer
    })
  } finally {
    client.terminate()
    await server.value.close()
  }
}, 5000)

it('answers an oversized Unix socket response immediately and keeps the connection usable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-size-'))
  try {
    const socketPath = join(dir, 'rpc.sock')
    const server = await startUnixTransport({ socketPath, handler, token })
    if (!server.ok) throw new Error(server.error.message)
    const client = connect(socketPath)
    try {
      await once(client, 'connect')
      await checkResponses(async request => {
        const message = once(client, 'data')
        client.write(request)
        return (await message)[0] as Buffer
      })
    } finally {
      client.destroy()
      await server.value.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 5000)
