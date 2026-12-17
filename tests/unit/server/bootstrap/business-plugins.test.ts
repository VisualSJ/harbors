import { once } from 'node:events'
import { WebSocket } from 'ws'
import { startWsTransport } from '../../../../server/transport-ws/index.js'
import { decodeJsonPayload, encodeJsonFrame, FRAME_KIND, FrameDecoder, PROTOCOL_VERSION, RPC_METHOD, type RpcResponse } from '@harbor/contracts'
import { execFileSync } from 'node:child_process'
import { createBusinessControl } from '../../../../server/bootstrap/internal/business-control.js'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ok, type IAgentRegistry, type SessionRecord } from '@harbor/contracts'
import {
  createEventBus, createSqliteStorage, createWorkerService, type BotServiceOptions,
  type IAgentSupervisor
} from '@harbor/core'
import type { IPtyRuntime, IWorkspaceService } from '@harbor/contracts'
import type { ISessionService } from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createBusinessPlugins } from '../../../../server/bootstrap/internal/business-plugins.js'
import { createPluginSlots } from '../../../../server/bootstrap/internal/plugin-slots.js'
import type { BusinessId } from '../../../../server/bootstrap/internal/business-runtime.js'

function fixture(enabled: BusinessId[]) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-business-'))
  const path = join(dir, 'state.db')
  const storage = createSqliteStorage(path)
  const eventBus = createEventBus()
  const workers = createWorkerService(path, eventBus)
  const start = vi.fn()
  const { tasks, releases, bots } = createPluginSlots(dir, path, {
    start, send: vi.fn(), inspect: vi.fn(), release: vi.fn()
  }, { storage, eventBus, botsRootDir: dir,
    sessionService: {} as BotServiceOptions['sessionService'] },
  { listKinds: () => [] } as unknown as IAgentRegistry)
  const send = vi.fn<IAgentSupervisor['sendTurn']>()
  const scheduler = vi.spyOn(tasks, 'tick')
  const reports = vi.spyOn(workers.outbox, 'due')
  const hasLiveExecution = vi.fn(() => false)
  const host = createBusinessPlugins({
    tasks, workers, eventBus, hasLiveExecution,
    queue: {
      path, storage, send,
      session: sessionId => ({
        sessionId, management: 'active', status: 'idle', agentMode: 'structured',
        ...(sessionId === 'p' ? { botId: 'b' } : { createdBySessionId: 'p', createdByBotId: 'b' })
      } as SessionRecord)
    }
  }, enabled)
  onTestFinished(() => {
    host.close()
    releases.close()
    tasks.close()
    workers.close()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, host, tasks, workers, eventBus, hasLiveExecution, scheduler, reports, start, send, releases, bots }
}

for (const task of [false, true]) for (const bot of [false, true]) {
  it(`runs only owned jobs on boot and repeated switches (task=${task}, bot=${bot})`, () => {
    const enabled: BusinessId[] = []
    if (task) enabled.push('task')
    if (bot) enabled.push('bot')
    const { host, scheduler, reports, tasks } = fixture(enabled)
    tasks.command({ action: 'track', session: 'p', fields: { bot: 'b', title: 'Synthetic goal' } })
    expect(host.context('p').includes('Synthetic goal')).toBe(task)
    host.tick()
    expect(scheduler).toHaveBeenCalledTimes(Number(task && bot))
    expect(reports).toHaveBeenCalledTimes(Number(bot))
    for (const id of ['task', 'bot'] as const) {
      host.setEnabled(id, false)
      host.setEnabled(id, false)
    }
    host.tick()
    expect(host.context('p')).not.toContain('Synthetic goal')
    for (const id of ['bot', 'task'] as const) {
      host.setEnabled(id, true)
      host.setEnabled(id, true)
    }
    host.tick()
    expect(scheduler).toHaveBeenCalledTimes(Number(task && bot) + 1)
    expect(reports).toHaveBeenCalledTimes(Number(bot) + 1)
  })
}

