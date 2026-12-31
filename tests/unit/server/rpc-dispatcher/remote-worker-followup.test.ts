import { expect, it, onTestFinished, vi } from 'vitest'
import { hostKey, RPC_METHOD } from '@harbor/contracts'
import { createEventBus, createWorkerService } from '@harbor/core'
import { createWorkerHandlers } from '../../../../server/rpc-dispatcher/internal/handlers-worker.js'
import type { DispatcherContext, RpcCallContext } from '../../../../server/rpc-dispatcher/internal/rpc-helpers.js'

function makeRemoteWorkerContext(delegatePeer: ReturnType<typeof vi.fn>) {
  const bus = createEventBus()
  const workers = createWorkerService(':memory:', bus)
  onTestFinished(() => workers.close())
  const hostId = 'c'.repeat(64)
  const remoteSessionId = 'sess_remote_child'
  const workerId = hostKey(hostId, remoteSessionId)
  const parentSession = {
    sessionId: 'parent_1',
    botId: 'bot_alpha',
    management: 'active',
    status: 'idle'
  }
  const ctx = {
    deps: {
      workers,
      delegatePeer,
      eventBus: bus,
      sessionService: {
        getSession: (id: string) => (id === 'parent_1' ? parentSession : undefined),
        listSessions: () => [parentSession],
        acceptsRuntimeInput: () => true
      },
      botService: {
        get: (id: string) => (id === 'bot_alpha' ? { botId: 'bot_alpha', name: 'Alpha' } : undefined),
        list: () => [{ botId: 'bot_alpha', name: 'Alpha' }]
      },
      agentSupervisor: {}
    },
    withApprovals: <T,>(s: T) => s
  } as unknown as DispatcherContext
  const handlers = createWorkerHandlers(ctx, {})
  const call = (method: string, params: Record<string, unknown>, id = 'rpc_1'): Promise<unknown> =>
    Promise.resolve(
      handlers[method]!({
        id,
        method,
        params,
        conn: { id: 'cli_1', transport: 'unix', clientKind: 'cli' } as RpcCallContext['conn'],
        state: { conn: {} as never, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
        remote: false
      })
    )
  return { workers, hostId, remoteSessionId, workerId, call }
}

it('checks capacity before probing the peer, preserves real beforeSeq 0, advances cursor from send, and consumes outbox without endSeq', async () => {
  const delegatePeer = vi.fn()
  const { workers, remoteSessionId, workerId, call } = makeRemoteWorkerContext(delegatePeer)

  // Seed an initial remote dispatch that is still running.
  const first = workers.start({
    workerSessionId: workerId,
    parentSessionId: 'parent_1',
    botId: 'bot_alpha',
    requestId: 'req_1',
    title: 'first',
    beforeSeq: 0,
    source: 'bot'
  })
  workers.syncRemote(first.dispatchId, { status: 'running' })

  // 1) Capacity / unfinished dispatch conflict fails BEFORE making any remote status RPC.
  const busyRes = await call(RPC_METHOD.WORKER_SEND, {
    fromBotSession: 'parent_1',
    sessionId: workerId,
    content: 'too early',
    requestId: 'req_busy'
  })
  expect(busyRes).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(delegatePeer).not.toHaveBeenCalled()

  // 2) First dispatch fails with no remote events (endSeq stays null, outbox still gets notice).
  workers.syncRemote(first.dispatchId, { status: 'failed', errorMessage: 'crashed before turn' })
  expect(workers.get(first.dispatchId)?.endSeq).toBeNull()
  expect(workers.outbox.due()).toHaveLength(1)

  // Reading the finished dispatch with consume clears outbox even though endSeq is null.
  const readRes = await call(RPC_METHOD.WORKER_READ, {
    fromBotSession: 'parent_1',
    dispatchId: first.dispatchId
  })
  expect(readRes).toMatchObject({ result: { dispatch: { dispatchId: first.dispatchId, endSeq: null } } })
  expect(workers.outbox.due()).toEqual([])

  // 3) Next follow-up on a new peer with remote lastAgentSeq === 0 keeps real beforeSeq 0
  //    (never polluted by synthetic 2).
  delegatePeer
    .mockResolvedValueOnce({ sessionId: remoteSessionId, botId: 'bot_beta', title: 'child', beforeSeq: 0, status: 'running' })
    .mockResolvedValueOnce({ sessionId: remoteSessionId, botId: 'bot_beta', title: 'child', beforeSeq: 0, status: 'running' })
  const zeroRes = await call(RPC_METHOD.WORKER_SEND, {
    fromBotSession: 'parent_1',
    sessionId: workerId,
    content: 'retry from seq 0',
    requestId: 'req_zero'
  })
  expect(zeroRes).toMatchObject({ result: { sent: true, beforeSeq: 0, dispatchStatus: 'running' } })
  const dZero = workers.prior('parent_1', 'req_zero')!
  expect(dZero.beforeSeq).toBe(0)
  workers.syncRemote(dZero.dispatchId, { status: 'completed', endSeq: 10 })
  workers.outbox.consume(dZero.dispatchId, Number.MAX_SAFE_INTEGER)

  // 4) Human chats between status probe (beforeSeq: 10) and send (beforeSeq: 13):
  //    handlers-worker advances dispatch.beforeSeq to 13 from send's response.
  delegatePeer
    .mockResolvedValueOnce({ sessionId: remoteSessionId, botId: 'bot_beta', title: 'child', beforeSeq: 10, status: 'running' })
    .mockResolvedValueOnce({ sessionId: remoteSessionId, botId: 'bot_beta', title: 'child', beforeSeq: 13, status: 'running' })
  const followRes = await call(RPC_METHOD.WORKER_SEND, {
    fromBotSession: 'parent_1',
    sessionId: workerId,
    content: 'follow up after human chat',
    requestId: 'req_follow'
  })
  expect(followRes).toMatchObject({ result: { sent: true, beforeSeq: 13, dispatchStatus: 'running' } })
  expect(workers.prior('parent_1', 'req_follow')?.beforeSeq).toBe(13)
})

it('normalizes worker.start title safely and rejects oversized cross-host prompts before reserving uncertain dispatches', async () => {
  const delegatePeer = vi.fn()
  const { workers, hostId, workerId, call } = makeRemoteWorkerContext(delegatePeer)
  const bus = createEventBus()
  const w2 = createWorkerService(':memory:', bus)
  onTestFinished(() => w2.close())
  const parentSession = {
    sessionId: 'parent_1',
    botId: 'bot_alpha',
    management: 'active',
    status: 'idle'
  }
  const handlers = createWorkerHandlers(
    {
      deps: {
        workers: w2,
        delegatePeer,
        resolvePeerHost: () => hostId,
        eventBus: bus,
        sessionService: {
          getSession: (id: string) => (id === 'parent_1' ? parentSession : undefined),
          listSessions: () => [parentSession],
          acceptsRuntimeInput: () => true
        },
        botService: {
          get: (id: string) => (id === 'bot_alpha' ? { botId: 'bot_alpha', name: 'Alpha' } : undefined),
          list: () => [{ botId: 'bot_alpha', name: 'Alpha' }]
        },
        agentSupervisor: {}
      },
      withApprovals: <T,>(s: T) => s
    } as unknown as DispatcherContext,
    {}
  )

  const invoke = (method: string, params: Record<string, unknown>) =>
    Promise.resolve(
      handlers[method]!({
        id: 'rpc_x',
        method,
        params,
        conn: { id: 'cli_1', transport: 'unix', clientKind: 'cli' } as RpcCallContext['conn'],
        state: { conn: {} as never, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
        remote: false
      })
    )

  // Oversized WORKER_START prompt (>16000) fails cleanly with INVALID_ARGUMENT and creates zero dispatch rows
  const tooLongStart = await invoke(RPC_METHOD.WORKER_START, {
    parentSessionId: 'parent_1',
    fromBotSession: 'parent_1',
    targetBotId: `@${hostId}/bot_remote`,
    title: 'valid',
    initialPrompt: 'x'.repeat(16_001)
  })
  expect(tooLongStart).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
  expect(w2.openRemote()).toEqual([])
  expect(delegatePeer).not.toHaveBeenCalled()

  // Oversized title (>120 with straddling emoji) is truncated without lone surrogates
  delegatePeer.mockImplementationOnce(async (_h: string, input: { reservedSessionId: string; title?: string }) => ({
    hostId,
    sessionId: input.reservedSessionId,
    botId: 'bot_remote',
    title: input.title ?? 'fallback',
    beforeSeq: 0,
    status: 'running'
  }))
  const longEmojiTitle = `  ${'门'.repeat(118)}🚀超长跨机委派标题需要裁剪  `
  const started = await invoke(RPC_METHOD.WORKER_START, {
    parentSessionId: 'parent_1',
    fromBotSession: 'parent_1',
    targetBotId: `@${hostId}/bot_remote`,
    title: longEmojiTitle,
    initialPrompt: 'Run release gate'
  })
  expect(started).toMatchObject({ result: { dispatchStatus: 'running' } })
  const passedTitle = delegatePeer.mock.calls[0]?.[1]?.title as string
  expect(passedTitle.length).toBeLessThanOrEqual(120)
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(passedTitle)).toBe(false)

  // Oversized WORKER_SEND prompt (>16000) also rejects with INVALID_ARGUMENT before probing peer
  const seeded = workers.start({
    workerSessionId: workerId,
    parentSessionId: 'parent_1',
    botId: 'bot_alpha',
    requestId: 'req_seed',
    title: 'seed',
    beforeSeq: 0,
    source: 'bot'
  })
  workers.syncRemote(seeded.dispatchId, { status: 'completed', endSeq: 5 })
  delegatePeer.mockClear()
  const tooLongSend = await call(RPC_METHOD.WORKER_SEND, {
    fromBotSession: 'parent_1',
    sessionId: workerId,
    content: 'y'.repeat(16_001),
    requestId: 'req_oversized_send'
  })
  expect(tooLongSend).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
  expect(delegatePeer).not.toHaveBeenCalled()
})

it('projects remote manual recovery in worker.get, worker.list, and workers.context while preserving closed failed audit rows', async () => {
  const delegatePeer = vi.fn()
  const { workers, remoteSessionId, workerId, call } = makeRemoteWorkerContext(delegatePeer)

  const failed = workers.start({
    workerSessionId: workerId,
    parentSessionId: 'parent_1',
    botId: 'bot_alpha',
    requestId: 'req_remote_fail',
    title: 'Remote release check',
    beforeSeq: 2,
    source: 'bot'
  })
  workers.syncRemote(failed.dispatchId, {
    status: 'failed',
    endSeq: 5,
    errorMessage: 'remote build failed'
  })
  workers.outbox.consume(failed.dispatchId, Number.MAX_SAFE_INTEGER)

  // Before any new completed turn after seq 5, fallback statusOf "running" without endSeq does NOT falsely clear failed
  delegatePeer.mockResolvedValueOnce({
    sessionId: remoteSessionId,
    botId: 'bot_beta',
    title: 'Remote release check',
    beforeSeq: 5,
    status: 'running'
  })
  const beforeRecovery = await call(RPC_METHOD.WORKER_GET, { sessionId: workerId })
  expect(beforeRecovery).toMatchObject({
    result: {
      session: { sessionId: workerId, status: 'error', dispatchStatus: 'failed' },
      latest: { dispatchId: failed.dispatchId, status: 'failed' }
    }
  })

  // After a manual recovery turn completes on the remote peer (endSeq 9 > 5), worker.get & worker.list project completed
  delegatePeer.mockResolvedValueOnce({
    sessionId: remoteSessionId,
    botId: 'bot_beta',
    title: 'Remote release check',
    beforeSeq: 5,
    endSeq: 9,
    status: 'completed'
  })
  const afterRecovery = await call(RPC_METHOD.WORKER_GET, { sessionId: workerId })
  expect(afterRecovery).toMatchObject({
    result: {
      session: { sessionId: workerId, status: 'idle', dispatchStatus: 'completed' },
      latest: { dispatchId: failed.dispatchId, status: 'failed', endSeq: 5 }
    }
  })
  expect(workers.context('parent_1', true)).toBe('')
  expect(workers.context('parent_1')).toContain('"status":"completed"')

  delegatePeer.mockResolvedValueOnce({
    sessionId: remoteSessionId,
    botId: 'bot_beta',
    title: 'Remote release check',
    beforeSeq: 5,
    endSeq: 9,
    status: 'completed'
  })
  const listed = await call(RPC_METHOD.WORKER_LIST, { parentSessionId: 'parent_1' })
  expect(listed).toMatchObject({
    result: [
      {
        session: { sessionId: workerId, status: 'idle', dispatchStatus: 'completed' },
        latest: { dispatchId: failed.dispatchId, status: 'failed' }
      }
    ]
  })
})
