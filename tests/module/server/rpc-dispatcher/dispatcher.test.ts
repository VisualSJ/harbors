import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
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
import { createWorkspaceService, createTaskService, createSqliteStorage, createAgentSupervisor, createBotService, createEventBus, createSessionService, type IAgentSupervisor } from '@harbor/core'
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
  const remote = {
    ...createConnection('phone'),
    deviceId: 'approved',
    trusted: true,
    sendEvent: vi.fn(() => true)
  }
  const revoked = {
    ...createConnection('revoked'),
    deviceId: 'revoked-dev',
    trusted: false,
    sendEvent: vi.fn(() => true)
  }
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
    expect((await update({ ...edit, safetyMode: 'always' })).error?.code).toBe('INVALID_ARGUMENT')
    expect(
      (await dispatcher.handler.onRpcRequest(revoked, {
        id: 'edit-revoked',
        method: RPC_METHOD.BOT_UPDATE,
        params: { ...edit, safetyMode: 'bypass' }
      })).error?.code
    ).toBe('UNAUTHORIZED')
    const reply = await dispatcher.handler.onRpcRequest(remote, {
      id: 'edit',
      method: RPC_METHOD.BOT_UPDATE,
      params: { ...edit, safetyMode: 'bypass', mainSessionId: 'other', homePath: '/other', agentKind: 'codex' }
    })
    const stored = storage.getBot!(original.botId)
    expect(reply).toMatchObject({ id: 'edit', result: stored })
    expect(stored).toMatchObject({ ...edit, homePath: '/unused', agentKind: 'generic' })
    expect(storage.defaults.list().find((r) => r.scope === 'bot' && r.id === original.botId)?.values.safetyMode).toBe('bypass')
    for (const client of [local, remote]) {
      expect(client.sendEvent.mock.calls).toEqual([
        [{ kind: 'settings', payload: { type: 'settings.changed' } }],
        [{ kind: 'bot', payload: { type: 'bot.updated', bot: stored } }]
      ])
    }
  } finally {
    dispatcher.dispose()
    sessionService.dispose()
  }
})

