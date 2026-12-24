import { DelegateStartRejected } from '../../../../server/nodes/index.js'
import { remoteTaskLaunch } from '../../../../server/bootstrap/internal/business-plugins.js'
import { NodeDelegateResult } from '@harbor/contracts'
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
import { execFileSync } from 'node:child_process'
import { createBusinessControl } from '../../../../server/bootstrap/internal/business-control.js'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type IAgentRegistry, type SessionRecord } from '@harbor/contracts'
import {
  createEventBus,
  createSqliteStorage,
  createTaskService,
  createWorkerService,
  type BotServiceOptions,
  type IAgentSupervisor
} from '@harbor/core'
import type { IPtyRuntime, IWorkspaceService } from '@harbor/contracts'
import type { ISessionService } from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createBusinessPlugins, type TaskBotLauncher } from '../../../../server/bootstrap/internal/business-plugins.js'
import { createPluginSlots } from '../../../../server/bootstrap/internal/plugin-slots.js'
import type { BusinessId } from '../../../../server/bootstrap/internal/business-runtime.js'

function fixture(enabled: BusinessId[], taskLauncher?: TaskBotLauncher, dir = mkdtempSync(join(tmpdir(), 'hb-business-'))) {
  const path = join(dir, 'state.db')
  const storage = createSqliteStorage(path)
  const eventBus = createEventBus()
  const workers = createWorkerService(path, eventBus)
  const { tasks, releases, bots } = createPluginSlots(
    dir,
    path,
    {
      storage,
      eventBus,
      botsRootDir: dir,
      sessionService: {} as BotServiceOptions['sessionService']
    },
    { listKinds: () => [] } as unknown as IAgentRegistry
  )
  const send = vi.fn<IAgentSupervisor['sendTurn']>()
  const scheduler = vi.spyOn(tasks, 'tick')
  const reports = vi.spyOn(workers.outbox, 'due')
  const hasLiveExecution = vi.fn(() => false)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution,
      taskLauncher,
      queue: {
        path,
        storage,
        send,
        session: (sessionId) =>
          ({
            sessionId,
            management: 'active',
            status: 'idle',
            agentMode: 'structured',
            ...(sessionId === 'p' ? { botId: 'b' } : { createdBySessionId: 'p', createdByBotId: 'b' })
          }) as SessionRecord
      }
    },
    enabled
  )
  let closed = false
  function shutdown() {
    if (closed) return
    closed = true
    host.close()
    releases.close()
    tasks.close()
    workers.close()
    storage.close()
  }
  onTestFinished(() => {
    shutdown()
    rmSync(dir, { recursive: true, force: true })
  })
  return { shutdown, dir, host, tasks, workers, eventBus, hasLiveExecution, scheduler, reports, send, releases, bots }
}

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

