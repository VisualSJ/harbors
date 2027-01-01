import { once } from 'node:events'
import { WebSocket } from 'ws'
import { startWsTransport } from '../../../../server/transport-ws/index.js'
import {
  decodeJsonPayload,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  PROTOCOL_VERSION,
  RPC_METHOD,
  type RpcResponse
} from '@harbor/contracts'
import { createBusinessControl } from '../../../../server/bootstrap/internal/business-control.js'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok } from '@harbor/contracts'
import { type IAgentSupervisor } from '@harbor/core'
import type { IPtyRuntime, IWorkspaceService } from '@harbor/contracts'
import type { ISessionService } from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createBusinessPlugins } from '../../../../server/bootstrap/internal/business-plugins.js'
import type { BusinessId } from '../../../../server/bootstrap/internal/business-runtime.js'

import { fixture } from './business-fixture.js'

for (const task of [false, true])
  for (const bot of [false, true]) {
    it(`runs owned jobs independently with zero prompt injection (task=${task}, bot=${bot})`, () => {
      const enabled: BusinessId[] = []
      if (task) enabled.push('task')
      if (bot) enabled.push('bot')
      const { host, scheduler, reports, tasks } = fixture(enabled)
      tasks.command({ action: 'create', fields: { title: 'Personal item' } })
      expect(host.context('p')).toBe('')
      host.tick()
      expect(scheduler).toHaveBeenCalledTimes(Number(task))
      expect(reports).toHaveBeenCalledTimes(Number(bot))
      for (const id of ['task', 'bot'] as const) {
        host.setEnabled(id, false)
        host.setEnabled(id, false)
      }
      host.tick()
      for (const id of ['bot', 'task'] as const) {
        host.setEnabled(id, true)
        host.setEnabled(id, true)
      }
      host.tick()
      expect(scheduler).toHaveBeenCalledTimes(Number(task) + 1)
      expect(reports).toHaveBeenCalledTimes(Number(bot) + 1)
    })
  }

it('refuses to detach the current sender while its inert send is suspended', async () => {
  const { host, workers, send } = fixture(['bot'])
  const d = workers.start({
    workerSessionId: 'w',
    parentSessionId: 'p',
    botId: 'b',
    source: 'bot',
    requestId: 'one',
    beforeSeq: 0,
    title: 'Synthetic'
  })
  workers.fail(d.dispatchId, 'fixture')
  workers.outbox.notify(d, 7, 'failed')
  let finish!: () => void
  send.mockImplementationOnce(async (_session, _content, options) => {
    expect(options?.beforeSend?.()).toBe(true)
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    return ok(undefined)
  })
  host.tick()
  expect(() => host.setEnabled('bot', false)).toThrow('in progress')
  expect(host.available('bot')).toBe(true)
  host.tick()
  expect(send).toHaveBeenCalledTimes(1)
  finish()
  await Promise.resolve()
  await Promise.resolve()
  host.setEnabled('bot', false)
  host.setEnabled('bot', true)
  host.tick()
  expect(send).toHaveBeenCalledTimes(1)
})

it('serves built-in task and bot slots and rejects retired dynamic code bundle install/rollback', async () => {
  const { host, dir, reports } = fixture(['task', 'bot'])
  const { request } = createBusinessControl(dir, () => host)
  const status = await request({ action: 'status' })
  expect(status).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'task', revision: 'builtin', rollback: false }),
      expect.objectContaining({ id: 'bot', revision: 'builtin', rollback: false })
    ])
  )
  for (const action of ['install', 'restart', 'rollback', 'uninstall', 'assets']) {
    await expect(request({ action, id: 'bot' })).rejects.toThrow('retired')
  }
  host.setEnabled('bot', false)
  expect(host.available('bot')).toBe(false)
  host.tick()
  expect(reports).not.toHaveBeenCalled()
  host.setEnabled('bot', true)
  host.tick()
  expect(reports).toHaveBeenCalledTimes(1)
})

