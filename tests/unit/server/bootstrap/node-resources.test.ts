import { it, expect, vi, onTestFinished } from 'vitest'
import { DelegateStartRejected } from '../../../../server/nodes/index.js'
import { createTaskService } from '@harbor/core'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createUncertainBackoff } from '../../../../server/bootstrap/internal/remote-reconcile.js'

it('forwards native turns with workerContext and mutates remote personal tasks', async () => {
  const tasks = createTaskService(':memory:')
  onTestFinished(() => {
    tasks.close()
  })
  const session = 's'
  const sendTurn = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: { message: 'busy' } })
    .mockResolvedValue({ ok: true })
  const run = nodeResources({
    tasks,
    agentSupervisor: { sendTurn },
    workers: { context: () => 'worker history' },
    workspaceService: { list: () => [] },
    botService: { list: () => [] },
    sessionService: {
      listSessions: () => [],
      getSession: () => ({
        sessionId: session,
        botId: 'b',
        agentMode: 'structured',
        capabilities: ['send']
      })
    }
  } as unknown as Parameters<typeof nodeResources>[0])

  const message = { op: 'send', sessionId: session, text: 'why?' } as const
  await expect(run(message)).rejects.toThrow('busy')
  await run(message)
  expect(sendTurn).toHaveBeenCalledWith(
    session,
    'why?',
    expect.objectContaining({
      workerContext: 'worker history'
    })
  )

  await expect(run({ op: 'task', command: { action: 'create', fields: { title: 'Remote item' } } })).resolves.toBe(true)
  expect(tasks.list()).toMatchObject([{ title: 'Remote item', status: 'todo' }])
})

it('never starts the same reserved remote session twice and rejects another origin', async () => {
  const reservedSessionId = 'sess_12345678-1234-4123-8123-123456789abc'
  const origin = { sessionId: 'parent', botId: 'A' }
  const input = { op: 'delegate', action: 'start', reservedSessionId, origin, botId: 'B', prompt: 'test' } as const
  const caller = { nodeId: 'host' }
  const session = { sessionId: reservedSessionId, botId: 'B', title: 'test', delegatedFrom: { ...origin, hostId: 'host' } }
  const createStructuredAgent = vi.fn().mockResolvedValue({ ok: true, value: session })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex' }) },
    sessionService: { getSession: vi.fn().mockReturnValueOnce(undefined).mockReturnValue(session) },
    agentSupervisor: { createStructuredAgent, readLatestSummary: () => ({ ok: false }) }
  } as unknown as Parameters<typeof nodeResources>[0])
  const first = run(input, caller)
  await expect(run(input, caller)).rejects.toThrow('正在启动')
  expect(await run(input, caller)).toEqual(await first)
  await expect(run(input, { nodeId: 'other' })).rejects.toThrow('已占用')
  expect(createStructuredAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reservedSessionId }))
})

it('forwards explicit safetyMode on remote delegate.start to agentSupervisor.createStructuredAgent', async () => {
  const reservedSessionId = 'sess_task_remote_1'
  const origin = { sessionId: reservedSessionId, botId: 'harbor-task' }
  const session = { sessionId: reservedSessionId, botId: 'B', title: 'Audit', delegatedFrom: { ...origin, hostId: 'host' } }
  const createStructuredAgent = vi.fn().mockResolvedValue({ ok: true, value: session })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])

  await run(
    {
      op: 'delegate',
      action: 'start',
      reservedSessionId,
      origin,
      botId: 'B',
      title: 'Audit',
      prompt: 'Check repo',
      safetyMode: 'plan'
    },
    { nodeId: 'host' }
  )
  expect(createStructuredAgent).toHaveBeenCalledWith(
    expect.objectContaining({
      reservedSessionId,
      defaultSafetyMode: 'plan'
    })
  )
})

it('uses the target Bot default for ordinary cross-host delegation', async () => {
  const createStructuredAgent = vi.fn().mockResolvedValue({
    ok: true, value: { sessionId: 'child', botId: 'B', title: 'test' }
  })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', homePath: '/tmp/b' }) },
    defaults: { list: () => [{ scope: 'bot', id: 'B', version: 1, values: { safetyMode: 'bypass' } }] },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await run({ op: 'delegate', action: 'start', botId: 'B', prompt: 'test',
    origin: { sessionId: 'parent', botId: 'A' }, safetyMode: 'plan' }, { nodeId: 'host' })
  expect(createStructuredAgent).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'bypass' }))
})