it('selects the builtin on uninstall without activating a disabled bot or its jobs', async () => {
  const { host, releases, reports, dir, bots } = fixture(['task', 'bot'])
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(dir, 'publisher.pem'), publicKey.export({ type: 'spki', format: 'pem' }))
  const backend =
    'export function createBotService(){return {' +
    Object.keys(bots)
      .map((key) => key + ':()=>["signed"]')
      .join(',') +
    '}}'
  const payload = JSON.stringify({ sdk: 1, protocol: 1, id: 'bot', version: '1.0.0', backend })
  const archive = JSON.stringify({
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64')
  })
  await releases.request({ action: 'install', archive })
  expect(bots.list()).toEqual(['signed'])
  host.setEnabled('bot', false)
  await releases.request({ action: 'uninstall', id: 'bot' })
  expect(bots.list()).toEqual([])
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
  const { dir, tasks, workers, eventBus, releases, host, reports, scheduler, hasLiveExecution } =
    fixture([])
  host.close()
  const notify = vi.fn()
  function boot() {
    return createBusinessControl(
      dir,
      releases.request,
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

it('hands off real SDK 1 bundles without changing the enabled set or mutating tasks', async () => {
  const { dir, host, releases, tasks, reports } = fixture(['task'])
  const key = join(dir, 'test-key')
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/plugins.mjs', ...args])
  run('keygen', key)
  writeFileSync(join(dir, 'publisher.pem'), readFileSync(key + '.pub'))
  const record = tasks.command({ action: 'create', fields: { title: 'Synthetic draft' } })
  for (const id of ['bot', 'task'] as const) {
    for (const [version, side] of [
      ['1.0.0', 'both'],
      ['1.0.1', 'frontend'],
      ['1.0.2', 'backend']
    ] as const) {
      const out = join(dir, id + '-' + version + '.harbor')
      run('build', id, version, side, '--key', key, '--out', out)
      await releases.request({ action: 'install', archive: readFileSync(out, 'utf8') })
      host.tick()
      expect(host.available('bot')).toBe(false)
      expect(tasks.list()).toMatchObject([{ id: record.id, version: record.version, status: 'todo' }])
    }
    await releases.request({ action: 'rollback', id })
    await releases.request({ action: 'uninstall', id })
    host.tick()
    expect(tasks.list()).toMatchObject([{ id: record.id, version: record.version, status: 'todo' }])
  }
  expect(reports).not.toHaveBeenCalled()
}, 30000)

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

it('does not count a conversation waiting for approval as a launch in progress', async () => {
  let finish!: () => void
  const approval = new Promise<void>(resolve => { finish = resolve })
  const kickoff = vi.fn(async () => {
    await approval
    return ok(undefined)
  })
  const { host, tasks } = fixture(['task', 'bot'], {
    maxRunning: 1,
    hasBot: () => true,
    isSessionRunning: () => false,
    startConversation: async (_, title) => ({ sessionId: title, kickoff })
  })
  for (const title of ['first', 'next']) {
    const created = tasks.command({ action: 'create', fields: { title, assigneeBotId: 'bot' } })
    tasks.command({ action: 'start', id: created.id })
  }
  host.tick()
  await vi.waitFor(() => expect(kickoff).toHaveBeenCalledTimes(1))
  host.tick()
  await vi.waitFor(() => expect(kickoff).toHaveBeenCalledTimes(2))
  finish()
})

it('passes full structured prompt context with upstream previews and cleans up orphan sessions on link race', async () => {
  const capturedPrompts: string[] = []
  let releaseStart!: () => void
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const cleanupSession = vi.fn()
  const kickoff = vi.fn(async () => ok(undefined))

  const { host, tasks } = fixture(['task', 'bot'], {
    hasBot: () => true,
    isSessionRunning: () => false,
    readSessionPreview: (sid) => (sid === 'dep-sess' ? 'Spec verified and merged.' : undefined),
    cleanupSession,
    startConversation: async (_botId, title, prompt) => {
      capturedPrompts.push(prompt)
      if (title === 'Race task') {
        await startGate
        return { sessionId: 'orphan-sess', kickoff }
      }
      return { sessionId: 'ok-sess', kickoff }
    }
  })

  const dep = tasks.command({
    action: 'create',
    fields: { title: 'Prepare API spec', sessionIds: ['dep-sess'] }
  })
  tasks.command({ action: 'complete', id: dep.id, note: 'OpenAPI v3 ready' })

  const main = tasks.command({
    action: 'create',
    fields: {
      title: 'Implement client',
      description: 'Generate typed SDK',
      assigneeBotId: 'bot_1',
      depends: [dep.id]
    }
  })
  tasks.command({ action: 'comment', id: main.id, note: 'Keep bundle small' })
  tasks.command({ action: 'start', id: main.id })
  host.tick()

  await vi.waitFor(() => expect(capturedPrompts).toHaveLength(1))
  expect(capturedPrompts[0]).toContain('# Implement client')
  expect(capturedPrompts[0]).toContain('## 任务描述\n\nGenerate typed SDK')
  expect(capturedPrompts[0]).toContain('## 补充备注\n\n- Keep bundle small')
  expect(capturedPrompts[0]).toContain('Prepare API spec — OpenAPI v3 ready')
  expect(capturedPrompts[0]).toContain('关联会话摘要：Spec verified and merged.')
  expect(capturedPrompts[0]).not.toContain(main.id)

  // Race: task is backlogged while startConversation is in-flight -> linkSession returns undefined -> cleanupSession runs and kickoff does NOT
  const raced = tasks.command({
    action: 'create',
    fields: { title: 'Race task', assigneeBotId: 'bot_1' }
  })
  tasks.command({ action: 'start', id: raced.id })
  host.tick()
  tasks.command({ action: 'backlog', id: raced.id })
  releaseStart()
  await vi.waitFor(() => expect(cleanupSession).toHaveBeenCalledWith('orphan-sess'))
  expect(kickoff).toHaveBeenCalledTimes(1)
})

it('forwards launchSafetyMode on remote Bot launch and records launchFailed to stop silent retries on error', async () => {
  const remoteHost = 'a'.repeat(64)
  const startRemoteConversation = vi
    .fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>()
    .mockRejectedValueOnce(new DelegateStartRejected('remote bot unavailable'))
    .mockResolvedValueOnce({ sessionId: 'remote-sess-1', hostName: 'BuildBox' })

  const { host, tasks } = fixture(['task', 'bot'], {
    localNodeId: () => 'b'.repeat(64),
    isLedgerPeer: () => false,
    isPeerOnline: () => true,
    peerName: () => 'BuildBox',
    hasBot: () => false,
    isSessionRunning: () => false,
    startConversation: async () => null,
    startRemoteConversation
  })

  const task = tasks.command({
    action: 'create',
    fields: {
      title: 'Remote audit',
      assigneeBotId: `@${remoteHost}/bot_remote`,
      launchSafetyMode: 'plan'
    }
  })
  tasks.command({ action: 'start', id: task.id })
  host.tick()

  await vi.waitFor(() =>
    expect(tasks.list()[0]).toMatchObject({
      status: 'todo',
      launchError: expect.stringContaining('remote bot unavailable')
    })
  )
  expect(startRemoteConversation).toHaveBeenCalledTimes(1)
  expect(startRemoteConversation).toHaveBeenCalledWith(
    remoteHost,
    'bot_remote',
    expect.stringMatching(/^sess_task_/),
    'Remote audit',
    'Remote audit',
    { safetyMode: 'plan', personalOwner: true }
  )

  // Subsequent ticks must NOT keep hammering the remote host while launchError is set
  host.tick()
  expect(startRemoteConversation).toHaveBeenCalledTimes(1)

  // Reopen retries and succeeds with safetyMode forwarded
  tasks.command({ action: 'reopen', id: task.id })
  host.tick()
  await vi.waitFor(() =>
    expect(tasks.list()[0]).toMatchObject({
      status: 'in_progress',
      sessionId: `@${remoteHost}/remote-sess-1`
    })
  )
  expect(startRemoteConversation).toHaveBeenCalledTimes(2)
})

it('blocks managed Bot and Worker callers from invoking task.* RPC methods at the dispatcher', async () => {
  const { host, tasks, workers, bots, eventBus } = fixture(['task', 'bot'])
  const rpc = createRpcDispatcher({
    tasks,
    workers,
    eventBus,
    botService: bots,
    agentSupervisor: {} as IAgentSupervisor,
    workspaceService: { list: () => [] } as unknown as IWorkspaceService,
    sessionService: {
      listSessions: () => [],
      getSession: (id: string) =>
        id === 'bot-sess'
          ? ({ sessionId: 'bot-sess', botId: 'bot_1', management: 'active' } as SessionRecord)
          : undefined
    } as unknown as ISessionService,
    admitBusiness: host.admit,
    ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => {
      throw Error('Unexpected metadata request')
    },
    onShutdown: () => {}
  })
  onTestFinished(() => rpc.dispose())

  const managedConn: DispatcherConnection = {
    id: 'managed-cli',
    transport: 'unix',
    clientKind: 'cli',
    managedAgent: true,
    managedSessionId: 'bot-sess',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close() {}
  }
  rpc.handler.onConnect(managedConn)

  const unbound = tasks.command({ action: 'create', fields: { title: 'Personal unbound task' } })

  const listRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't1',
    method: RPC_METHOD.TASK_LIST,
    params: {}
  })
  expect(listRes.error).toBeUndefined()
  expect(listRes.result).toEqual([])

  const scheduledCreateRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't2',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'create', fields: { title: 'Unauthorized scheduled bot task' }, at: Date.now() + 60_000 }
  })
  expect(scheduledCreateRes.error?.code).toBe('UNAUTHORIZED')

  const draftCreateRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't2b',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'create', fields: { title: 'Bot draft todo' } }
  })
  expect(draftCreateRes.error).toBeUndefined()
  expect(draftCreateRes.result).toMatchObject({
    title: 'Bot draft todo',
    status: 'todo',
    author: 'session:bot-sess'
  })

  const touchUnbound = await rpc.handler.onRpcRequest(managedConn, {
    id: 't3',
    method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'comment', id: unbound.id, note: 'Should be denied' }
  })
  expect(touchUnbound.error?.code).toBe('UNAUTHORIZED')

  const syncLogRes = await rpc.handler.onRpcRequest(managedConn, {
    id: 't4',
    method: RPC_METHOD.TASK_SYNC_LOG,
    params: {}
  })
  expect(syncLogRes.error?.code).toBe('UNAUTHORIZED')
  expect(tasks.list()).toHaveLength(2)
})