describe('rpc-dispatcher TERMINAL_KILL', () => {
  async function openTerminal() {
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

    onTestFinished(() => {
      dispatcher.dispose()
      sessionService.dispose()
    })
    const conn = createConnection('conn-1')
    dispatcher.handler.onConnect(conn)

    const created = await sessionService.createTerminalSession({
      workspaceId: 'ws_1',
      cwd: '/tmp/ws'
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw Error(created.error.message)
    const { sessionId } = created.value.session
    return { dispatcher, conn, stopMock, sessionId, sessionService, ptyRuntime }
  }

  it('rejects legacy removal before it can end a process or erase history', async () => {
    const { dispatcher, conn, stopMock, sessionId, sessionService, ptyRuntime } = await openTerminal()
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
  })

  it('keeps existing killSession behavior when remove is omitted', async () => {
    const { dispatcher, conn, stopMock, sessionId, sessionService } = await openTerminal()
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
      const phone = {
        ...createConnection('phone'),
        deviceId: 'phone',
        trusted: true
      }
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
  const first = {
    ...createConnection('a'),
    deviceId: 'first',
    trusted: true,
    sendEvent: vi.fn(() => true)
  }
  const second = {
    ...createConnection('b'),
    deviceId: 'second',
    trusted: true,
    sendEvent: vi.fn(() => true)
  }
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
  const tasks = createTaskService(':memory:')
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
    const task = tasks.command({ action: 'create', fields: { title: 'README' } })
    tasks.command({ action: 'start', id: task.id })
    tasks.command({ action: 'comment', id: task.id, note: '现在情况如何？' })
    expect(tasks.list()[0]).toMatchObject({ status: 'in_progress' })
    expect((await sessionService.archiveSession(chat.sessionId)).ok).toBe(true)
    expect((await create()).error?.code).toBe('INVALID_ARGUMENT')
    expect(sessionService.listSessions('project')).toHaveLength(1)
  } finally {
    dispatcher.dispose()
    sessionService.dispose()
  }
})

it('resolves session-owned attachments and references only successful turns', async () => {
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
  const tasks = createTaskService(':memory:')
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
  expect((await send({ attachments: refs, content: 'reply' })).error).toBeUndefined()
  attachments.cleanup(Date.now() + 86400001)
  expect(attachments.read('acp', image.id)).toBeUndefined()
  expect(attachments.read('codex', file.id)).toBeDefined()
  sessionService.updateAgentState('codex', { status: 'running' })
  expect((await send({ interrupt: true })).error).toBeUndefined()
  expect(sendTurn).toHaveBeenLastCalledWith('codex', '', { interrupt: true })

  sessionService.updateAgentState('acp', { status: 'waiting_approval' })
  sessionService.createAgentSessionRecord({
    sessionId: 'child', agentMode: 'structured', workspaceId: 'ws', agentKind: 'acp', cwd: dir,
    status: 'waiting_approval', createdBySessionId: 'acp', createdByBotId: 'bot'
  })
  const decide = (sessionId: string, decision: 'allow' | 'deny', requestId: string) =>
    dispatcher.handler.onRpcRequest(client, {
      id: requestId, method: RPC_METHOD.AGENT_APPROVE, params: { sessionId, requestId, decision }
    })
  expect((await decide('child', 'deny', 'nested')).error).toBeUndefined()
  expect(approve).toHaveBeenCalledWith('child', 'nested', 'deny', undefined)
  expect((await decide('acp', 'allow', 'one')).error).toBeUndefined()
  expect(approve).toHaveBeenCalledWith('acp', 'one', 'allow', undefined)
})

it('reports distinct errors for missing botId vs >120-char title in bot.createSession and normalizes session titles for rename', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-bot-title-'))
  const storage = createSqliteStorage(join(dir, 'state.db'))
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const botService = createBotService({
    storage,
    sessionService,
    eventBus,
    botsRootDir: join(dir, 'bots')
  })
  const createdBot = await botService.create({ name: 'ReleaseBot', agentKind: 'codex' })
  expect(createdBot.ok).toBe(true)
  const botId = createdBot.ok ? createdBot.value.botId : ''

  const dispatcher = createRpcDispatcher({
    botService,
    eventBus,
    ptyRuntime,
    sessionService,
    agentSupervisor: { pendingApprovalCount: () => 0 } as unknown as IAgentSupervisor,
    workspaceService: {} as IWorkspaceService,
    getMetadata: () => {
      throw new Error()
    },
    onShutdown: () => {}
  })
  const client = createConnection('bot-title-client')
  dispatcher.handler.onConnect(client)
  onTestFinished(() => {
    dispatcher.dispose()
    sessionService.dispose()
    storage.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const missingBot = await dispatcher.handler.onRpcRequest(client, {
    id: 'missing-bot',
    method: RPC_METHOD.BOT_CREATE_SESSION,
    params: { botId: '   ', title: 'Valid title' }
  })
  expect(missingBot.error).toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: 'botId is required'
  })

  const longTitle = await dispatcher.handler.onRpcRequest(client, {
    id: 'long-title',
    method: RPC_METHOD.BOT_CREATE_SESSION,
    params: { botId, title: '门'.repeat(121) }
  })
  expect(longTitle.error).toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: 'Conversation title must not exceed 120 characters'
  })

  // Whitespace-padded 120-char title passes cleanly after trim
  const paddedOk = await dispatcher.handler.onRpcRequest(client, {
    id: 'padded-ok',
    method: RPC_METHOD.BOT_CREATE_SESSION,
    params: { botId, title: `  ${'门'.repeat(120)}  ` }
  })
  expect(paddedOk.error).toBeUndefined()

  // Direct sessionService creation clamps >120-char surrogate-straddling titles so rename stays valid
  const directAgent = sessionService.createAgentSessionRecord({
    workspaceId: 'ws_1',
    cwd: dir,
    agentMode: 'structured',
    agentKind: 'codex',
    title: `${'甲'.repeat(118)}🚀超长标题`
  })
  expect(directAgent.title.length).toBeLessThanOrEqual(120)
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(directAgent.title)).toBe(false)
  const renamed = await sessionService.renameSession(directAgent.sessionId, directAgent.title)
  expect(renamed.ok).toBe(true)
})