it('refuses to detach the current sender while its inert send is suspended', async () => {
  const { host, workers, send } = fixture(['bot'])
  const d = workers.start({
    workerSessionId: 'w', parentSessionId: 'p', botId: 'b', source: 'bot', requestId: 'one',
    beforeSeq: 0, title: 'Synthetic', binding: ''
  })
  workers.fail(d.dispatchId, 'fixture')
  workers.outbox.notify(d, 7, 'failed')
  let finish!: () => void
  send.mockImplementationOnce(async (_session, _content, options) => {
    expect(options?.beforeSend?.()).toBe(true)
    await new Promise<void>(resolve => { finish = resolve })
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
  const backend = 'export function createBotService(){return {' +
    Object.keys(bots).map(key => key + ':()=>["signed"]').join(',') + '}}'
  const payload = JSON.stringify({ sdk: 1, protocol: 1, id: 'bot', version: '1.0.0', backend })
  const archive = JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') })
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

it('keeps human review available without orchestration and refuses new automation before queueing', () => {
  const { host, tasks, start, hasLiveExecution } = fixture(['task'])
  const command = (input: Parameters<typeof tasks.command>[0]) => {
    const release = host.admit('task.change', input)
    try { return tasks.command(input) } finally { release?.() }
  }
  const { id } = command({ action: 'create', fields: { title: 'Manual' } })
  command({ action: 'take', id })
  const first = command({ action: 'submit', id, note: 'Draft' })
  command({ action: 'reject', id, version: first.version, note: 'Revise' })
  const second = command({ action: 'submit', id, note: 'Final' })
  expect(command({ action: 'accept', id, version: second.version }).status).toBe('done')
  const auto = command({ action: 'create', fields: { title: 'Scheduled', bot: 'b' } })
  for (const action of ['plan', 'start', 'workflow', 'schedule', 'resume'] as const)
    expect(() => command({ action, id: auto.id })).toThrow('No work queued')
  expect(() => host.admit('worker.start', {})).toThrow('unavailable')
  expect(() => host.admit('agent.create', { createdBySessionId: 'p' })).toThrow('unavailable')
  expect(() => host.admit('agent.sendTurn', { sessionId: 'w' })).toThrow('unavailable')
  for (const action of ['create', 'edit'])
    expect(() => host.admit('task.change', { action, minutes: 5 })).toThrow('No work queued')
  for (const action of ['pause', 'unschedule']) host.admit('task.change', { action })?.()
  host.setEnabled('bot', true)
  host.tick()
  expect(tasks.list().find(t => t.id === auto.id)?.status).toBe('todo')
  expect(start).not.toHaveBeenCalled()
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
    tasks, workers, eventBus, botService: bots, agentSupervisor: {} as IAgentSupervisor,
    workspaceService: { list: () => [] } as unknown as IWorkspaceService,
    sessionService: { listSessions: () => [], getSession: () => undefined } as unknown as ISessionService
  }
  const rpc = createRpcDispatcher({
    ...services, admitBusiness: host.admit,
    ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => { throw Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  onTestFinished(() => rpc.dispose())
  const conn: DispatcherConnection = {
    id: 'local', transport: 'ws', clientKind: 'frontend', capabilities: [],
    sendFrame: () => true, sendEvent: () => true, sendPtyData: () => true, close() {}
  }
  rpc.handler.onConnect(conn)
  const call = (method: string, params = {}) =>
    rpc.handler.onRpcRequest(conn, { id: 'test', method, params })
  const node = nodeResources({ ...services, admit: host.admit, available: host.available })
  const created = await call('task.change', { action: 'create', fields: { title: 'Example', bot: 'b' } })
  expect(created.error).toBeUndefined()
  const { id, version } = tasks.list()[0]!
  const command = { action: 'start' as const, id }
  expect((await call('task.change', command)).error?.code).toBe('UNAVAILABLE')
  expect((await call('worker.start')).error?.code).toBe('UNAVAILABLE')
  await expect(node({ op: 'task', command })).rejects.toThrow('No work queued')
  expect(tasks.list()[0]).toMatchObject({ version, status: 'todo' })
  host.setEnabled('task', false)
  expect((await call('task.list')).error?.code).toBe('UNAVAILABLE')
  expect(await node({ op: 'list' })).toMatchObject({ bots: [], tasks: [] })
  host.setEnabled('task', true)
  expect((await call('task.list')).result).toMatchObject([{ id, version }])
})

it('negotiates local control only, persists switches across boots and rejects stale or broken writes', async () => {
  const { dir, tasks, workers, eventBus, releases, host, reports, scheduler, hasLiveExecution } = fixture([])
  host.close()
  const notify = vi.fn()
  function boot() {
    return createBusinessControl(dir, releases.request, enabled => createBusinessPlugins({
      workers, tasks, eventBus, hasLiveExecution, queue: {
        path: join(dir, 'state.db'), storage: { latestAgentEvent: () => undefined },
        session: () => undefined, send: vi.fn()
      }
    }, enabled), notify)
  }
  let service = boot()
  const rpc = createRpcDispatcher({
    eventBus, tasks, workers, plugins: input => service.request(input),
    agentSupervisor: {} as IAgentSupervisor,
    sessionService: { listSessions: () => [] } as unknown as ISessionService,
    workspaceService: {} as IWorkspaceService, ptyRuntime: { onData: () => () => {} } as unknown as IPtyRuntime,
    getMetadata: () => { throw Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  onTestFinished(() => { rpc.dispose(); service.runtime.close() })
  const local: DispatcherConnection = {
    id: 'cli', transport: 'unix', clientKind: 'cli', capabilities: [],
    sendFrame: () => true, sendEvent: () => true, sendPtyData: () => true, close() {}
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
    return (reply.result as Row[]).find(r => r.id === id)!
  }
  const set = (row: Row, enabled: boolean) => ({
    action: 'setEnabled', businessVersion: 1, id: row.id, revision: row.revision,
    generation: row.business!.generation, enabled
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
    expect((await exchange(RPC_METHOD.HELLO, {
      protocolVersion: PROTOCOL_VERSION, token, clientKind: 'frontend', capabilities: []
    })).result).toMatchObject({ authenticated: true })
    expect((await exchange(RPC_METHOD.DAEMON_PLUGINS, disable)).error?.code).toBe('UNAUTHORIZED')
    expect(await get('bot')).toEqual(original)
  } finally {
    socket.terminate()
    await ws.value.close()
  }
  expect((await call(disable, remote)).error?.code).toBe('UNAUTHORIZED')
  expect((await call(disable, { ...remote, clientKind: 'cli' })).error?.code).toBe('UNAUTHORIZED')
  expect((await call(disable, { ...local, clientKind: 'frontend' })).error?.code).toBe('UNAUTHORIZED')
  for (const bad of [{ businessVersion: 2 }, { enabled: 'false' }, { id: 'chat' }, { revision: 'old' }, { extra: true }])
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
  for (const [task, bot] of [[true, false], [false, false], [false, true], [true, true]] as const) {
    for (const id of ['task', 'bot'] as const)
      expect((await call(set(await get(id), id === 'task' ? task : bot))).error).toBeUndefined()
    for (const cold of [false, true]) {
      if (cold) { service.runtime.close(); service = boot() }
      expect(service.runtime.available('task')).toBe(task)
      expect(service.runtime.available('bot')).toBe(bot)
      reports.mockClear()
      scheduler.mockClear()
      service.runtime.tick()
      expect(reports).toHaveBeenCalledTimes(Number(bot))
      expect(scheduler).toHaveBeenCalledTimes(Number(bot && task))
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

it('hands off real SDK 1 bundles without changing the enabled set or consuming a task', async () => {
  const { dir, host, releases, tasks, reports, start } = fixture(['task'])
  const key = join(dir, 'test-key')
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/plugins.mjs', ...args])
  run('keygen', key)
  writeFileSync(join(dir, 'publisher.pem'), readFileSync(key + '.pub'))
  const record = tasks.command({ action: 'create', fields: { title: 'Synthetic draft' } })
  for (const id of ['bot', 'task'] as const) {
    for (const [version, side] of [['1.0.0', 'both'], ['1.0.1', 'frontend'], ['1.0.2', 'backend']] as const) {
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
  expect(start).not.toHaveBeenCalled()
}, 30000)

it('allows independent Worker activity through a Task shutdown but retains the orchestration owner', () => {
  const { host, workers } = fixture(['task', 'bot'])
  const free = workers.start({ workerSessionId: 'w', parentSessionId: 'p', botId: 'b', title: 'independent',
    requestId: 'independent', source: 'bot', beforeSeq: 0, binding: '' })
  host.setEnabled('task', false)
  expect(workers.open('w')?.dispatchId).toBe(free.dispatchId)
  expect(() => host.setEnabled('bot', false)).toThrow('reconciliation')
  host.setEnabled('task', true)
  workers.fail(free.dispatchId, 'fixture')
  workers.start({ workerSessionId: 'w', parentSessionId: 'p', botId: 'b', title: 'bound',
    requestId: 'bound', source: 'bot', beforeSeq: 0, binding: '4/1' })
  expect(() => host.setEnabled('task', false)).toThrow('reconciliation')
  expect(host.available('task')).toBe(true)
})

it('keeps a bound report pending when the installed Task service is disabled', () => {
  const { host, tasks, workers, send } = fixture(['bot'])
  const policy = vi.spyOn(tasks, 'notificationReady')
  const dispatch = workers.start({ workerSessionId: 'w', parentSessionId: 'p', botId: 'b', title: 'bound',
    requestId: 'bound', source: 'bot', beforeSeq: 0, binding: '4/1' })
  workers.fail(dispatch.dispatchId, 'fixture')
  workers.outbox.notify(dispatch, 7, 'failed')
  host.tick()
  expect(policy).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(workers.outbox.due()).toMatchObject([{ dispatchId: dispatch.dispatchId, seq: 7 }])
})

it('contributes task instructions to the owning Bot only and withdraws them on disable', () => {
  const { host, tasks } = fixture(['task', 'bot'])
  expect(host.context('p')).toContain('harbor task suggest')
  expect(host.context('p')).not.toContain('harbor task submit')
  expect(host.context('w')).not.toContain('harbor task')
  tasks.command({ action: 'track', session: 'p', fields: { bot: 'b', title: 'Synthetic goal' } })
  expect(host.context('p')).toContain('harbor task submit')
  host.setEnabled('task', false)
  expect(host.context('p')).toContain('Discard')
  expect(host.context('p')).not.toContain('harbor task')
  host.setEnabled('task', true)
  expect(host.context('p').match(/harbor task submit/g)).toHaveLength(1)
})

it('holds task authority for linked sends and keeps unbound orchestration independent', () => {
  const { host, tasks } = fixture(['task', 'bot'])
  tasks.command({ action: 'track', session: 'p', fields: { bot: 'b', title: 'Original' } })
  const release = host.admit('agent.sendTurn', { sessionId: 'w', content: 'test' })
  expect(() => host.setEnabled('task', false)).toThrow('request in progress')
  release?.()
  host.setEnabled('task', false)
  for (const sessionId of ['w', 'p']) {
    expect(() => host.admit('agent.sendTurn', { sessionId, content: 'test', taskId: null })).toThrow('disabled')
    expect(host.admit('agent.sendTurn', { sessionId, interrupt: true, content: '' })).toBeUndefined()
  }
  expect(() => host.admit('agent.create', { createdBySessionId: 'p', taskId: null })).toThrow('disabled')
  for (const params of [{ parentSessionId: 'p' }, { fromBotSession: 'p', parentSessionId: 'other' }])
    expect(() => host.admit('worker.start', params)).toThrow('disabled')
  expect(() => host.admit('worker.send', { sessionId: 'w', taskId: null })).toThrow('disabled')
  expect(() => host.admit('agent.approve', { sessionId: 'w', decision: 'allow' })).toThrow('disabled')
  expect(host.admit('agent.approve', { sessionId: 'w', decision: 'deny' })).toBeUndefined()
  host.admit('agent.create', { createdBySessionId: 'other' })?.()
  expect(tasks.list()[0]?.runs).toEqual([])
})

it('does not attach a stale Worker notification to a later task on the same parent', () => {
  const { host, tasks, workers, eventBus } = fixture(['task', 'bot'])
  tasks.command({ action: 'track', session: 'p', fields: { bot: 'b', title: 'New' } })
  const d = workers.start({ workerSessionId: 'w', parentSessionId: 'p', botId: 'b', title: 'old',
    requestId: 'old', source: 'bot', beforeSeq: 0, binding: '42/1' })
  workers.fail(d.dispatchId, 'fixture', false, 8)
  const apply = vi.spyOn(tasks, 'workerTurn')
  eventBus.publish({ kind: 'agent', payload: { sessionId: 'p', workspaceId: 'ws', seq: 9,
    timestampMs: 10, event: { type: 'turn.started', turnId: 'late',
      workerNotice: { worker: 'w', seq: 8, dispatchId: d.dispatchId, title: 'old', outcome: 'failed' } } } })
  expect(apply).not.toHaveBeenCalled()
  expect(tasks.list()[0]?.phase).toBe('tracking')
  expect(host.available('task')).toBe(true)
})

it('isolates two host catalogs and rejects remote actions using the destination decision', async () => {
  function target(enabled: BusinessId[]) {
    const { host, tasks, workers, bots, start } = fixture(enabled)
    const node = nodeResources({
      admit: host.admit, available: host.available, tasks, workers, botService: bots,
      agentSupervisor: {} as IAgentSupervisor,
      workspaceService: { list: () => [] } as unknown as IWorkspaceService,
      sessionService: { listSessions: () => [], getSession: () => undefined } as unknown as ISessionService
    })
    return { host, tasks, node, start }
  }
  const a = target(['task'])
  const b = target(['bot'])
  const create = { op: 'task', command: { action: 'create', fields: { title: 'Test', bot: 'b' } } } as const
  await a.node(create)
  await expect(b.node(create)).rejects.toThrow('disabled')
  const id = a.tasks.list()[0]!.id
  await expect(a.node({ op: 'task', command: { action: 'start', id } })).rejects.toThrow('No work queued')
  expect(await b.node({ op: 'list' })).toMatchObject({ tasks: [] })
  b.host.setEnabled('task', true)
  await b.node(create)
  expect(b.tasks.list()[0]!.id).toBe(id)
  a.host.setEnabled('task', false)
  expect(await a.node({ op: 'list' })).toMatchObject({ tasks: [] })
  expect(await b.node({ op: 'list' })).toMatchObject({ tasks: [{ id, status: 'todo' }] })
  expect(a.start).not.toHaveBeenCalled()
  expect(b.start).not.toHaveBeenCalled()
})