it.each(['active', 'archived'])('reopens the source journal and only probes a lost start reply (%s)', async management => {
  const hostId = 'a'.repeat(64)
  const caller = { nodeId: 'b'.repeat(64) }
  let child: SessionRecord | undefined
  const createStructuredAgent = vi.fn(async ({ reservedSessionId, delegatedFrom }) => {
    child = { sessionId: reservedSessionId, botId: 'B', title: 'Audit', delegatedFrom,
      management, status: 'waiting_input' } as SessionRecord
    return { ok: true, value: child }
  })
  const target = nodeResources({
    available: (id: string) => id === 'bot',
    botService: { get: () => ({ botId: 'B', agentKind: 'codex' }) },
    sessionService: { getSession: () => child },
    agentSupervisor: { createStructuredAgent, readLatestSummary: () => ({ ok: false }) }
  } as unknown as Parameters<typeof nodeResources>[0])
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_, botId, reservedSessionId, title, prompt) => {
      await target({ op: 'delegate', action: 'start', botId, reservedSessionId, title, prompt,
        origin: { botId: 'harbor-task', sessionId: reservedSessionId } }, caller)
      throw Error('connection lost after create')
    })
  const probeRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['probeRemoteConversation']>>(
    async (_, botId, sessionId) => {
      const result = NodeDelegateResult.parse(await target({ op: 'delegate', action: 'status',
        botId, sessionId, afterSeq: 0, origin: { botId: 'harbor-task', sessionId } }, caller))
      return remoteTaskLaunch(result, sessionId, botId)
    })
  const launcher: TaskBotLauncher = {
    localNodeId: () => caller.nodeId, isPeerOnline: () => true, hasBot: () => false,
    isSessionRunning: () => false, startConversation: async () => null,
    startRemoteConversation, probeRemoteConversation
  }
  const source = fixture(['task'], launcher)
  const task = source.tasks.command({ action: 'create', fields: { title: 'Audit', assigneeBotId: `@${hostId}/B` } })
  source.tasks.command({ action: 'start', id: task.id })
  source.host.tick()
  await vi.waitFor(() => expect(createStructuredAgent).toHaveBeenCalledOnce())
  await new Promise(resolve => setImmediate(resolve))
  expect(source.tasks.list()[0]?.status).toBe('in_progress')
  source.shutdown()
  // A transient miss after restart is not evidence that the original request failed.
  probeRemoteConversation.mockResolvedValueOnce(null)
  const uncertain = fixture(['task'], launcher, source.dir)
  uncertain.host.tick()
  await new Promise(resolve => setImmediate(resolve))
  uncertain.host.tick()
  expect(probeRemoteConversation).toHaveBeenCalledOnce()
  expect(uncertain.tasks.list()[0]).toMatchObject({ status: 'in_progress' })
  uncertain.shutdown()
  const restored = fixture(['task'], launcher, source.dir)
  restored.host.tick()
  const sid = `@${hostId}/${child!.sessionId}`
  await vi.waitFor(() => expect(restored.tasks.list()[0]).toMatchObject({
    status: 'in_progress', sessionId: sid,
    sessionRefs: { [sid]: { lastState: management === 'archived' ? 'exited' : 'waiting_input' } }
  }))
  restored.host.tick()
  expect(startRemoteConversation).toHaveBeenCalledOnce()
  expect(createStructuredAgent).toHaveBeenCalledOnce()
  expect(probeRemoteConversation).toHaveBeenCalledTimes(2)
})