it('projects updatedAt from the latest history timestamp before compact task.list strips history', async () => {
  let clock = 1_000
  const storage = createMemoryStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const tasks = createTaskService(':memory:', { now: () => clock })
  const dispatcher = createRpcDispatcher({
    tasks,
    eventBus,
    ptyRuntime,
    sessionService,
    agentSupervisor: {} as IAgentSupervisor,
    workspaceService: {} as IWorkspaceService,
    getMetadata: () => {
      throw new Error('Unexpected metadata request')
    },
    onShutdown: () => {}
  })
  const conn = createConnection('tasks-compact')
  dispatcher.handler.onConnect(conn)
  onTestFinished(() => {
    dispatcher.dispose()
    tasks.close()
    sessionService.dispose()
  })

  const older = tasks.command({ action: 'create', fields: { title: 'Old task completed late' } })
  clock = 5_000
  const newer = tasks.command({ action: 'create', fields: { title: 'Newer task untouched' } })
  clock = 9_500
  tasks.command({ action: 'complete', id: older.id })

  const compactReply = await dispatcher.handler.onRpcRequest(conn, {
    id: 'list-compact',
    method: RPC_METHOD.TASK_LIST,
    params: { compact: true, selected: newer.id }
  })
  expect(compactReply.error).toBeUndefined()
  const list = compactReply.result as import('@harbor/contracts').TaskRecord[]
  const projectedOlder = list.find((t) => t.id === older.id)!
  const projectedNewer = list.find((t) => t.id === newer.id)!
  expect(projectedOlder.history).toEqual([])
  expect(projectedOlder.created).toBe(1_000)
  expect(projectedOlder.updatedAt).toBe(9_500)
  expect(projectedNewer.history).not.toEqual([])
  expect(projectedNewer.updatedAt).toBe(5_000)
})

it('requires transport provenance to enable direct and strips nested network data at RPC egress', async () => {
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage: createMemoryStorage(), eventBus, ptyRuntime })
  const status = {
    directEnabled: false, lanUrls: ['http://192.168.1.5'], lanInterfaces: [{ name: 'en4', address: '192.168.1.5' }],
    devices: [{ ip: 'fd00::1' }], upstreams: [{ url: 'wss://private.local', lastError: 'failed on en4' }],
    peers: [{ address: '192.168.1.5', nested: { relatedAddress: '192.168.1.5' } }]
  }
  const onHubRequest = vi.fn(async () => ok(status))
  const metadata = {
    pid: 9, bootId: 'boot-9', protocolVersion: 1, startedAtMs: 123,
    wsUrl: 'ws://192.168.1.5:4311/ws', socketPath: '/private/fixture.sock'
  }
  const dispatcher = createRpcDispatcher({
    ptyRuntime, workspaceService: {} as IWorkspaceService, sessionService, agentSupervisor: {} as IAgentSupervisor,
    botService: createBotService({ storage: createMemoryStorage(), eventBus, sessionService, botsRootDir: '/unused' }),
    eventBus, onHubRequest, onNodeRequest: async () => status,
    getMetadata: () => metadata, onShutdown() {}
  })
  onTestFinished(() => dispatcher.dispose())
  const local = { ...createConnection('local'), localAdminSource: true }
  const remote = { ...local, trusted: true, deviceId: 'device' }
  const daemon = (conn: DispatcherConnection) => dispatcher.handler.onRpcRequest(conn, {
    id: 'daemon', method: RPC_METHOD.DAEMON_STATUS, params: {}
  })
  expect((await daemon(local)).result).toMatchObject(metadata)
  expect((await daemon(remote)).result).toEqual({
    running: true, protocolVersion: 1, startedAtMs: 123, activeSessions: 0, activePtySessions: 0
  })
  const set = (conn: DispatcherConnection, enabled: boolean) => dispatcher.handler.onRpcRequest(conn, {
    id: 'direct', method: RPC_METHOD.HUB_MANAGE, params: { action: 'setDirect', enabled }
  })
  for (const conn of [remote, { ...remote, deviceId: 'peer-host' }, { ...local, managedAgent: true }, createConnection('unknown')]) {
    expect((await set(conn, true)).error?.code).toBe('UNAUTHORIZED')
  }
  expect(onHubRequest).not.toHaveBeenCalled()
  expect((await set(local, true)).result).toMatchObject({ ...status, canEnableDirect: true })
  for (const reply of [await set(remote, false), ...await Promise.all([RPC_METHOD.HUB_STATUS, RPC_METHOD.NODE_STATUS]
    .map(method => dispatcher.handler.onRpcRequest(remote, { id: 'status', method, params: {} })))]) {
    expect(reply.result).toMatchObject({ canEnableDirect: false, lanUrls: [] })
    // Random trace UUIDs can contain "fd00". Match the IPv6 prefix including its separator.
    expect(JSON.stringify(reply)).not.toMatch(/192\.168|fd00:|en4|private\.local/)
  }
})

