import {
  FRAME_KIND, FrameDecoder, RPC_METHOD, createTrace, decodeJsonPayload, encodeFrame,
  encodeJsonFrame, encodePtyDataPayload, type Result, type RpcRequest, type RpcResponse
} from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { clientDiagnostics, createProtocolClient, sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'

function unwrap<T>(result: Result<T>) {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

class Socket {
  static chatAttachments?: boolean
  static helloOverride?: Record<string, unknown>
  static OPEN = 1
  static CONNECTING = 0
  static active: Socket
  readonly requests: RpcRequest[] = []
  readyState = Socket.OPEN
  onopen?: () => void
  onmessage?: (event: { data: Uint8Array }) => void
  onclose?: (event: { code: number; reason: string; wasClean: boolean }) => void

  constructor() {
    Socket.active = this
    queueMicrotask(() => this.onopen?.())
  }

  send(data: Uint8Array) {
    const frame = unwrap(new FrameDecoder().push(data))[0]!
    if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) return
    const request = unwrap(decodeJsonPayload<RpcRequest>(frame.payload))
    this.requests.push(request)
    if (request.method === RPC_METHOD.HELLO) queueMicrotask(() => this.reply(request, {
      compatTag: 'harbor.compat.v1', protocolVersion: 1, wireVersion: 1, clientKind: 'frontend',
      capabilities: ['binary-frames', 'fenced-write', 'chat-attachments'], authenticated: true,
      chatAttachments: Socket.chatAttachments, ...Socket.helloOverride
    }))
  }

  reply(request: RpcRequest, result: unknown) {
    const response: RpcResponse = { id: request.id, result, trace: createTrace(request.trace) }
    this.onmessage?.({ data: unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, response)) })
  }

  close() {
    this.readyState = 3
    this.onclose?.({ code: 1006, reason: '', wasClean: false })
  }
}

async function connected() {
  vi.stubGlobal('WebSocket', Socket)
  const client = createProtocolClient({ token: 'private-bearer' })
  expect((await client.connect()).ok).toBe(true)
  const ws = Socket.active
  ws.requests.length = 0
  return { client, ws }
}