it('keeps ambiguous legacy failures, missing sessions and mismatched identities unverified', () => {
  const old = NodeDelegateResult.parse({ sessionId: 's', botId: 'b', title: 't', beforeSeq: 0, status: 'failed' })
  expect(() => remoteTaskLaunch(old, 's', 'b')).toThrow()
  expect(() => remoteTaskLaunch({ ...old, sessionState: 'missing' }, 's', 'b')).toThrow()
  expect(() => remoteTaskLaunch({ ...old, status: 'running' }, 's', 'other')).toThrow()
  expect(remoteTaskLaunch({ ...old, sessionState: 'present' }, 's', 'b').lastState).toBe('error')
})

it('waits for local Bot capability and leaves ledger peer launches to the destination', async () => {
  const peer = 'a'.repeat(64)
  const startConversation = vi.fn(async () => ({ sessionId: 'local', kickoff: async () => ok(undefined) }))
  const startRemoteConversation = vi.fn(async () => null)
  const { tasks, host } = fixture(['task'], {
    localNodeId: () => 'b'.repeat(64), isLedgerPeer: id => id === peer, isPeerOnline: () => true,
    hasBot: () => true, isSessionRunning: () => false, startConversation, startRemoteConversation
  })
  for (const id of ['localBot', `@${peer}/remoteBot`]) {
    const task = tasks.command({ action: 'create', fields: { title: id, assigneeBotId: id } })
    tasks.command({ action: 'start', id: task.id })
  }
  host.tick()
  expect(startConversation).not.toHaveBeenCalled()
  host.setEnabled('bot', true)
  host.tick()
  await vi.waitFor(() => expect(tasks.list().some(task => task.sessionId === 'local')).toBe(true))
  expect(startConversation).toHaveBeenCalledOnce()
  expect(startRemoteConversation).not.toHaveBeenCalled()
})