it('blocks nativeLaunchMode injection from non-task delegation while honoring task launch modes for paired harbor-task callers', async () => {
  const createStructuredAgent = vi.fn().mockResolvedValue({
    ok: true, value: { sessionId: 'child', botId: 'B', title: 'test' }
  })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await expect(
    run(
      {
        op: 'delegate',
        action: 'start',
        botId: 'B',
        prompt: 'test',
        nativeLaunchMode: { agent: 'codex', value: 'full-auto' },
        origin: { sessionId: 'parent', botId: 'A' }
      },
      { nodeId: 'host' }
    )
  ).rejects.toThrow('仅任务委派支持指定原厂启动模式')
  expect(createStructuredAgent).not.toHaveBeenCalled()

  await run(
    {
      op: 'delegate',
      action: 'start',
      botId: 'B',
      prompt: 'test',
      safetyMode: 'auto',
      origin: { sessionId: 'task', botId: 'harbor-task' }
    },
    { nodeId: 'host' }
  )
  expect(createStructuredAgent).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'auto' }))
})


it('allows an explicitly authorized personal task to use its selected engine mode on a trusted peer', async () => {
  const createStructuredAgent = vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'child', botId: 'B', title: 'test' } })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', safetyMode: 'plan', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await run({ op: 'delegate', action: 'start', botId: 'B', prompt: 'test', safetyMode: 'bypass',
    origin: { sessionId: 'task', botId: 'harbor-task' } }, { nodeId: 'host', trusted: true })
  expect(createStructuredAgent).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'bypass' }))
})

it('reports fatal states on delegate status probes and never masks approval, input or failure before a new turn', async () => {
  const origin = { sessionId: 'parent', botId: 'A' }
  const caller = { nodeId: 'host' }
  let currentSession: Record<string, unknown> = {
    sessionId: 'child',
    botId: null,
    title: 'Child',
    status: 'error',
    management: 'active',
    delegatedFrom: { ...origin, hostId: 'host' }
  }
  const run = nodeResources({
    botService: { list: () => [], get: () => undefined },
    workspaceService: { list: () => [] },
    sessionService: { getSession: () => currentSession, listSessions: () => [] },
    agentSupervisor: {
      lastAgentSeq: () => 12,
      pendingApprovalCount: () => 0,
      readLatestSummary: () => ({
        ok: true,
        value: {
          sessionId: 'child',
          title: 'Child',
          agentKind: 'codex',
          status: 'idle',
          turnId: 't-old',
          lastSeq: 12,
          assistantReply: 'previous reply',
          toolCount: 0
        }
      })
    },
    workers: {
      hasTurnAfter: () => false,
      execution: (s: { status: string }) => ({ status: s.status, pendingWork: false })
    }
  } as unknown as Parameters<typeof nodeResources>[0])

  // Probe on errored session with null botId reports failed instead of running and safely falls back botId.
  const probeFailed = await run({ op: 'delegate', action: 'status', sessionId: 'child', origin }, caller)
  expect(probeFailed).toMatchObject({
    sessionId: 'child',
    botId: 'unknown',
    beforeSeq: 12,
    status: 'failed'
  })

  // Probe on healthy idle session returns running + live cursor.
  currentSession = { ...currentSession, botId: 'B', status: 'idle' }
  const probeHealthy = await run({ op: 'delegate', action: 'status', sessionId: 'child', origin }, caller)
  expect(probeHealthy).toMatchObject({ sessionId: 'child', botId: 'B', beforeSeq: 12, status: 'running' })

  // With afterSeq > 0 and no new turn yet:
  // 1) idle session does NOT promote prior turn summary to completed.
  const idleNoNewTurn = await run({ op: 'delegate', action: 'status', sessionId: 'child', afterSeq: 10 }, caller)
  expect(idleNoNewTurn).toMatchObject({ status: 'running' })
  expect((idleNoNewTurn as { summary?: unknown }).summary).toBeUndefined()

  // 2) error / exited / waiting_approval / waiting_input are NOT masked as running.
  for (const [sessStatus, expected] of [
    ['error', 'failed'],
    ['exited', 'failed'],
    ['waiting_approval', 'waiting_approval'],
    ['waiting_input', 'waiting_input']
  ] as const) {
    currentSession = { ...currentSession, status: sessStatus }
    const res = await run({ op: 'delegate', action: 'status', sessionId: 'child', afterSeq: 10 }, caller)
    expect(res).toMatchObject({ status: expected })
  }
})