it('binds task and module restrictions to the authenticated workbench connection only', async () => {
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage: createMemoryStorage(), eventBus, ptyRuntime })
  const tasks = createTaskService(':memory:')
  const onTasksChanged = vi.fn()
  const plugins = vi.fn(async () => [{ id: 'task', revision: 'private' }])
  const manageAgentPlugins = vi.fn()
  const dispatcher = createRpcDispatcher({
    tasks, onTasksChanged, plugins, manageAgentPlugins, eventBus, ptyRuntime, sessionService,
    agentSupervisor: {} as IAgentSupervisor, workspaceService: {} as IWorkspaceService,
    getMetadata: () => { throw Error('unexpected') }, onShutdown: () => {}
  })
  onTestFinished(() => { dispatcher.dispose(); tasks.close(); sessionService.dispose() })
  const shell: DispatcherConnection = {
    ...createConnection('shell'), deviceId: 'device', trusted: true, clientKind: 'remote', hostWorkbench: true
  }
  const cli: DispatcherConnection = { ...createConnection('local'), transport: 'unix', clientKind: 'cli' }
  dispatcher.handler.onConnect(shell)
  dispatcher.handler.onConnect(cli)
  const call = (conn: DispatcherConnection, method: string, params: Record<string, unknown>) =>
    dispatcher.handler.onRpcRequest(conn, { id: 'read', method, params })
  const task = tasks.command({
    action: 'create', fields: { title: 'assigned', assigneeBotId: '@' + 'c'.repeat(64) + '/worker' }
  })
  const start = { action: 'start', id: task.id, version: task.version }
  expect((await call(shell, 'task.change', { ...start, hostWorkbench: false })).error).toBeDefined()
  expect((await call(shell, 'task.change', start)).error?.message).toContain('Remote task')
  expect(tasks.list()).toEqual([task])
  expect(tasks.readyForBot()).toEqual([])
  expect(onTasksChanged).not.toHaveBeenCalled()
  expect((await call(cli, 'task.change', start)).error).toBeUndefined()
  expect(tasks.readyForBot().map(row => row.id)).toEqual([task.id])
  expect(onTasksChanged).toHaveBeenCalledOnce()
  expect((await call(shell, 'daemon.plugins', { action: 'status', businessVersion: 1, dir: '/private' })).error).toBeDefined()
  expect((await call(shell, 'agent.plugins', { action: 'reload' })).error).toBeDefined()
  expect((await call(shell, 'agent.plugins', { action: 'list' })).result).toMatchObject({ canManageLocal: false })
  expect(manageAgentPlugins).not.toHaveBeenCalled()
  expect(plugins).not.toHaveBeenCalled()
  expect((await call(cli, 'daemon.plugins', { action: 'status' })).result).toEqual([{ id: 'task', revision: 'private' }])
})

it('checks the live Bot before handoff and rejects a project chat as the new owner', async () => {
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage: createMemoryStorage(), eventBus, ptyRuntime })
  const tasks = createTaskService(':memory:')
  const dispatcher = createRpcDispatcher({
    tasks, eventBus, ptyRuntime, sessionService, agentSupervisor: {} as IAgentSupervisor,
    workspaceService: {} as IWorkspaceService, getMetadata: () => { throw Error('unexpected') }, onShutdown: () => {}
  })
  onTestFinished(() => { dispatcher.dispose(); tasks.close(); sessionService.dispose() })
  const cli: DispatcherConnection = { ...createConnection('local'), transport: 'unix', clientKind: 'cli' }
  dispatcher.handler.onConnect(cli)
  const { id } = tasks.command({ action: 'create', fields: { title: 'handoff', assigneeBotId: 'bot' } })
  const started = tasks.command({ action: 'start', id })
  tasks.linkSession(id, started.version, 'old')
  const { version } = tasks.command({ action: 'link', id, sessionId: 'next' })
  let busy = true
  let project = true
  vi.spyOn(sessionService, 'getSession').mockImplementation(sessionId => ({
    sessionId, botId: sessionId === 'next' && project ? undefined : 'bot',
    status: sessionId === 'old' && busy ? 'running' : 'idle'
  } as SessionRecord))
  const reserve = () => dispatcher.handler.onRpcRequest(cli, { id: 'claim', method: 'task.change',
    params: { action: 'start', id, version, sessionId: 'next',
      delivery: { phase: 'reserve', handoffFrom: 'old', id: 'tx' } } })
  expect((await reserve()).error?.message).toContain('空闲')
  busy = false
  expect((await reserve()).error?.message).toContain('空闲')
  project = false
  expect((await reserve()).result).toMatchObject({ pendingDelivery: { sessionId: 'next' } })
})

