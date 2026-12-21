import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  FRAME_KIND, FrameDecoder, RPC_METHOD, createTrace, decodeJsonPayload, encodeJsonFrame,
  type Result, type RpcRequest
} from '@harbor/contracts'
import { connectRpcClient, type HarborRpcClient } from '../../../../cli/rpc-client/index.js'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

it('propagates tracing over Unix RPC, isolates listeners and never replays a lost write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-rpc-'))
  const socketPath = join(dir, 'test.sock')
  const requests: RpcRequest[] = []
  const server = createServer(socket => {
    const decoder = new FrameDecoder()
    socket.on('data', bytes => {
      for (const frame of unwrap(decoder.push(bytes))) {
        const req = unwrap(decodeJsonPayload<RpcRequest>(frame.payload))
        if (req.method !== RPC_METHOD.HELLO) requests.push(req)
        if (req.method === RPC_METHOD.AGENT_SEND_TURN || req.method === RPC_METHOD.AGENT_HISTORY) continue
        if (req.method === RPC_METHOD.AGENT_APPROVE) {
          socket.end()
          continue
        }
        const firstRead = req.method === RPC_METHOD.WORKSPACE_LIST &&
          requests.filter(r => r.method === req.method).length === 1
        const response = req.method === RPC_METHOD.HELLO
          ? { result: { authenticated: true, protocolVersion: 1, compatTag: 'harbor.compat.v1', wireVersion: 1, clientKind: 'cli', capabilities: ['binary-frames', 'fenced-write'] } }
          : firstRead ? { error: { code: 'UNAVAILABLE', message: 'temporary' } } : { result: [] }
        socket.write(unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, { id: req.id, ...response })))
      }
    })
  })
  let client: HarborRpcClient | undefined
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    client = unwrap(await connectRpcClient({ harborHome: dir, socketPath, autoStart: false, token: 'fixture' }))
    expect(client.sendPtyWrite('x'.repeat(65536), 'input')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
    const onFrame = vi.fn()
    const onClose = vi.fn()
    const fail = () => { throw new Error('listener failure') }
    client.onFrame(fail)
    client.onFrame(async () => fail())
    const unsubscribe = client.onFrame(() => {
      unsubscribe()
      client!.onFrame(onFrame)
    })
    client.onClose(async () => fail())
    client.onClose(fail)
    client.onClose(onClose)
    const parent = createTrace()
    const read = await client.call(RPC_METHOD.WORKSPACE_LIST, {}, undefined, { parent, retry: true })
    expect(unwrap(read)).toEqual([])
    // The observer installed during the first reply starts on the next one.
    expect(onFrame).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.trace).toMatchObject({ traceId: parent.traceId, parentSpanId: parent.spanId })
    }
    expect(requests[0]!.id).not.toBe(requests[1]!.id)
    unwrap(await client.call(RPC_METHOD.DIAGNOSTICS_READ))
    expect(requests.at(-1)?.trace).toBeUndefined()
    const controller = new AbortController()
    const cancel = client.call(RPC_METHOD.AGENT_HISTORY, {}, undefined, { signal: controller.signal })
    controller.abort()
    expect(await cancel).toMatchObject({ error: { code: 'CANCELLED' } })
    const timeout = await client.call(RPC_METHOD.AGENT_SEND_TURN, {}, 25, { retry: true })
    expect(timeout).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
    const disconnected = await client.call(RPC_METHOD.AGENT_APPROVE, {}, 1000, { retry: true })
    expect(disconnected).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
    expect(requests.slice(3).map(r => r.method)).toEqual(['agent.history', 'agent.sendTurn', 'agent.approve'])
    expect(onClose).toHaveBeenCalledOnce()
    expect(await client.call(RPC_METHOD.AGENT_APPROVE)).toMatchObject({ error: { code: 'UNAVAILABLE' } })
  } finally {
    await client?.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