it('keeps the personal task board fully usable without orchestration and guards Bot execution independently', () => {
  const { host, tasks, hasLiveExecution } = fixture(['task'])
  const command = (input: Parameters<typeof tasks.command>[0]) => {
    const release = host.admit('task.change', input)
    try {
      return tasks.command(input)
    } finally {
      release?.()
    }
  }
  const { id } = command({ action: 'create', fields: { title: 'Manual todo' } })
  expect(command({ action: 'start', id }).status).toBe('in_progress')
  expect(command({ action: 'complete', id }).status).toBe('done')

  const rule = command({
    action: 'create',
    fields: { title: 'Daily standup' },
    at: 1_000,
    minutes: 60
  })
  expect(command({ action: 'pause', id: rule.id }).schedule?.paused).toBe(true)
  expect(command({ action: 'resume', id: rule.id }).schedule?.paused).toBeUndefined()

  expect(() => host.admit('settings.save', { scope: 'bot' })).toThrow('unavailable')
  expect(host.admit('settings.save', { scope: 'global' })).toBeUndefined()
  expect(() => host.admit('worker.start', {})).toThrow('unavailable')
  expect(() => host.admit('agent.create', { createdBySessionId: 'p' })).toThrow('unavailable')
  expect(() => host.admit('agent.sendTurn', { sessionId: 'w' })).toThrow('unavailable')

  host.setEnabled('bot', true)
  const release = host.admit('worker.start', {})
  expect(() => host.setEnabled('bot', false)).toThrow('request in progress')
  release?.()
  hasLiveExecution.mockReturnValueOnce(true)
  expect(() => host.setEnabled('bot', false)).toThrow('Bot session still active')
  expect(host.available('bot')).toBe(true)
  host.setEnabled('bot', false)

  host.setEnabled('task', false)
  expect(() => command({ action: 'create', fields: { title: 'Denied' } })).toThrow('disabled')
  expect(host.admit('agent.create', {})).toBeUndefined()
})

it('enforces target-host availability at the dispatcher and node operation boundaries', async () => {
  const { host, tasks, workers, bots, eventBus } = fixture(['task'])
  const services = {
    tasks,
    workers,
    eventBus,
    botService: bots,
    agentSupervisor: {} as IAgentSupervisor,
    workspaceService: { list: () => [] } as unknown as IWorkspaceService,
    sessionService: { listSessions: () => [], getSession: () => undefined } as unknown as ISessionService
  }
  const rpc = createRpcDispatcher({
    ...services,
    admitBusiness: host.admit,
    ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => {
      throw Error('Unexpected metadata request')
    },
    onShutdown: () => {}
  })
  onTestFinished(() => rpc.dispose())
  const conn: DispatcherConnection = {
    id: 'local',
    transport: 'ws',
    clientKind: 'frontend',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close() {}
  }
  rpc.handler.onConnect(conn)
  const call = (method: string, params = {}) =>
    rpc.handler.onRpcRequest(conn, { id: 'test', method, params })
  const node = nodeResources({ ...services, admit: host.admit, available: host.available })
  const created = await call('task.change', { action: 'create', fields: { title: 'Example' } })
  expect(created.error).toBeUndefined()
  const { id } = tasks.list()[0]!
  expect((await call('task.change', { action: 'start', id })).error).toBeUndefined()
  expect(tasks.list()[0]?.status).toBe('in_progress')
  expect((await call('worker.start')).error?.code).toBe('UNAVAILABLE')

  host.setEnabled('task', false)
  expect((await call('task.list')).error?.code).toBe('UNAVAILABLE')
  await expect(node({ op: 'task', command: { action: 'complete', id } })).rejects.toThrow('disabled')
  expect(await node({ op: 'list' })).toMatchObject({ bots: [], tasks: [] })

  host.setEnabled('task', true)
  expect((await call('task.list')).result).toMatchObject([{ id, status: 'in_progress' }])
})

