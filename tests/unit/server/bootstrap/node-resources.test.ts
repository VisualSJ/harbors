import { it, expect, vi, onTestFinished } from 'vitest'
import { createTaskService } from '@harbor/core'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'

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

  await run({ op: 'task', command: { action: 'create', fields: { title: 'Remote item' } } })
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
    agentSupervisor: { createStructuredAgent }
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
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', safetyMode: 'bypass', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await run({ op: 'delegate', action: 'start', botId: 'B', prompt: 'test',
    origin: { sessionId: 'parent', botId: 'A' }, safetyMode: 'plan' }, { nodeId: 'host' })
  expect(createStructuredAgent).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'bypass' }))
})

it('retains task authorization checks for remote task delegation', async () => {
  const createStructuredAgent = vi.fn()
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', safetyMode: 'bypass', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await expect(run({ op: 'delegate', action: 'start', botId: 'B', prompt: 'test',
    origin: { sessionId: 'task', botId: 'harbor-task' } }, { nodeId: 'host' })).rejects.toThrow()
  expect(createStructuredAgent).not.toHaveBeenCalled()
})


it('allows an explicitly authorized personal task to use its selected engine mode on a trusted peer', async () => {
  const createStructuredAgent = vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'child', botId: 'B', title: 'test' } })
  const run = nodeResources({
    botService: { get: () => ({ botId: 'B', agentKind: 'codex', safetyMode: 'plan', homePath: '/tmp/b' }) },
    sessionService: { getSession: () => undefined },
    agentSupervisor: { createStructuredAgent }
  } as unknown as Parameters<typeof nodeResources>[0])
  await run({ op: 'delegate', action: 'start', botId: 'B', prompt: 'test', safetyMode: 'bypass',
    origin: { sessionId: 'task', botId: 'harbor-task' } }, { nodeId: 'host', fullTrust: true })
  expect(createStructuredAgent).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'bypass' }))
})