afterEach(() => {
  Socket.chatAttachments = undefined
  Socket.helloOverride = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('does not send optional management requests over an older connection', async () => {
  const { client, ws } = await connected()
  expect((await client.call('daemon.plugins', { action: 'status' })).ok).toBe(false)
  expect((await client.callHost('host', 'daemon.plugins', { action: 'status' })).ok).toBe(false)
  expect(ws.requests).toHaveLength(0)
  client.disconnect()
})

it('isolates failing listeners, including async ones, and preserves later frames and trace ancestry', async () => {
  const { client, ws } = await connected()
  const failed = () => { throw new Error('private-exception') }
  const event = vi.fn()
  const terminal = vi.fn()
  const connection = vi.fn()
  client.onConnectionState(failed)
  client.onConnectionState(connection)
  client.onServerEvent(async () => failed())
  client.onServerEvent(failed)
  client.onServerEvent(event)
  client.onPtyData(failed)
  client.onPtyData(terminal)
  const trace = createTrace()
  const signal = {
    kind: 'agent', trace, payload: {
      seq: 1, timestampMs: 1, sessionId: 'private-session', workspaceId: 'private-workspace',
      event: { type: 'approval.requested', requestId: 'private-id', detail: 'private-content' }
    }
  }
  const pty = encodePtyDataPayload('private-session', 2, 0, new TextEncoder().encode('private-screen'))
  ws.onmessage?.({ data: Buffer.concat([
    unwrap(encodeJsonFrame(FRAME_KIND.CTRL_EVENT, signal)), unwrap(encodeFrame(FRAME_KIND.PTY_DATA, pty))
  ]) })
  const reply = client.call(RPC_METHOD.WORKSPACE_LIST, {}, undefined, { parent: trace })
  expect(ws.requests[0]?.trace).toMatchObject({ traceId: trace.traceId, parentSpanId: trace.spanId })
  ws.reply(ws.requests[0]!, [{ name: 'private-name' }])
  expect((await reply).ok).toBe(true)
  client.disconnect()
  expect(event).toHaveBeenCalledWith(signal)
  expect(terminal).toHaveBeenCalledOnce()
  expect(connection).toHaveBeenCalledTimes(2)
  const records = clientDiagnostics.read().records
  expect(records.some(row => row.name === 'event.listener' && row.phase === 'failed')).toBe(true)
  expect(records.filter(row => row.trace.traceId === trace.traceId && row.name === 'workspace.list')
    .map(row => row.phase)).toEqual(['request', 'sent', 'received', 'completed'])
  expect(JSON.stringify(records)).not.toContain('private-')
})

it('makes a single explicit retry only for reads, then cancels the wait without another RPC', async () => {
  vi.useFakeTimers()
  const { client, ws } = await connected()
  const controller = new AbortController()
  const read = client.call(RPC_METHOD.AGENT_HISTORY, {}, 20, { signal: controller.signal, retry: true })
  await vi.advanceTimersByTimeAsync(20)
  expect(ws.requests).toHaveLength(2)
  expect(ws.requests[0]!.id).not.toBe(ws.requests[1]!.id)
  expect(ws.requests[0]!.trace!.traceId).toBe(ws.requests[1]!.trace!.traceId)
  ws.reply(ws.requests[0]!, 'stale')
  controller.abort()
  expect(await read).toMatchObject({ error: { code: 'CANCELLED' } })
  ws.reply(ws.requests[1]!, 'too late')
  const cancelled = await client.call(RPC_METHOD.SESSION_LIST, {}, 20, { signal: controller.signal })
  expect(cancelled).toMatchObject({ error: { code: 'CANCELLED' } })
  await vi.advanceTimersByTimeAsync(100)
  expect(ws.requests).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
  client.disconnect()
})

it('distinguishes unsent operations from unconfirmed writes and never repeats them', async () => {
  vi.useFakeTimers()
  const { client, ws } = await connected()
  const pending = client.call(RPC_METHOD.AGENT_APPROVE, { requestId: 'private-id' }, 20, { retry: true })
  await vi.advanceTimersByTimeAsync(100)
  expect(await pending).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
  expect(ws.requests).toHaveLength(1)
  const write = client.call(RPC_METHOD.AGENT_SEND_TURN, { content: 'private-prompt' })
  ws.close()
  expect(await write).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
  expect(await client.call(RPC_METHOD.AGENT_SEND_TURN)).toMatchObject({ error: { code: 'UNAVAILABLE' } })
  expect(ws.requests).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('excludes diagnostics reads even on timeout, and observer failures never prevent a request', async () => {
  vi.useFakeTimers()
  const { client, ws } = await connected()
  const spy = vi.spyOn(clientDiagnostics, 'record').mockImplementation(() => { throw new Error('observer') })
  const read = client.call(RPC_METHOD.DIAGNOSTICS_READ, {}, 10, { retry: true })
  await vi.advanceTimersByTimeAsync(10)
  expect(await read).toMatchObject({ error: { code: 'TIMEOUT' } })
  expect(ws.requests[0]!.trace).toBeUndefined()
  expect(spy).not.toHaveBeenCalled()
  const call = client.call(RPC_METHOD.WORKSPACE_LIST)
  ws.reply(ws.requests[1]!, [])
  expect(await call).toEqual({ ok: true, value: [] })
  expect(spy).toHaveBeenCalled()
  client.disconnect()
})

it('settles an unopened connection when replaced or disconnected and bounds an unresponsive open', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  const client = createProtocolClient({ token: 'fixture' })
  const replaced = vi.fn()
  const stopped = vi.fn()
  const timeout = vi.fn()
  void client.connect().then(replaced)
  const old = Socket.active
  void client.connect().then(stopped)
  client.disconnect()
  await vi.advanceTimersByTimeAsync(0)
  expect(replaced).toHaveBeenCalledWith(expect.objectContaining({ ok: false }))
  expect(stopped).toHaveBeenCalledWith(expect.objectContaining({ ok: false }))
  expect(old.requests).toEqual([])
  expect(client.getConnectionSnapshot().state).toBe('disconnected')
  expect(vi.getTimerCount()).toBe(0)

  void client.connect().then(timeout)
  Socket.active.onopen = undefined
  await vi.runAllTimersAsync()
  expect(timeout).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: 'TIMEOUT' }) }))
  expect(client.getConnectionSnapshot().state).toBe('error')
  expect(vi.getTimerCount()).toBe(0)
})