it('negotiates local control only, persists switches across boots and rejects stale or broken writes', async () => {
  const { dir, tasks, workers, eventBus, host, reports, scheduler, hasLiveExecution } =
    fixture([])
  host.close()
  const notify = vi.fn()
  function boot() {
    return createBusinessControl(
      dir,
      (enabled) =>
        createBusinessPlugins(
          {
            workers,
            tasks,
            eventBus,
            hasLiveExecution,
            queue: {
              path: join(dir, 'state.db'),
              storage: { latestAgentEvent: () => undefined },
              session: () => undefined,
              send: vi.fn()
            }
          },
          enabled
        ),
      notify
    )
  }
  let service = boot()
  const rpc = createRpcDispatcher({
    eventBus,
    tasks,
    workers,
    plugins: (input) => service.request(input),
    agentSupervisor: {} as IAgentSupervisor,
    sessionService: { listSessions: () => [] } as unknown as ISessionService,
    workspaceService: {} as IWorkspaceService,
    ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => {
      throw Error('Unexpected metadata request')
    },
    onShutdown: () => {}
  })
  onTestFinished(() => {
    rpc.dispose()
    service.runtime.close()
  })
  const local: DispatcherConnection = {
    id: 'cli',
    transport: 'unix',
    clientKind: 'cli',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close() {}
  }
  const remote: DispatcherConnection = { ...local, id: 'remote', transport: 'ws', clientKind: 'frontend' }
  rpc.handler.onConnect(local)
  rpc.handler.onConnect(remote)
  const call = (params: object, connection = local) =>
    rpc.handler.onRpcRequest(connection, { id: 'control', method: 'daemon.plugins', params })
  type Row = { id: string; revision: string; business?: { enabled: boolean; generation: string } }
  const get = async (id: string, version = true) => {
    const reply = await call({ action: 'status', ...(version ? { businessVersion: 1 } : {}) })
    expect(reply.error).toBeUndefined()
    return (reply.result as Row[]).find((r) => r.id === id)!
  }
  const set = (row: Row, enabled: boolean) => ({
    action: 'setEnabled',
    businessVersion: 1,
    id: row.id,
    revision: row.revision,
    generation: row.business!.generation,
    enabled
  })
  expect((await get('bot', false)).business).toBeUndefined()
  const original = await get('bot')
  expect(original).toMatchObject({ revision: 'builtin', business: { enabled: true, execution: 1 } })
  const disable = set(original, false)
  const token = 'synthetic-' + randomUUID()
  const ws = await startWsTransport({ host: '127.0.0.1', port: 0, token, handler: rpc.handler })
  if (!ws.ok) throw Error(ws.error.message)
  const socket = new WebSocket(ws.value.wsUrl)
  try {
    await once(socket, 'open')
    const decoder = new FrameDecoder()
    const exchange = async (method: string, params: object) => {
      const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id: method, method, params })
      if (!frame.ok) throw Error(frame.error.message)
      const message = once(socket, 'message')
      socket.send(frame.value)
      const frames = decoder.push((await message)[0] as Buffer)
      if (!frames.ok || frames.value[0]?.kind !== FRAME_KIND.CTRL_RPC_RES) throw Error('Expected response')
      const reply = decodeJsonPayload<RpcResponse>(frames.value[0].payload)
      if (!reply.ok) throw Error(reply.error.message)
      return reply.value
    }
    expect(
      (
        await exchange(RPC_METHOD.HELLO, {
          compatTag: 'harbor.compat.v1',
          protocolVersion: PROTOCOL_VERSION,
          token,
          clientKind: 'frontend',
          capabilities: ['workbench-management-v1']
        })
      ).result
    ).toMatchObject({ authenticated: true })
    expect((await exchange(RPC_METHOD.DAEMON_PLUGINS, disable)).error?.code).toBe('UNAUTHORIZED')
    expect(await get('bot')).toEqual(original)
  } finally {
    socket.terminate()
    await ws.value.close()
  }
  expect((await call(disable, remote)).error?.code).toBe('UNAUTHORIZED')
  expect((await call(disable, { ...remote, clientKind: 'cli' })).error?.code).toBe('UNAUTHORIZED')
  expect((await call(disable, { ...local, clientKind: 'frontend' })).error?.code).toBe('UNAUTHORIZED')
  for (const bad of [
    { businessVersion: 2 },
    { enabled: 'false' },
    { id: 'chat' },
    { revision: 'old' },
    { extra: true }
  ])
    expect((await call({ ...disable, ...bad })).error).toBeDefined()
  hasLiveExecution.mockReturnValueOnce(true)
  expect((await call(disable)).error).toBeDefined()
  expect(await get('bot')).toEqual(original)
  expect((await call(disable)).error).toBeUndefined()
  expect((await call(disable)).error?.message).toContain('Stale')
  const off = await get('bot')
  expect(off.business).toMatchObject({ enabled: false, execution: null })
  expect((await call(set(off, false))).error).toBeUndefined()
  expect(await get('bot')).toEqual(off)
  expect(notify).toHaveBeenCalledTimes(1)
  for (const [task, bot] of [
    [true, false],
    [false, false],
    [false, true],
    [true, true]
  ] as const) {
    for (const id of ['task', 'bot'] as const)
      expect((await call(set(await get(id), id === 'task' ? task : bot))).error).toBeUndefined()
    for (const cold of [false, true]) {
      if (cold) {
        service.runtime.close()
        service = boot()
      }
      expect(service.runtime.available('task')).toBe(task)
      expect(service.runtime.available('bot')).toBe(bot)
      reports.mockClear()
      scheduler.mockClear()
      service.runtime.tick()
      expect(reports).toHaveBeenCalledTimes(Number(bot))
      expect(scheduler).toHaveBeenCalledTimes(Number(task))
    }
  }
  const path = join(dir, 'business-v1.json')
  const saved = readFileSync(path, 'utf8')
  writeFileSync(path, JSON.stringify({ ...JSON.parse(saved), generation: 'other-owner' }))
  expect(service.verifySelection).toThrow('Stale selection')
  expect((await call(set(await get('bot'), false))).error?.message).toContain('Stale selection')
  expect(service.runtime.available('bot')).toBe(true)
  writeFileSync(path, '{"version":2}')
  expect(boot).toThrow('unsupported')
  rmSync(path)
  mkdirSync(path)
  const old = await get('bot')
  expect((await call(set(old, false))).error).toBeDefined()
  expect(await get('bot')).toEqual(old)
  expect(service.runtime.available('bot')).toBe(true)
})