it('uses per-run reservedSessionId for cross-host recurring runs so cycle 2 never collides with cycle 1', async () => {
  const peer = 'c'.repeat(64)
  let clock = Date.UTC(2026, 6, 1, 9, 0, 0)
  const reservedIds: string[] = []
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_hostId, _botId, reservedSessionId) => {
      reservedIds.push(reservedSessionId)
      return { sessionId: reservedSessionId, lastState: 'idle' }
    }
  )
  const dir = mkdtempSync(join(tmpdir(), 'harbor-rec-remote-'))
  const tasks = createTaskService(join(dir, 'tasks.db'), { nodeId: 'd'.repeat(64), now: () => clock })
  const eventBus = createEventBus()
  const workers = createWorkerService(join(dir, 'workers.db'), eventBus)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution: () => false,
      taskLauncher: {
        localNodeId: () => 'd'.repeat(64),
        isLedgerPeer: () => false,
        isPeerOnline: () => true,
        hasBot: () => false,
        isSessionRunning: () => false,
        startConversation: async () => null,
        startRemoteConversation
      },
      queue: {
        path: join(dir, 'queue.db'),
        storage: { readAgentHistory: () => ({ events: [], hasMore: false }) } as never,
        session: () => undefined,
        send: async () => ok(undefined)
      }
    },
    ['task']
  )
  onTestFinished(() => {
    host.close()
    tasks.close()
    workers.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const task = tasks.command({
    action: 'create',
    fields: { title: 'Remote nightly', assigneeBotId: `@${peer}/bot-r` },
    at: clock,
    recurrence: {
      mode: 'calendar',
      frequency: 'daily',
      interval: 1,
      timeOfDay: '09:00',
      timeZone: 'UTC',
      missedPolicy: 'catch_up_once'
    }
  })

  // Cycle 1
  host.tick()
  await vi.waitFor(() => expect(reservedIds).toHaveLength(1))
  await vi.waitFor(() => expect(tasks.list()[0]?.status).toBe('todo'))

  // Cycle 2 on next day gets a distinct per-run reservedSessionId!
  clock += 24 * 3_600_000
  host.tick()
  await vi.waitFor(() => expect(reservedIds).toHaveLength(2))
  expect(reservedIds[0]).toBe(`sess_task_${task.id}_slot-2026-07-01T09-00`)
  expect(reservedIds[1]).toBe(`sess_task_${task.id}_slot-2026-07-02T09-00`)
  expect(reservedIds[0]).not.toBe(reservedIds[1])
})