it('does not send stale hello or publish stale state when a listener replaces the connection', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = createProtocolClient({ token: 'fixture' })
  let replacement: ReturnType<typeof client.connect> | undefined
  client.onConnectionState(s => {
    if (s.state === 'authenticating' && !replacement) replacement = client.connect({ token: 'new' })
  })
  const states: string[] = []
  client.onConnectionState(s => states.push(s.state))
  const old = client.connect()
  expect(await old).toMatchObject({ ok: false })
  expect(await replacement).toMatchObject({ ok: true })
  expect(Socket.active.requests.map(request => request.method)).toEqual(['hello'])
  expect(states).toEqual(['disconnected', 'connecting', 'connecting', 'authenticating', 'connected'])
  client.disconnect()
})

it('reports PTY encoding and enqueue failures without throwing or retrying a write', async () => {
  const { client, ws } = await connected()
  const send = vi.spyOn(ws, 'send').mockImplementationOnce(() => { throw new Error('closed') })
  expect(client.sendPtyWrite('x'.repeat(65536), 'input')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
  expect(client.sendPtyFencedWrite('s', 42, 'input')).toMatchObject({ error: { code: 'UNAVAILABLE' } })
  expect(send).toHaveBeenCalledOnce()
  expect(client.sendPtyFlow('s', 'pause')).toMatchObject({ ok: true })
  client.disconnect()
})

it('retires a corrupt socket before late frames can reach subscribers', async () => {
  const { client, ws } = await connected()
  const event = vi.fn()
  client.onServerEvent(event)
  const write = client.call(RPC_METHOD.AGENT_APPROVE, { requestId: 'pending' })
  ws.onmessage?.({ data: Uint8Array.of(0xff, 0xff, 0xff, 0xff, FRAME_KIND.CTRL_EVENT) })
  ws.onmessage?.({ data: unwrap(encodeJsonFrame(FRAME_KIND.CTRL_EVENT, { kind: 'late' })) })
  expect(await write).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
  expect(client.getConnectionSnapshot().state).toBe('error')
  expect(event).not.toHaveBeenCalled()
  expect(ws.readyState).toBe(3)
})

it('negotiates attachment support and sends only references with an empty prompt', async () => {
  const legacy = await connected()
  expect(legacy.client.chatAttachmentsSupported).toBe(false)
  legacy.client.disconnect()
  Socket.chatAttachments = true
  const { client, ws } = await connected()
  expect(client.chatAttachmentsSupported).toBe(true)
  const meta = { id: 'id', name: 'private.txt' }
  const sent = client.sendAgentTurn('s', '', { attachments: [meta] })
  expect(ws.requests[0]?.params).toEqual({ sessionId: 's', content: '', attachments: [{ id: 'id' }] })
  ws.reply(ws.requests[0]!, {})
  expect((await sent).ok).toBe(true)
  client.disconnect()
  expect(client.chatAttachmentsSupported).toBe(false)
})

it.each([
  [{ compatTag: undefined }, 'LEGACY_PRE_BASELINE'],
  [{ wireVersion: 2 }, 'INVALID_NEGOTIATION'],
  [{ capabilities: ['unoffered'] }, 'INVALID_NEGOTIATION'],
  [{ capabilities: [], chatAttachments: true }, 'INVALID_NEGOTIATION']
] as const)('rejects inconsistent hello %j before business traffic', async (override, code) => {
  Socket.helloOverride = override
  vi.stubGlobal('WebSocket', Socket)
  const client = createProtocolClient({ token: 'fixture' })
  expect(await client.connect()).toMatchObject({ ok: false, error: { details: { compatError: { code } } } })
  expect(Socket.active.requests.map(request => request.method)).toEqual(['hello'])
  client.disconnect()
})

it('routes remote bot.createSession via node.call while keeping local task.change(link) on the connected host', async () => {
  const peer = 'e'.repeat(64)
  const { client, ws } = await connected()

  const createCall = client.call(RPC_METHOD.BOT_CREATE_SESSION, {
    botId: `@${peer}/bot_remote`,
    title: 'Remote subtask'
  })
  expect(ws.requests[0]).toMatchObject({
    method: 'node.call',
    params: {
      nodeId: peer,
      input: {
        op: 'workbench',
        method: 'bot.createSession',
        params: { botId: 'bot_remote', title: 'Remote subtask' }
      }
    }
  })
  ws.reply(ws.requests[0]!, {
    id: 'remote-1',
    result: {
      sessionId: 'sess_remote_1',
      workspaceId: '__harbor_bots__',
      botId: 'bot_remote',
      title: 'Remote subtask'
    }
  })
  const created = await createCall
  expect(created).toEqual({
    ok: true,
    value: {
      sessionId: `@${peer}/sess_remote_1`,
      workspaceId: `@${peer}/__harbor_bots__`,
      botId: `@${peer}/bot_remote`,
      title: 'Remote subtask'
    }
  })

  const linkViaCallHost = client.callHost('', RPC_METHOD.TASK_CHANGE, {
    action: 'link',
    id: 't_local_1',
    version: 1,
    sessionId: `@${peer}/sess_remote_1`
  })
  expect(ws.requests[1]).toMatchObject({
    method: 'task.change',
    params: {
      action: 'link',
      id: 't_local_1',
      version: 1,
      sessionId: `@${peer}/sess_remote_1`
    }
  })
  ws.reply(ws.requests[1]!, { id: 't_local_1', sessionIds: [`@${peer}/sess_remote_1`] })
  expect((await linkViaCallHost).ok).toBe(true)

  const linkViaCall = client.call(RPC_METHOD.TASK_CHANGE, {
    action: 'unlink',
    id: 't_local_1',
    version: 2,
    sessionId: `@${peer}/sess_remote_1`
  })
  expect(ws.requests[2]).toMatchObject({
    method: 'task.change',
    params: {
      action: 'unlink',
      id: 't_local_1',
      version: 2,
      sessionId: `@${peer}/sess_remote_1`
    }
  })
  ws.reply(ws.requests[2]!, { id: 't_local_1', sessionIds: [] })
  expect((await linkViaCall).ok).toBe(true)

  client.disconnect()
})

it('emits reconnecting state during automatic reconnect and deduplicates concurrent in-flight connect calls unless forced or reconfigured', async () => {
  vi.stubGlobal('WebSocket', Socket)
  const client = createProtocolClient({ token: 'fixture' })
  const states: string[] = []
  client.onConnectionState((s) => states.push(s.state))

  const first = client.connect({ reconnecting: true })
  const initialSocket = Socket.active
  const duplicate = client.connect({ reconnecting: true })
  expect(Socket.active).toBe(initialSocket)
  expect(initialSocket.readyState).toBe(Socket.OPEN)

  const [res1, res2] = await Promise.all([first, duplicate])
  expect(res1.ok).toBe(true)
  expect(res2.ok).toBe(true)
  expect(states).not.toContain('connecting')
  expect(states).not.toContain('authenticating')
  expect(states).toEqual(['disconnected', 'reconnecting', 'reconnecting', 'connected'])

  // Forced reconnect replaces an in-flight socket even with unchanged config
  client.disconnect()
  const slow = client.connect({ reconnecting: true })
  const slowSocket = Socket.active
  const forced = client.connect({ reconnecting: true, force: true })
  expect(Socket.active).not.toBe(slowSocket)
  expect((await slow).ok).toBe(false)
  expect((await forced).ok).toBe(true)
  client.disconnect()
})

it('preserves routed history cancellation and bounded recovery without trusting raw or nested calls', async () => {
  Socket.helloOverride = { capabilities: ['binary-frames', 'fenced-write', 'chat-attachments', 'agent-events-v1'] }
  vi.useFakeTimers()
  const { client, ws } = await connected()
  const host = 'e'.repeat(64)
  const sessionId = '@' + host + '/s'
  const controller = new AbortController()
  const local = client.call('agent.subscribe', { sessionId: 'local' }, 100)
  const remote = client.call('agent.subscribe', { sessionId, paged: true }, 100)
  const history = client.callHost(host, 'agent.history', { sessionId }, 100, { signal: controller.signal })
  const retry = client.call('agent.history', { sessionId, afterSeq: 1 }, 50, { retry: true })
  controller.abort()
  expect(await history).toMatchObject({ error: { code: 'CANCELLED' } })
  await vi.advanceTimersByTimeAsync(50)
  expect(ws.requests.map(r => r.method)).toEqual(['agent.subscribe', ...Array(4).fill('node.call')])
  ws.reply(ws.requests[4]!, { result: { sessionId: 's' } })
  expect(await retry).toMatchObject({ ok: true, value: { sessionId } })
  await vi.advanceTimersByTimeAsync(50)
  for (const result of await Promise.all([local, remote])) expect(result).toMatchObject({ error: { code: 'TIMEOUT' } })

  const raw = { nodeId: host, input: { op: 'workbench', method: 'agent.history', params: { sessionId: 's' } } }
  const options = { retry: true, signal: controller.signal }
  const unsafe = [
    client.call('node.call', raw, 100, options),
    client.callHost(host, 'node.call', raw, 100, options),
    client.callHost(host, 'agent.approve', { sessionId }, 100, options),
    client.callHost(host, 'agent.sendTurn', { sessionId }, 100, options),
    client.callHost(host, 'unknown', { sessionId }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, input: raw }, 100, options),
    client.callHost(host, 'agent.subscribe', { sessionId, paged: 'yes' }, 100, options),
    client.callHost(host, 'agent.subscribe', { sessionId, throughSeq: 1 }, 100, options),
    client.callHost(host, 'agent.subscribe', { sessionId, beforeSeq: 1 }, 100, options),
    client.callHost(host, 'agent.subscribe', { sessionId: '@' + host + '/all' }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, beforeSeq: 1, afterSeq: 0 }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, maxBytes: 0 }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, limit: 0 }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, limit: 0.5 }, 100, options),
    client.callHost(host, 'agent.history', { sessionId, limit: '1' }, 100, options),
    client.callHost(host, 'agent.history', {}, 100, options),
    client.callHost(host, 'agent.history', { sessionId: '' }, 100, options),
    client.callHost('invalid', 'agent.history', {}, 100, options)
  ]
  await vi.advanceTimersByTimeAsync(500)
  for (const result of await Promise.all(unsafe)) expect(result).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } })
  expect(ws.requests).toHaveLength(5 + unsafe.length)
  client.disconnect()
})

