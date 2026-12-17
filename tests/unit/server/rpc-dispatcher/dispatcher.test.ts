import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createHarborError, err, ok, RPC_METHOD } from '@harbor/contracts'
import type {
  AgentEventEnvelope,
  AgentHistoryPage,
  IAgentRegistry,
  BotRecord,
  IPtyRuntime,
  IWorkspaceService,
  SessionId,
  SessionRecord
} from '@harbor/contracts'
import { createTaskService, createSqliteStorage, createAgentSupervisor, createBotService, createEventBus, createSessionService, type IAgentSupervisor } from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'

function createMemoryStorage() {
  const db = createSqliteStorage(':memory:')
  onTestFinished(() => db.close())
  return db
}

function createPtyStub(): IPtyRuntime {
  const live = new Set<SessionId>()
  return {
    create: async ({ sessionId, cwd, cols, rows }) => {
      live.add(sessionId)
      return ok({
        sessionId,
        snapshotAnsi: '',
        seq: 1,
        cols,
        rows,
        fgPgid: 100,
        title: 'zsh',
        cwd
      })
    },
    attach: async (sessionId) =>
      live.has(sessionId)
        ? ok({
            sessionId,
            snapshotAnsi: '',
            seq: 1,
            cols: 120,
            rows: 36,
            fgPgid: 100,
            title: 'zsh',
            cwd: '/tmp/ws'
          })
        : err(createHarborError('NOT_FOUND', 'not found')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: async (sessionId) => {
      if (!live.has(sessionId)) {
        return err(createHarborError('NOT_FOUND', 'not found'))
      }
      live.delete(sessionId)
      return ok(undefined)
    },
    inspectForeground: async () => err(createHarborError('NOT_FOUND', 'stub')),
    listSessionIds: () => [...live],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

function createConnection(id: string): DispatcherConnection {
  return {
    id,
    transport: 'ws',
    clientKind: 'frontend',
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {}
  }
}

it('validates bot.update, preserves the binding and broadcasts the committed profile to both clients', async () => {
  const original: BotRecord = {
    botId: 'bot-1', name: 'First', purpose: '', agentKind: 'generic',
    homePath: '/unused', createdAtMs: 1, updatedAtMs: 1
  }
  const storage = createMemoryStorage()
  storage.upsertBot!(original)
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const agentSupervisor = {} as IAgentSupervisor
  const botService = createBotService({ storage, eventBus, sessionService, botsRootDir: '/unused' })
  const dispatcher = createRpcDispatcher({
    ptyRuntime, workspaceService: {} as IWorkspaceService, sessionService, agentSupervisor, botService, eventBus,
    getMetadata: () => { throw new Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  const local = { ...createConnection('local'), sendEvent: vi.fn(() => true) }
  const remote = { ...createConnection('phone'), deviceId: 'approved', sendEvent: vi.fn(() => true) }
  try {
    dispatcher.handler.onConnect(local)
    dispatcher.handler.onConnect(remote)
    const update = (params: unknown) => dispatcher.handler.onRpcRequest(remote, {
      id: 'edit', method: RPC_METHOD.BOT_UPDATE, params
    })
    const edit = { botId: original.botId, name: 'Renamed', purpose: '' }
    for (const params of [{ ...edit, botId: '' }, { ...edit, name: ' ' }, { ...edit, purpose: null }]) {
      expect((await update(params)).error?.code).toBe('INVALID_ARGUMENT')
    }
    expect((await update({ ...edit, botId: 'missing' })).error?.code).toBe('NOT_FOUND')
    expect((await update({ ...edit, workerSafetyMode: 'always' })).error?.code).toBe('INVALID_ARGUMENT')
    const reply = await update({ ...edit, safetyMode: 'default', workerSafetyMode: 'auto', mainSessionId: 'other', homePath: '/other', agentKind: 'codex' })
    const stored = storage.getBot!(original.botId)
    expect(reply).toMatchObject({ id: 'edit', result: stored })
    expect(stored).toMatchObject({ ...edit, safetyMode: 'default', workerSafetyMode: 'auto', homePath: '/unused', agentKind: 'generic' })
    for (const client of [local, remote]) {
      expect(client.sendEvent).toHaveBeenCalledExactlyOnceWith({
        kind: 'bot', payload: { type: 'bot.updated', bot: stored }
      })
    }
  } finally {
    dispatcher.dispose()
    sessionService.dispose()
  }
})

describe('rpc-dispatcher TERMINAL_KILL', () => {
  it('rejects legacy removal before it can end a process or erase history', async () => {
    const storage = createMemoryStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const stopMock = vi.fn(async () => ok(undefined))
    const agentSupervisor = {
      stop: stopMock
    } as unknown as IAgentSupervisor
    const workspaceService = {} as unknown as IWorkspaceService

    const dispatcher = createRpcDispatcher({
      ptyRuntime,
      workspaceService,
      sessionService,
      agentSupervisor,
      eventBus,
      getMetadata: () => ({
        pid: 1,
        bootId: 'boot-1',
        protocolVersion: 1,
        socketPath: '/tmp/harbor.sock',
        wsUrl: 'ws://127.0.0.1:1234',
        startedAtMs: Date.now()
      }),
      onShutdown: () => {}
    })

    const conn = createConnection('conn-1')
    dispatcher.handler.onConnect(conn)

    const created = await sessionService.createTerminalSession({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const { sessionId } = created.value.session

    await dispatcher.handler.onRpcRequest(conn, {
      id: 'req-attach',
      method: RPC_METHOD.TERMINAL_ATTACH,
      params: { sessionId }
    })

    const res = await dispatcher.handler.onRpcRequest(conn, {
      id: 'req-kill-remove',
      method: RPC_METHOD.TERMINAL_KILL,
      params: { sessionId, remove: true }
    })

    expect(stopMock).not.toHaveBeenCalled()
    expect(res.error?.code).toBe('CONFLICT')
    expect(sessionService.getSession(sessionId)?.runtimeState).toBe('online')
    expect(ptyRuntime.listSessionIds()).toContain(sessionId)
    for (const method of [RPC_METHOD.SESSION_ARCHIVE, RPC_METHOD.SESSION_DELETE, RPC_METHOD.AGENT_HIBERNATE,
      RPC_METHOD.AGENT_SEND_TURN, RPC_METHOD.AGENT_APPROVE, RPC_METHOD.AGENT_SET_CONFIG]) {
      const denied = await dispatcher.handler.onRpcRequest(conn, {
        id: method, method, params: { sessionId, confirm: true, content: 'x', requestId: 'r',
          decision: 'allow', configId: 'mode', value: 'auto' }
      })
      expect(denied.error?.code).toBe('CONFLICT')
    }

    dispatcher.dispose()
    sessionService.dispose()
  })

  it('keeps existing killSession behavior when remove is omitted', async () => {
    const storage = createMemoryStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const stopMock = vi.fn(async () => ok(undefined))
    const agentSupervisor = {
      stop: stopMock
    } as unknown as IAgentSupervisor
    const workspaceService = {} as unknown as IWorkspaceService

    const dispatcher = createRpcDispatcher({
      ptyRuntime,
      workspaceService,
      sessionService,
      agentSupervisor,
      eventBus,
      getMetadata: () => ({
        pid: 1,
        bootId: 'boot-1',
        protocolVersion: 1,
        socketPath: '/tmp/harbor.sock',
        wsUrl: 'ws://127.0.0.1:1234',
        startedAtMs: Date.now()
      }),
      onShutdown: () => {}
    })

    const conn = createConnection('conn-1')
    dispatcher.handler.onConnect(conn)

    const created = await sessionService.createTerminalSession({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const { sessionId } = created.value.session

    const res = await dispatcher.handler.onRpcRequest(conn, {
      id: 'req-kill',
      method: RPC_METHOD.TERMINAL_KILL,
      params: { sessionId }
    })

    expect(stopMock).not.toHaveBeenCalled()
    expect(res).toMatchObject({
      id: 'req-kill',
      result: { sessionId, killed: true }
    })
    expect(sessionService.getSession(sessionId)?.status).toBe('exited')

    dispatcher.dispose()
    sessionService.dispose()
  })
})

describe('rpc-dispatcher LAN terminal ownership', () => {
  it('gates attach sizing, resize, binary input and flow, and resumes on controller disconnect', async () => {
    const storage = createMemoryStorage()
    const eventBus = createEventBus()
    const ptyRuntime = createPtyStub()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
    const attach = vi.spyOn(ptyRuntime, 'attach')
    const resize = vi.spyOn(ptyRuntime, 'resize')
    const write = vi.spyOn(ptyRuntime, 'write')
    const fenced = vi.spyOn(ptyRuntime, 'fencedWrite')
    const pause = vi.spyOn(ptyRuntime, 'pause')
    const resume = vi.spyOn(ptyRuntime, 'resume')
    const dispatcher = createRpcDispatcher({
      ptyRuntime, sessionService, eventBus,
      workspaceService: {} as IWorkspaceService,
      agentSupervisor: {} as IAgentSupervisor,
      getMetadata: () => { throw new Error('Unexpected metadata request') },
      onShutdown: () => {}
    })
    const { handler } = dispatcher
    try {
      const created = await sessionService.createTerminalSession({ workspaceId: 'ws', cwd: '/tmp/ws' })
      if (!created.ok) throw new Error(created.error.message)
      const { sessionId } = created.value.session
      const computer = createConnection('desktop')
      const phone = { ...createConnection('phone'), deviceId: 'phone' }
      const tab = { ...phone, id: 'tab' }
      const events = vi.spyOn(computer, 'sendEvent')
      for (const peer of [computer, phone, tab]) handler.onConnect(peer)
      const size = { cols: 40, rows: 20 }
      const call = (peer: DispatcherConnection, method: string, params: object = {}) =>
        handler.onRpcRequest(peer, { id: method, method, params: { sessionId, ...params } })
      const writeBoth = (peer: DispatcherConnection) => {
        const bytes = new Uint8Array([65])
        handler.onPtyWrite(peer, sessionId, bytes)
        handler.onPtyFencedWrite(peer, sessionId, 100, bytes)
      }
      await call(computer, RPC_METHOD.TERMINAL_ATTACH, { cols: 120, rows: 36 })
      expect(attach).toHaveBeenLastCalledWith(sessionId, 120, 36)
      const observer = await call(phone, RPC_METHOD.TERMINAL_ATTACH, size)
      expect(attach).toHaveBeenLastCalledWith(sessionId, undefined, undefined)
      expect(observer.result).toMatchObject({ control: { writable: false } })
      writeBoth(phone)
      handler.onPtyFlow(phone, sessionId, 'pause')
      expect((await call(phone, RPC_METHOD.TERMINAL_RESIZE, size)).error?.code).toBe('CONFLICT')
      expect(pause).not.toHaveBeenCalled()

      expect((await call(phone, RPC_METHOD.TERMINAL_CONTROL, { action: 'take' })).result)
        .toMatchObject({ writable: true, remoteControlled: true })
      for (const peer of [computer, tab]) {
        await call(peer, RPC_METHOD.TERMINAL_ATTACH, size)
        expect(attach).toHaveBeenLastCalledWith(sessionId, undefined, undefined)
        expect((await call(peer, RPC_METHOD.TERMINAL_RESIZE, size)).error?.code).toBe('CONFLICT')
        writeBoth(peer)
      }
      expect(write).not.toHaveBeenCalled()
      expect(fenced).not.toHaveBeenCalled()
      expect(resize).not.toHaveBeenCalled()

      writeBoth(phone)
      await call(phone, RPC_METHOD.TERMINAL_RESIZE, size)
      handler.onPtyFlow(phone, sessionId, 'pause')
      handler.onPtyFlow(tab, sessionId, 'resume')
      expect(write).toHaveBeenCalledTimes(1)
      expect(fenced).toHaveBeenCalledTimes(1)
      expect(resize).toHaveBeenCalledWith(sessionId, size.cols, size.rows)
      expect(pause).toHaveBeenCalledWith(sessionId)
      expect(resume).not.toHaveBeenCalled()

      handler.onDisconnect(phone)
      expect(resume).toHaveBeenCalledWith(sessionId)
      expect(events).toHaveBeenLastCalledWith({ kind: 'terminal', payload: expect.objectContaining({
        sessionId, writable: true, remoteControlled: false
      }) })
      writeBoth(phone)
      writeBoth(tab)
      writeBoth(computer)
      expect(write).toHaveBeenCalledTimes(2)
      expect(fenced).toHaveBeenCalledTimes(2)
      expect(ptyRuntime.listSessionIds()).toEqual([sessionId])
    } finally {
      dispatcher.dispose()
      sessionService.dispose()
    }
  })
})

it('replays only the missing events per session and supports the original shared cursor', async () => {
  const storage = createMemoryStorage()
  for (const sessionId of ['a', 'b', 'new']) {
    storage.upsertSession({
      sessionId, workspaceId: 'project', cwd: '/example', title: sessionId, agentMode: 'structured', agentKind: 'claude',
      status: 'idle', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
    })
    for (const seq of [1, 2]) storage.appendAgentEvent({
      sessionId, workspaceId: 'project', seq, timestampMs: seq,
      event: { type: 'turn.started', turnId: sessionId + seq, userPrompt: 'test' }
    })
  }
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const agentSupervisor = createAgentSupervisor({
    storage, ptyRuntime, sessionService, eventBus, agentRegistry: {} as IAgentRegistry
  })
  const dispatcher = createRpcDispatcher({
    ptyRuntime, sessionService, eventBus,
    workspaceService: {} as IWorkspaceService, agentSupervisor,
    getMetadata: () => { throw new Error('Unexpected metadata request') },
    onShutdown: () => {}
  })
  try {
    const local = createConnection('local')
    dispatcher.handler.onConnect(local)
    const read = async (params: object) => {
      const response = await dispatcher.handler.onRpcRequest(local, {
        id: 'r', method: RPC_METHOD.AGENT_SUBSCRIBE, params: { sessionId: 'all', ...params }
      })
      return (response.result as AgentEventEnvelope[]).map(e => e.sessionId + e.seq).sort()
    }
    expect(await read({ afterSeqBySession: { a: 1, b: 2 } })).toEqual(['a2', 'new1', 'new2'])
    expect(await read({ afterSeq: 1 })).toEqual(['a2', 'b2', 'new2'])
    expect(await read({ liveOnly: true })).toEqual([])
    for (let seq = 3; seq <= 501; seq++) storage.appendAgentEvent({
      sessionId: 'a', workspaceId: 'project', seq, timestampMs: seq,
      event: { type: 'session.status', status: 'idle' }
    })
    const oversized = await dispatcher.handler.onRpcRequest(local, {
      id: 'legacy', method: RPC_METHOD.AGENT_SUBSCRIBE, params: { sessionId: 'all' }
    })
    expect(oversized.error?.code).toBe('BACKPRESSURE')
  } finally {
    await agentSupervisor.dispose()
    dispatcher.dispose()
    sessionService.dispose()
  }
})

it('routes live events per connection, keeps paging read-only, and publishes only approval counts globally', async () => {
  const storage = createMemoryStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const agentSupervisor = createAgentSupervisor({
    storage, eventBus, ptyRuntime, sessionService, agentRegistry: {} as IAgentRegistry
  })
  const dispatcher = createRpcDispatcher({
    ptyRuntime, sessionService, eventBus, workspaceService: {} as IWorkspaceService, agentSupervisor,
    getMetadata: () => { throw new Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  const first = { ...createConnection('a'), deviceId: 'first', sendEvent: vi.fn(() => true) }
  const second = { ...createConnection('b'), deviceId: 'second', sendEvent: vi.fn(() => true) }
  const session: SessionRecord = {
    sessionId: 's', workspaceId: 'project', cwd: '/tmp', title: 'test', status: 'waiting_approval',
    agentMode: 'structured', agentKind: 'codex', cols: 80, rows: 24, createdAtMs: 0, updatedAtMs: 0
  }
  storage.upsertSession(session)
  storage.upsertSession({ ...session, sessionId: 'other' })
  const envelope = (seq: number, sessionId = 's'): AgentEventEnvelope => ({
    sessionId, workspaceId: 'project', timestampMs: seq, seq,
    event: { type: 'turn.started', turnId: 't' + seq, userPrompt: 'private' }
  })
  const call = (conn: DispatcherConnection, method: string, params: object) =>
    dispatcher.handler.onRpcRequest(conn, { id: method, method, params })
  const sub = RPC_METHOD.AGENT_SUBSCRIBE
  const history = RPC_METHOD.AGENT_HISTORY
  const target = { sessionId: 's' }
  for (const seq of [1, 2, 3]) storage.appendAgentEvent(envelope(seq))
  try {
    dispatcher.handler.onConnect(first)
    dispatcher.handler.onConnect(second)
    for (const params of [{}, { sessionId: 'all', liveOnly: true }]) {
      expect((await call(first, sub, params)).error?.code).toBe('UNAUTHORIZED')
    }
    for (const params of [{ limit: 0 }, { afterSeq: -1 }, { beforeSeq: 1, afterSeq: 2 }, { maxBytes: 1.5 }]) {
      expect((await call(first, history, { ...target, ...params })).error?.code).toBe('INVALID_ARGUMENT')
    }
    expect((await call(first, history, { sessionId: 'absent' })).error?.code).toBe('NOT_FOUND')
    const latest = (await call(first, sub, { ...target, paged: true, limit: 2 })).result as AgentHistoryPage
    expect(latest).toMatchObject({
      throughSeq: 3, fromSeq: 2, toSeq: 3, hasOlder: true, pendingApprovals: [], configOptions: []
    })
    const page = (await call(second, history, { ...target, beforeSeq: 2, throughSeq: 3 })).result as AgentHistoryPage
    expect(page.events).toEqual([envelope(1)])
    expect(page.pendingApprovals).toBeUndefined()
    const snapshot = vi.spyOn(agentSupervisor, 'readAgentHistory')
    const detail = 'x'.repeat(1024 * 1024)
    snapshot.mockReturnValueOnce({
      ...latest,
      pendingApprovals: [{
        ...envelope(3), event: { type: 'approval.requested', action: 'read', title: 'Approval', requestId: 'r', detail }
      }],
      configOptions: [{ type: 'select', id: 'mode', name: 'mode', description: detail, currentValue: 'x', options: [] }]
    })
    expect((await call(second, sub, { ...target, paged: true })).error?.code).toBe('BACKPRESSURE')
    snapshot.mockRestore()
    eventBus.publish({ kind: 'agent', payload: envelope(4, 'other') })
    eventBus.publish({ kind: 'agent', payload: envelope(4) })
    expect(first.sendEvent).toHaveBeenCalledExactlyOnceWith({ kind: 'agent', payload: envelope(4) })
    expect(second.sendEvent).not.toHaveBeenCalled()
    eventBus.publish({ kind: 'agent', payload: {
      ...envelope(5), event: { type: 'turn.started', turnId: 'huge', userPrompt: 'x'.repeat(2 * 1024 * 1024) }
    } })
    expect(first.sendEvent).toHaveBeenLastCalledWith({ kind: 'agent.historyGap', payload: { sessionId: 's', seq: 5 } })
    for (let i = 0; i < 2; ++i) {
      expect((await call(first, RPC_METHOD.AGENT_UNSUBSCRIBE, target)).result).toMatchObject({ unsubscribed: true })
    }
    eventBus.publish({ kind: 'agent', payload: envelope(6) })
    expect(first.sendEvent).toHaveBeenCalledTimes(2)
    expect(second.sendEvent).not.toHaveBeenCalled()

    vi.spyOn(agentSupervisor, 'pendingApprovalCount').mockImplementation(id => id === 's' ? 2 : 0)
    eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
    expect(second.sendEvent).toHaveBeenCalledExactlyOnceWith({
      kind: 'session', payload: { type: 'session.updated', session: { ...session, pendingApprovalCount: 2 } }
    })
    const listed = (await call(first, RPC_METHOD.SESSION_LIST, {})).result as SessionRecord[]
    expect(Object.fromEntries(listed.map(s => [s.sessionId, s.pendingApprovalCount]))).toEqual({ s: 2, other: 0 })
    const caught = (await call(first, sub, { ...target, paged: true, afterSeq: 2 })).result as AgentHistoryPage
    expect(caught.events).toEqual([envelope(3)])
    dispatcher.handler.onDisconnect(first)
    eventBus.publish({ kind: 'agent', payload: envelope(7) })
    expect(first.sendEvent).toHaveBeenCalledTimes(3)
  } finally {
    dispatcher.dispose()
    await agentSupervisor.dispose()
    sessionService.dispose()
  }
})

it('binds a project Worker to its conversation and rejects mismatched, missing or archived origins', async () => {
  const storage = createMemoryStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const agentSupervisor = {} as IAgentSupervisor
  const botService = createBotService({ storage, eventBus, sessionService, botsRootDir: '/unused' })
  storage.upsertBot!({
    botId: 'bot', name: 'Bot', purpose: '', agentKind: 'codex',
    homePath: '/unused', createdAtMs: 1, updatedAtMs: 1
  })
  const chat = sessionService.createAgentSessionRecord({
    sessionId: 'chat', workspaceId: '__harbor_bots__', botId: 'bot', agentKind: 'codex',
    agentMode: 'structured', cwd: '/unused', status: 'exited'
  })
  const tasks = createTaskService(':memory:', {
    start: vi.fn(), send: vi.fn(), release: vi.fn(), inspect: vi.fn()
  })
  onTestFinished(() => tasks.close())
  const dispatcher = createRpcDispatcher({
    tasks, ptyRuntime, sessionService, agentSupervisor, botService, eventBus,
    workspaceService: { get: () => ({ path: '/project' }) } as unknown as IWorkspaceService,
    getMetadata: () => { throw new Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  const client = createConnection('worker')
  dispatcher.handler.onConnect(client)
  const create = (extra = {}) => dispatcher.handler.onRpcRequest(client, {
    id: 'create', method: RPC_METHOD.AGENT_CREATE, params: {
      workspaceId: 'project', agentKind: 'codex', mode: 'pty', commandOverride: 'codex',
      createdBySessionId: chat.sessionId, ...extra
    }
  })
  try {
    for (const extra of [{ createdByBotId: 'other' }, { createdBySessionId: 'missing' }, { cwd: '/elsewhere' }]) {
      expect((await create(extra)).error?.code).toBe('INVALID_ARGUMENT')
    }
    expect((await create()).result).toMatchObject({
      createdByBotId: 'bot', createdBySessionId: chat.sessionId, workspaceId: 'project'
    })
    const terminal = sessionService.listSessions('project')[0]!.sessionId
    const write = vi.spyOn(ptyRuntime, 'write')
    const fenced = vi.spyOn(ptyRuntime, 'fencedWrite')
    function input() {
      const bytes = new Uint8Array([65])
      dispatcher.handler.onPtyWrite(client, terminal, bytes)
      dispatcher.handler.onPtyFencedWrite(client, terminal, 100, bytes)
    }
    input()
    expect(write).toHaveBeenCalledTimes(1)
    expect(fenced).toHaveBeenCalledTimes(1)
    const task = tasks.command({action:'track', session:chat.sessionId, fields:{title:'README',bot:'bot'}})
    const waiting = tasks.command({action:'update',event:'question',session:chat.sessionId,
      id:task.id,author:'bot',note:'Deploy?'})
    expect((await create()).error?.code).toBe('CONFLICT')
    const discussion = tasks.command({action:'discuss',session:chat.sessionId,
      id:task.id,version:waiting.version})
    expect((await create()).error?.code).toBe('CONFLICT')
    const blocked = await dispatcher.handler.onRpcRequest(client, {
      id:'blocked', method:RPC_METHOD.AGENT_SEND_TURN, params:{
        sessionId:sessionService.listSessions('project')[0]!.sessionId,
        content:'start'
      }
    })
    expect(blocked.error?.code).toBe('CONFLICT')
    expect(blocked.error?.message).toMatch(/D1@1.*decision.list/)
    input()
    expect(write).toHaveBeenCalledTimes(1)
    expect(fenced).toHaveBeenCalledTimes(1)
    tasks.command({action:'update',event:'resolved',session:chat.sessionId,id:task.id,
      version:discussion.version,decision:'D1',revision:1,note:'local'})
    tasks.command({action:'submit',id:task.id,note:'README report'})
    tasks.command({action:'comment',id:task.id,note:'现在情况如何？'})
    expect((await create()).error?.code).toBe('CONFLICT')
    const send = await dispatcher.handler.onRpcRequest(client, {
      id:'send', method: RPC_METHOD.AGENT_SEND_TURN, params:{
        sessionId:sessionService.listSessions('project')[0]!.sessionId,
        fromBotSession:chat.sessionId, content:'已验收，请合入'
      }
    })
    expect(send.error?.code).toBe('CONFLICT')
    expect(tasks.list()[0]).toMatchObject({ status: 'needs_me', attention: 'review' })
    expect((await sessionService.archiveSession(chat.sessionId)).ok).toBe(true)
    expect((await create()).error?.code).toBe('INVALID_ARGUMENT')
    expect(sessionService.listSessions('project')).toHaveLength(1)
  } finally {
    dispatcher.dispose()
    sessionService.dispose()
  }
})

it('resolves session-owned attachments, preserves decision requirements and references only successful turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rpc-'))
  const storage = createSqliteStorage(join(dir, 'state.db'))
  const attachments = storage.attachments
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  sessionService.registerRuntime({
    kind: 'structured', isLive: () => true, supportsInterrupt: () => true, stop: async () => ok(undefined)
  })
  for (const agentKind of ['codex', 'acp']) sessionService.createAgentSessionRecord({
    sessionId: agentKind, agentMode: 'structured', workspaceId: 'ws', agentKind, cwd: dir,
    status: 'idle', botId: 'bot'
  })
  const sendTurn = vi.fn<IAgentSupervisor['sendTurn']>().mockResolvedValue(ok(undefined))
  const approve = vi.fn().mockResolvedValue(ok(undefined))
  const agentSupervisor = { sendTurn, approve, pendingApprovalCount: () => 1, lastAgentSeq: () => 0 } as unknown as IAgentSupervisor
  const tasks = createTaskService(':memory:', {
    start: vi.fn(), send: vi.fn(), release: vi.fn(), inspect: vi.fn()
  })
  const dispatcher = createRpcDispatcher({
    attachments, tasks, eventBus, ptyRuntime, sessionService, agentSupervisor,
    workspaceService: {} as IWorkspaceService, getMetadata: () => { throw new Error() }, onShutdown: () => {}
  })
  const client = createConnection('chat')
  dispatcher.handler.onConnect(client)
  onTestFinished(() => {
    dispatcher.dispose()
    tasks.close()
    sessionService.dispose()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const send = (params: Record<string, unknown>) => dispatcher.handler.onRpcRequest(client, {
    id: 'send', method: RPC_METHOD.AGENT_SEND_TURN, params: { sessionId: 'codex', content: '', ...params }
  })
  const image = attachments.save('acp', 'x.jpg', '', Buffer.from('ffd8ff', 'hex'))!
  const file = attachments.save('codex', 'a.txt', '', Buffer.from('ok'))!
  const refs = [{ id: file.id }]
  for (const params of [{}, { attachments: [] }, { attachments: null }, { attachments: [file] },
    { attachments: Array(9).fill(refs[0]) }, { attachments: refs, interrupt: true },
    { attachments: [{ id: image.id }] }, { attachments: [{ id: 'missing' }] }])
    expect((await send(params)).error?.code).toBe('INVALID_ARGUMENT')
  const acp = { sessionId: 'acp', attachments: [{ id: image.id }] }
  expect((await send(acp)).error?.message).toContain('images')
  expect(sendTurn).not.toHaveBeenCalled()
  sessionService.updateAgentState('acp', { attachmentCapabilities: { images: true, files: false } })
  sendTurn.mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'offline')))
  expect((await send(acp)).error?.code).toBe('UNAVAILABLE')
  expect((await send({ attachments: refs })).error).toBeUndefined()
  expect(sendTurn).toHaveBeenCalledWith('codex', '', expect.objectContaining({
    attachments: [{ ...file, path: join(dir, 'chat-inputs', 'codex', file.id) }]
  }))
  const task = tasks.command({ action: 'track', session: 'codex', fields: { title: 'test', bot: 'bot' } })
  tasks.command({ action: 'update', event: 'question', session: 'codex', id: task.id, author: 'bot', note: 'Go?' })
  expect((await send({ attachments: refs, content: ' ' })).error?.message).toContain('decision')
  expect((await send({ attachments: refs, content: 'reply' })).error).toBeUndefined()
  expect(sendTurn).toHaveBeenLastCalledWith('codex', 'reply', expect.objectContaining({ decision: expect.anything(), readOnly: true }))
  attachments.cleanup(Date.now() + 86400001)
  expect(attachments.read('acp', image.id)).toBeUndefined()
  expect(attachments.read('codex', file.id)).toBeDefined()
  sessionService.updateAgentState('codex', { status: 'running' })
  expect((await send({ interrupt: true })).error).toBeUndefined()
  expect(sendTurn).toHaveBeenLastCalledWith('codex', '', { interrupt: true })
  const tracked = tasks.command({ action: 'track', session: 'acp', fields: { title: 'question', bot: 'bot' } })
  const waiting = tasks.command({ action: 'update', event: 'question', session: 'acp', id: tracked.id, author: 'bot', note: 'A?' })
  const ask = () => dispatcher.handler.onRpcRequest(client, {
    id: 'ask', method: RPC_METHOD.TASK_CHANGE,
    params: { action: 'ask', id: tracked.id, version: waiting.version, note: 'Why?' }
  })
  expect((await ask()).error).toBeUndefined()
  expect(sendTurn).toHaveBeenLastCalledWith('acp', 'Why?', expect.objectContaining({
    readOnly: true, decision: expect.objectContaining({ scope: [] })
  }))
  expect(tasks.list().find(t => t.id === tracked.id)?.phase).toBe('processing')
  expect((await ask()).error).toBeDefined()
  sessionService.updateAgentState('acp', {status:'waiting_approval'})
  sessionService.createAgentSessionRecord({
    sessionId: 'child', agentMode: 'structured', workspaceId: 'ws', agentKind: 'acp', cwd: dir,
    status: 'waiting_approval', createdBySessionId: 'acp', createdByBotId: 'bot'
  })
  const decide = (sessionId: string, decision: 'allow' | 'deny', requestId: string) =>
    dispatcher.handler.onRpcRequest(client, {
      id: requestId, method: RPC_METHOD.AGENT_APPROVE, params: { sessionId, requestId, decision }
    })

  // Only the live request on the asking conversation has an approval exception.
  expect((await decide('child', 'allow', 'nested')).error?.code).toBe('CONFLICT')
  sendTurn.mockClear()
  expect((await send({ sessionId: 'child', content: 'more work' })).error?.code).toBe('CONFLICT')
  expect(sendTurn).not.toHaveBeenCalled()
  expect(approve).not.toHaveBeenCalled()
  expect((await decide('child', 'deny', 'nested')).error).toBeUndefined()
  expect(approve).toHaveBeenCalledWith('child', 'nested', 'deny', undefined)
  expect((await decide('acp', 'allow', 'one')).error).toBeUndefined()
  expect(approve).toHaveBeenCalledWith('acp', 'one', 'allow', undefined)
  expect(tasks.list().find(t => t.id === tracked.id)?.discussion).toBe('A?')
})