it('preserves task state and enabled set across legacy status checks', async () => {
  const { host, dir, tasks, reports } = fixture(['task'])
  const record = tasks.command({ action: 'create', fields: { title: 'Synthetic draft' } })
  const { request } = createBusinessControl(dir, () => host)
  expect(await request({ action: 'status' })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'task', revision: 'builtin' }),
      expect.objectContaining({ id: 'bot', revision: 'builtin' })
    ])
  )
  host.tick()
  expect(host.available('bot')).toBe(false)
  expect(tasks.list()).toMatchObject([{ id: record.id, version: record.version, status: 'todo' }])
  expect(reports).not.toHaveBeenCalled()
})

it('allows Worker activity and Bot sends completely untouched when Task plugin is disabled', () => {
  const { host, workers } = fixture(['task', 'bot'])
  const free = workers.start({
    workerSessionId: 'w',
    parentSessionId: 'p',
    botId: 'b',
    title: 'independent',
    requestId: 'independent',
    source: 'bot',
    beforeSeq: 0
  })
  host.setEnabled('task', false)
  expect(workers.open('w')?.dispatchId).toBe(free.dispatchId)
  expect(() => host.setEnabled('bot', false)).toThrow('reconciliation')
  for (const sessionId of ['w', 'p']) {
    const release = host.admit('agent.sendTurn', { sessionId, content: 'continue' })
    expect(release).toBeTypeOf('function')
    release?.()
  }
})

it('isolates two host catalogs and rejects remote actions using the destination decision', async () => {
  function target(enabled: BusinessId[]) {
    const { host, tasks, workers, bots } = fixture(enabled)
    const node = nodeResources({
      admit: host.admit,
      available: host.available,
      tasks,
      workers,
      botService: bots,
      agentSupervisor: {} as IAgentSupervisor,
      workspaceService: { list: () => [] } as unknown as IWorkspaceService,
      sessionService: { listSessions: () => [], getSession: () => undefined } as unknown as ISessionService
    })
    return { host, tasks, node }
  }
  const a = target(['task'])
  const b = target(['bot'])
  const create = { op: 'task', command: { action: 'create', fields: { title: 'Test' } } } as const
  await a.node(create)
  await expect(b.node(create)).rejects.toThrow('disabled')
  const id = a.tasks.list()[0]!.id
  await a.node({ op: 'task', command: { action: 'start', id } })
  expect(a.tasks.list()[0]?.status).toBe('in_progress')
  expect(await b.node({ op: 'list' })).toMatchObject({ tasks: [] })
  b.host.setEnabled('task', true)
  await b.node(create)
  const bId = b.tasks.list()[0]!.id
  expect(bId).not.toBe(id)
  a.host.setEnabled('task', false)
  expect(await a.node({ op: 'list' })).toMatchObject({ tasks: [] })
  expect(await b.node({ op: 'list' })).toMatchObject({ tasks: [{ id: bId, status: 'todo' }] })
})

it.each(['UNAVAILABLE', 'OUTCOME_UNKNOWN', 'TIMEOUT', 'throw'] as const)(
  'keeps the original conversation and requires manual retry after kickoff %s',
  async code => {
    const kickoff = vi.fn(async () => {
      if (code === 'throw') throw Error('disconnected')
      return { ok: false as const, error: { code, message: 'offline' } }
    })
    const { host, tasks } = fixture(['task', 'bot'], {
      hasBot: () => true,
      isSessionRunning: () => false,
      startConversation: async () => ({ sessionId: 'original', kickoff })
    })
    const task = tasks.command({ action: 'create', fields: { title: 'launch', assigneeBotId: 'bot' } })
    tasks.command({ action: 'start', id: task.id })
    host.tick()
    await vi.waitFor(() => expect(tasks.list()[0]).toMatchObject({
      status: 'todo', sessionId: 'original',
      launchError: expect.stringContaining(code === 'UNAVAILABLE' ? '发送失败' : '结果未知')
    }))
    host.tick()
    expect(kickoff).toHaveBeenCalledTimes(1)
    expect(tasks.readyForBot()).toEqual([])
    tasks.command({ action: 'reopen', id: task.id })
    expect(tasks.readyForBot()[0]?.id).toBe(task.id)
    expect(tasks.list()[0]?.launchError).toBeUndefined()
  }
)