it('recovers retained routed and local subscriptions independently and stops on release', async () => {
  Socket.helloOverride = { capabilities: ['binary-frames', 'fenced-write', 'chat-attachments', 'agent-events-v1'] }
  vi.useFakeTimers()
  const { client, ws } = await connected()
  vi.spyOn(sharedProtocolClient, 'call').mockImplementation(client.call.bind(client))
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockImplementation(() => client.getConnectionSnapshot())
  const state = useAgentsStore.getState
  const remote = '@' + 'd'.repeat(64) + '/s'
  state().setHistoryConnected(true)
  const leave = state().retainHistory(remote, 'live')
  const local = state().retainHistory('local', 'live')
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.requests.map(r => r.method)).toEqual(['node.call', 'agent.subscribe'])
    await vi.advanceTimersToNextTimerAsync()
    await vi.advanceTimersToNextTimerAsync()
    expect(ws.requests.slice(2).map(r => r.method)).toEqual(['node.call', 'agent.subscribe'])
    leave()
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.requests[4]).toMatchObject({ method: 'node.call', params: { input: { method: 'agent.unsubscribe' } } })
    const empty = { events: [], fromSeq: 0, toSeq: 0, throughSeq: 0, gaps: [], hasNewer: false,
      hasOlder: false, partialStart: false, partialEnd: false }
    ws.reply(ws.requests[2]!, { result: { ...empty, sessionId: 's' } })
    ws.reply(ws.requests[3]!, { ...empty, sessionId: 'local' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(state().historyBySession.local?.configReady).toBe(true)
    expect(state().historyBySession[remote]?.configReady).not.toBe(true)
    expect(ws.requests).toHaveLength(5)
  } finally {
    local()
    state().reset()
    client.disconnect()
  }
})