it('applies capped exponential backoff for uncertain follow-up polling and clears per host', () => {
  let nowMs = 1_000
  const backoff = createUncertainBackoff(() => nowMs)
  expect(backoff.shouldSkip('d1')).toBe(false)
  expect(backoff.recordRunning('d1', 'hostA')).toBe(1_500)
  expect(backoff.shouldSkip('d1', nowMs + 1_499)).toBe(true)
  expect(backoff.shouldSkip('d1', nowMs + 1_500)).toBe(false)

  const delays = [
    backoff.recordRunning('d1', 'hostA'),
    backoff.recordRunning('d1', 'hostA'),
    backoff.recordRunning('d1', 'hostA'),
    backoff.recordRunning('d1', 'hostA'),
    backoff.recordRunning('d1', 'hostA')
  ]
  expect(delays).toEqual([3_000, 6_000, 12_000, 24_000, 30_000])

  backoff.recordRunning('d2', 'hostB')
  backoff.clear('hostA')
  expect(backoff.shouldSkip('d1')).toBe(false)
  expect(backoff.shouldSkip('d2')).toBe(true)

  backoff.prune(new Set())
  expect(backoff.shouldSkip('d2')).toBe(false)
})

it('distinguishes explicit rejection from failure after publication and probes without resending', async () => {
  const caller = { nodeId: 'host' }
  const sessionId = 'sess_task_check'
  const origin = { botId: 'harbor-task', sessionId }
  const start = { op: 'delegate', action: 'start', reservedSessionId: sessionId, botId: 'B', prompt: 'test', origin } as const
  const probe = { op: 'delegate', action: 'status', sessionId, botId: 'B', origin, afterSeq: 0 } as const
  const session = { sessionId, botId: 'B', title: 'Test', status: 'error', management: 'active',
    delegatedFrom: { ...origin, hostId: caller.nodeId } }
  let published = false
  const createStructuredAgent = vi.fn().mockImplementation(async () => {
    published = createStructuredAgent.mock.calls.length === 2
    return { ok: false, error: { code: 'UNAVAILABLE', message: 'unavailable' } }
  })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex' }) },
    sessionService: { getSession: () => published ? session : undefined },
    agentSupervisor: { createStructuredAgent, readLatestSummary: () => ({ ok: false }) }
  } as unknown as Parameters<typeof nodeResources>[0])
  await expect(run(start, caller)).rejects.toBeInstanceOf(DelegateStartRejected)
  await expect(run(probe, caller)).resolves.toMatchObject({ status: 'failed', sessionState: 'missing' })
  await expect(run(start, caller)).rejects.not.toBeInstanceOf(DelegateStartRejected)
  for (const management of ['active', 'archived']) {
    session.management = management
    const status = await run(probe, caller)
    expect(status).toMatchObject({ status: 'failed', sessionState: management === 'active' ? 'present' : 'archived' })
    await expect(run(start, caller)).resolves.toEqual(status)
    await expect(run(probe, { nodeId: 'other' })).rejects.toThrow('无权')
    await expect(run({ ...probe, origin: { ...origin, sessionId: 'other' } }, caller)).rejects.toThrow('无权')
  }
  expect(createStructuredAgent).toHaveBeenCalledTimes(2)
})

it('returns a ledger delta and wakes local Bot scheduling after commit on the owning ledger peer', async () => {
  const from = 'a'.repeat(64)
  const to = 'b'.repeat(64)
  const source = createTaskService(':memory:', { nodeId: from })
  const target = createTaskService(':memory:', { nodeId: to })
  onTestFinished(() => { source.close(); target.close() })
  const task = source.command({ action: 'create', fields: { title: 'Shared', assigneeBotId: `@${to}/B` } })
  source.command({ action: 'start', id: task.id })
  const onTaskSynced = vi.fn(() => {
    expect(target.list()[0]).toMatchObject({ id: task.id, assigneeBotId: 'B', status: 'in_progress' })
    expect(target.list()[0]?.executionGrant).toBeUndefined()
    expect(target.readyForBot().map((t) => t.id)).toEqual([task.id])
  })
  const run = nodeResources({ tasks: target, onTaskSynced } as unknown as Parameters<typeof nodeResources>[0])
  const delta = source.exportSyncDelta({}, 500)
  const request = { op: 'taskSync', versionVector: delta.versionVector, mutations: delta.mutations } as const
  const caller = { nodeId: from, trusted: true, syncTasks: true } as const
  await expect(run(request, { nodeId: from, trusted: true, syncTasks: false })).rejects.toThrow('未开启')
  await expect(run(request, { nodeId: from, trusted: false, syncTasks: true })).rejects.toThrow('未授权')
  await expect(run(request, caller)).resolves.toMatchObject({ versionVector: delta.versionVector, mutations: [] })
  await run(request, caller)
  expect(onTaskSynced).toHaveBeenCalledOnce()
})