it('isolates temporary directory grants and promotes only the confirmed session without rekeying history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-scope-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = realpathSync(dir)
  const storage = createMemoryStorage()
  const eventBus = createEventBus()
  const ptyRuntime = createPtyStub()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  sessionService.registerRuntime({
    kind: 'structured', isLive: () => false, supportsInterrupt: () => true, stop: async () => ok(undefined)
  })
  const workspaceService = createWorkspaceService({ storage, eventBus, worktreesRoot: dir, removalsDir: dir })
  const agentSupervisor = createAgentSupervisor({
    storage, sessionService, ptyRuntime, eventBus,
    agentRegistry: { getAdapter: () => ({ supportsStructured: true, manifest: {} }) } as unknown as IAgentRegistry
  })
  const dispatcher = createRpcDispatcher({
    sessionService, workspaceService, agentSupervisor, ptyRuntime, eventBus,
    getMetadata: () => { throw Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  const client = createConnection('temporary')
  dispatcher.handler.onConnect(client)
  const create = (extra = {}, peer = client) => dispatcher.handler.onRpcRequest(peer, {
    id: 'create', method: RPC_METHOD.AGENT_CREATE,
    params: { temporaryDirectory: dir, agentKind: 'codex', lazy: true, ...extra }
  })
  const promote = (sessionId: string, extra = {}) => dispatcher.handler.onRpcRequest(client, {
    id: 'register', method: RPC_METHOD.WORKSPACE_REGISTER, params: { sessionId, ...extra }
  })
  try {
    for (const extra of [{ temporaryDirectory: '.' }, { temporaryDirectory: join(dir, 'missing') },
      { workspaceId: 'existing' }, { cwd: '/' }, { createdBySessionId: 'bot' }, { sideOfSessionId: 'other' },
      { commandOverride: 'sh' }, { mode: 'pty' }, { lazy: false }]) {
      expect((await create(extra)).error).toBeDefined()
    }
    expect((await create({}, { ...client, managedAgent: true, managedSessionId: 'leaf' })).error).toBeDefined()
    expect((await create({}, { ...client, recheckAuthorization: () => createHarborError('UNAUTHORIZED', 'revoked') })).error).toBeDefined()
    expect(sessionService.listSessions()).toEqual([])
    const changed = join(dir, 'changed')
    mkdirSync(changed)
    const initial = (await create({ temporaryDirectory: changed })).result as SessionRecord
    rmSync(changed, { recursive: true })
    symlinkSync(cwd, changed, 'junction')
    expect(await agentSupervisor.sendTurn(initial.sessionId, 'do not launch')).toMatchObject({
      ok: false, error: { code: 'UNAUTHORIZED' }
    })
    expect((await promote(initial.sessionId, { confirmRegistration: true })).error?.code).toBe('UNAUTHORIZED')
    rmSync(changed)
    const result = await create()
    expect(result.error).toBeUndefined()
    const { sessionId, workspaceId } = result.result as SessionRecord
    expect(sessionService.getSession(sessionId)).toMatchObject({ cwd, status: 'dormant', workspaceId })
    const other = (await create()).result as SessionRecord
    expect(other.workspaceId).not.toBe(workspaceId)
    expect((await dispatcher.handler.onRpcRequest(client, {
      id: 'reuse', method: RPC_METHOD.AGENT_CREATE, params: { workspaceId, agentKind: 'codex', lazy: true }
    })).error?.code).toBe('NOT_FOUND')
    expect((await promote(sessionId)).error).toBeDefined()
    expect((await promote(sessionId, { confirmRegistration: true, repoPath: '/' })).error).toBeDefined()
    expect(workspaceService.list()).toEqual([])
    storage.appendAgentEvent({ sessionId, workspaceId, seq: 1, timestampMs: 1,
      event: { type: 'turn.started', turnId: 'turn', userPrompt: 'context' } })
    expect((await promote(sessionId, { confirmRegistration: true })).result).toMatchObject({ workspaceId, path: cwd })
    expect((await promote(other.sessionId, { confirmRegistration: true })).error?.code).toBe('CONFLICT')
    expect(workspaceService.list()).toHaveLength(1)
    expect(sessionService.getSession(sessionId)).toMatchObject({ workspaceId, cwd })
    expect(storage.listAgentEvents(sessionId)).toMatchObject([{ workspaceId, event: { userPrompt: 'context' } }])
  } finally {
    dispatcher.dispose()
    await agentSupervisor.dispose()
    sessionService.dispose()
  }
})