it.each([undefined, 'bad'])('blocks workbench attachments before reading or sending with bootId %s', async bootId => {
  const { HarborProtocolClient } = await import('../../../../frontend/protocol-client/index.js')
  vi.stubGlobal('WebSocket', Socket)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const client = new HarborProtocolClient({ token: 'fixture' }, true)
  const file = new File(['text'], 'note.txt', { type: 'text/plain' })
  const slice = vi.spyOn(file, 'slice')
  Socket.helloOverride = { bootId }
  try {
    expect((await client.connect()).ok).toBe(true)
    for (const id of ['s', '@' + 'a'.repeat(64) + '/s']) {
      const denied = client.uploadChatAttachment(id, file)
      expect(fetch).not.toHaveBeenCalled()
      expect(slice).not.toHaveBeenCalled()
      expect(await denied).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    }
    expect(Socket.active.requests.map(r => r.method)).toEqual(['hello'])
  } finally {
    client.disconnect()
  }
})

it('does not forward a pending workbench attachment to a replacement connection', async () => {
  const { HarborProtocolClient } = await import('../../../../frontend/protocol-client/index.js')
  vi.stubGlobal('WebSocket', Socket)
  const client = new HarborProtocolClient({ token: 'fixture' }, true)
  const remote = '@' + 'a'.repeat(64) + '/s'
  const file = new File(['text'], 'note.txt', { type: 'text/plain' })
  const chunk = file.slice()
  vi.spyOn(file, 'slice').mockReturnValueOnce(chunk)
  let release!: (bytes: ArrayBuffer) => void
  const pending = new Promise<ArrayBuffer>(resolve => { release = resolve })
  const read = vi.spyOn(chunk, 'arrayBuffer').mockReturnValueOnce(pending)
  try {
    Socket.helloOverride = { bootId: '11111111-1111-4111-8111-111111111111' }
    expect((await client.connect()).ok).toBe(true)
    const previous = Socket.active
    const upload = client.uploadChatAttachment(remote, file)
    expect(read).toHaveBeenCalledOnce()
    client.disconnect()
    Socket.helloOverride = { bootId: '22222222-2222-4222-8222-222222222222' }
    expect((await client.connect()).ok).toBe(true)
    const current = Socket.active
    release(new ArrayBuffer(file.size))
    await pending
    expect(previous.requests.map(r => r.method)).toEqual(['hello'])
    expect(current.requests.map(r => r.method)).toEqual(['hello'])
    expect(await upload).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })

    expect(client.sendPtyWrite(remote, 'x').ok).toBe(true)
    expect(current.requests[1]).toMatchObject({ method: 'node.call', params: { input: { method: 'pty.write' } } })
    current.reply(current.requests[1]!, { result: {} })
    const fresh = client.uploadChatAttachment(remote, file)
    await vi.waitFor(() => expect(current.requests[2]).toMatchObject({
      method: 'node.call', params: { input: { method: 'attachment.upload', params: { name: 'note.txt', final: true } } }
    }))
    current.reply(current.requests[2]!, { result: { id: 'new-upload' } })
    expect(await fresh).toMatchObject({ ok: true, value: { id: 'new-upload' } })
    expect(current.requests).toHaveLength(3)
  } finally {
    client.disconnect()
  }
})