it('clamps surrogate-straddling titles (single & recurring), oversized cross-host prompts, and long hostName snapshots', async () => {
  const { buildTaskSessionTitle } = await import('../../../../server/bootstrap/internal/business-plugins.js')
  const { NodeOperation, TaskSessionSnapshotSchema } = await import('@harbor/contracts')
  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

  const singleTitle = buildTaskSessionTitle({
    title: `${'门'.repeat(118)}🚀单次任务长标题测试后缀`,
    runs: undefined,
    schedule: undefined
  })
  expect(singleTitle.length).toBeLessThanOrEqual(120)
  expect(hasLoneSurrogate(singleTitle)).toBe(false)

  // Recurring suffix is 14 chars (" · MM-DD HH:mm"), maxBase = 106 -> straddle emoji at index 104..105
  const cycleTitle = buildTaskSessionTitle({
    title: `${'周'.repeat(104)}🚀周期任务长标题测试后缀`,
    activeCycleRunId: 'slot-1',
    runs: [{ runId: 'slot-1', triggeredAtMs: Date.UTC(2026, 11, 24, 9, 30), status: 'running' }],
    schedule: {
      at: Date.UTC(2026, 11, 24, 9, 30),
      recurrence: { mode: 'calendar', frequency: 'daily', timeOfDay: '09:30', timeZone: 'UTC' }
    }
  })
  expect(cycleTitle.length).toBeLessThanOrEqual(120)
  expect(cycleTitle).toContain(' · 12-24 09:30')
  expect(hasLoneSurrogate(cycleTitle)).toBe(false)

  const peer = 'f'.repeat(64)
  let capturedCall: { title: string; prompt: string } | undefined
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_hostId, _botId, reservedSessionId, title, prompt) => {
      capturedCall = { title, prompt }
      // Verify the payload actually satisfies NodeOperation(op: 'delegate')!
      expect(
        NodeOperation.safeParse({
          op: 'delegate',
          action: 'start',
          reservedSessionId,
          botId: 'bot-r',
          title,
          prompt,
          origin: { botId: 'harbor-task', sessionId: reservedSessionId }
        }).success
      ).toBe(true)
      return {
        sessionId: reservedSessionId,
        hostName: '远端超长主机名称'.repeat(18),
        lastState: 'running'
      }
    }
  )

  const dir = mkdtempSync(join(tmpdir(), 'harbor-clamp-remote-'))
  const tasks = createTaskService(join(dir, 'tasks.db'), { nodeId: '1'.repeat(64) })
  const eventBus = createEventBus()
  const workers = createWorkerService(join(dir, 'workers.db'), eventBus)
  const host = createBusinessPlugins(
    {
      tasks,
      workers,
      eventBus,
      hasLiveExecution: () => false,
      taskLauncher: {
        localNodeId: () => '1'.repeat(64),
        isLedgerPeer: () => false,
        isPeerOnline: () => true,
        hasBot: () => false,
        isSessionRunning: () => false,
        startConversation: async () => null,
        startRemoteConversation
      },
      queue: {
        path: join(dir, 'queue.db'),
        storage: { readAgentHistory: () => ({ events: [], hasMore: false }) } as never,
        session: () => undefined,
        send: async () => ok(undefined)
      }
    },
    ['task']
  )
  onTestFinished(() => {
    host.close()
    tasks.close()
    workers.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const created = tasks.command({
    action: 'create',
    fields: {
      title: `打通生产门禁：Studio 改为消费统一契约包 ${'🚀门禁校验'.repeat(24)}`.slice(0, 156),
      description: '详细背景说明🚀'.repeat(1800),
      acceptance: '- [ ] 检查项🚀\n'.repeat(1100),
      assigneeBotId: `@${peer}/bot-r`
    }
  })
  tasks.command({ action: 'start', id: created.id, version: created.version })
  host.tick()

  await vi.waitFor(() => expect(capturedCall).toBeDefined())
  expect(capturedCall!.title.length).toBeLessThanOrEqual(120)
  expect(hasLoneSurrogate(capturedCall!.title)).toBe(false)
  expect(capturedCall!.prompt.length).toBeLessThanOrEqual(16_000)
  expect(hasLoneSurrogate(capturedCall!.prompt)).toBe(false)

  await vi.waitFor(() => {
    const row = tasks.list()[0]
    expect(row?.sessionIds?.length).toBe(1)
    const sid = row!.sessionIds![0]!
    const snap = row!.sessionRefs?.[sid]
    expect(snap).toBeDefined()
    expect(TaskSessionSnapshotSchema.safeParse(snap).success).toBe(true)
    expect(snap!.hostName!.length).toBeLessThanOrEqual(120)
  })
})

it('checks an already linked remote cycle without starting it again', async () => {
  const startRemoteConversation = vi.fn<NonNullable<TaskBotLauncher['startRemoteConversation']>>(
    async (_h, _b, sid) => ({ sessionId: sid, lastState: 'running' })
  )
  const probe = vi.fn(async (_host: string, _bot: string, sid: string) => ({
    sessionId: sid,
    lastState: 'idle' as const
  }))
  const { host, tasks } = fixture(['task', 'bot'], {
    localNodeId: () => 'b'.repeat(64),
    isLedgerPeer: () => false,
    isPeerOnline: () => true,
    hasBot: () => false,
    isSessionRunning: () => false,
    startConversation: async () => null,
    startRemoteConversation,
    probeRemoteConversation: probe
  })
  tasks.command({
    action: 'create',
    fields: { title: 'probe', assigneeBotId: '@' + 'a'.repeat(64) + '/B' },
    at: Date.now() - 1000,
    minutes: 60
  })
  host.tick()
  await vi.waitFor(() => expect(tasks.list()[0]?.launchSessionId).toBeTruthy())
  for (let i = 0; i < 4; i++) {
    host.tick()
    await new Promise((r) => setImmediate(r))
  }
  expect(startRemoteConversation).toHaveBeenCalledOnce()
  expect(probe).toHaveBeenCalledOnce()
  const done = tasks.list()[0]!
  expect(done.sessionRefs?.[done.launchSessionId!]?.lastState).toBe('idle')
  expect(tasks.list()[0]?.runs?.[0]?.status).toBe('done')
})