it('blocks stale workbench writes at the socket while retaining reads and explicit recovery', async () => {
  const { WebSocketServer, WebSocket } = await import('ws')
  const { HarborProtocolClient } = await import('../../../../frontend/protocol-client/index.js')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Loopback port unavailable')
  vi.stubGlobal('WebSocket', WebSocket)
  const client = new HarborProtocolClient({ wsUrl: 'ws://127.0.0.1:' + address.port + '/ws', token: 'fixture' }, true)
  const valid = '11111111-1111-4111-8111-111111111111'
  const received: string[] = []
  let bootId: string | undefined = valid
  server.on('connection', socket => socket.on('message', data => {
    const frame = unwrap(new FrameDecoder().push(new Uint8Array(data as Buffer)))[0]!
    if (frame.kind !== FRAME_KIND.CTRL_RPC_REQ) return void received.push('pty')
    const request = unwrap(decodeJsonPayload<RpcRequest>(frame.payload))
    received.push(request.method)
    const result = request.method === 'hello' ? {
      compatTag: 'harbor.compat.v1', protocolVersion: 1, wireVersion: 1, clientKind: 'frontend',
      authenticated: true, bootId, capabilities: ['binary-frames', 'fenced-write']
    } : {}
    socket.send(unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_RES, { id: request.id, result, trace: createTrace(request.trace) })))
  }))
  try {
    const change = () => client.call('workspace.update', { workspaceId: 'previous', icon: 'anchor' })
    expect((await client.connect()).ok).toBe(true)
    expect((await change()).ok).toBe(true)
    for (bootId of [undefined, 'bad']) {
      client.disconnect()
      expect((await client.connect()).ok).toBe(true)
      expect((await change()).ok).toBe(false)
      expect(client.sendPtyWrite('s', 'x').ok).toBe(false)
      expect(client.sendPtyFencedWrite('s', 1, 'x').ok).toBe(false)
      expect(client.sendPtyWrite('@' + 'a'.repeat(64) + '/s', 'x').ok).toBe(false)
      expect((await client.sendAgentTurn('s', 'x')).ok).toBe(false)
      expect((await client.call('workspace.list')).ok).toBe(true)
    }
    bootId = valid
    expect((await client.connect()).ok).toBe(true)
    expect(received).toEqual(['hello', 'workspace.update', 'hello', 'workspace.list', 'hello', 'workspace.list', 'hello'])
    expect((await change()).ok).toBe(true)
    expect(received.filter(m => m === 'workspace.update')).toHaveLength(2)
  } finally {
    client.disconnect()
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
