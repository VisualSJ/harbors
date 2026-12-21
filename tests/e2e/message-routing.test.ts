import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAgentRegistry } from '../../agent-adapters/index.js'
import {
  createTrace, DEFAULT_DEVICE_CAPABILITIES, FULL_DEVICE_CAPABILITIES, ok, RPC_METHOD,
  type AgentEvent, type DeviceCapabilities, type DiagnosticsSnapshot, type ServerEvent
} from '../../contracts/index.js'
import {
  createAgentSupervisor, createEventBus, createSessionService, createSqliteStorage, createWorkspaceService,
  RuntimeDiagnostics
} from '../../core/index.js'
import { createSecurityAuditLogger } from '../../server/auth/index.js'
import { createPtyRuntime } from '../../pty/index.js'
import {
  createRpcDispatcher, type DispatcherClientKind, type DispatcherConnection
} from '../../server/rpc-dispatcher/index.js'

const secret = 'PRIVATE_MESSAGE_TEST'
const workspaceId = 'ws_' + secret

// Simulate the connections after their respective transport handshakes. Share
// the real dispatcher, services and in-memory SQLite database, without a model.
function fixture(securityAudit?: ReturnType<typeof createSecurityAuditLogger>) {
  const diagnostics = new RuntimeDiagnostics()
  const eventBus = createEventBus({ diagnostics })
  const storage = createSqliteStorage(':memory:')
  const ptyRuntime = createPtyRuntime()
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  const agentRegistry = createAgentRegistry()
  let emit!: (event: AgentEvent) => void
  let release!: () => void
  const submitted = new Promise<void>(resolve => { release = resolve })
  const resolveApproval = vi.fn(async (requestId: string, decision: 'allow' | 'deny') => {
    if (requestId === 'unknown') throw new Error(secret)
    await submitted
    emit({ type: 'approval.resolved', requestId, decision, resolvedBy: 'user' })
    return ok(undefined)
  })
  agentRegistry.register({
    kind: 'fixture', supportsStructured: true,
    manifest: {
      kind: 'fixture', displayName: 'fixture', description: 'offline', defaultCommand: 'fixture',
      supportsStructured: true, supportsPty: false, source: 'builtin'
    },
    async spawnStructured({ sessionId }) {
      return ok({
        sessionId, agentKind: 'fixture', resolveApproval, stop: async () => ok(undefined),
        sendTurn: async () => ok(undefined),
        onEvent(listener) { emit = listener; return () => {} }
      })
    }
  })
  const agentSupervisor = createAgentSupervisor({
    defaults: storage.defaults, diagnostics, storage, eventBus, ptyRuntime, sessionService, agentRegistry
  })
  sessionService.registerRuntime({
    kind: 'structured', isLive: agentSupervisor.hasLiveSession, stop: agentSupervisor.stop
  })
  const workspaceService = createWorkspaceService({
    diagnostics, storage, eventBus, worktreesRoot: '/unused', removalsDir: '/unused'
  })
  const dispatcher = createRpcDispatcher({
    securityAudit,
    defaults: storage.defaults, modelOptions: async () => [
      { kind: 'codex', input: 'catalog', models: [{ name: 'test', levels: ['high'] }] },
      { kind: 'fixture', input: 'text', models: [] }
    ],
    diagnostics, eventBus, ptyRuntime, sessionService, agentSupervisor, workspaceService,
    getMetadata: () => { throw new Error('Unexpected metadata request') }, onShutdown: () => {}
  })
  const { handler } = dispatcher
  let counter = 0
  function peer(clientKind: DispatcherClientKind, deviceId?: string, deviceCapabilities?: DeviceCapabilities) {
    const events: ServerEvent[] = []
    const conn: DispatcherConnection = {
      id: String(++counter), clientKind, deviceId, transport: clientKind === 'cli' ? 'unix' : 'ws',
      ...(deviceId ? { deviceCapabilities: deviceCapabilities ?? DEFAULT_DEVICE_CAPABILITIES } : {}),
      capabilities: [], sendFrame: () => true, sendPtyData: () => true,
      sendEvent(event) { events.push(event); return true }, close: vi.fn()
    }
    handler.onConnect(conn)
    const call = (method: string, params: object = {}, trace = createTrace()) => handler.onRpcRequest(
      conn, { id: secret + ++counter, method, params, trace }
    )
    const read = async (params: object = {}) => (await call(RPC_METHOD.DIAGNOSTICS_READ, params)).result as DiagnosticsSnapshot
    return { conn, events, call, read, disconnect: () => handler.onDisconnect(conn) }
  }
  async function close() {
    release()
    dispatcher.dispose()
    await agentSupervisor.dispose()
    sessionService.dispose()
    await ptyRuntime.dispose()
    storage.close()
    diagnostics.dispose()
  }
  return {
    peer, emit: (event: AgentEvent) => emit(event), release, resolveApproval, close,
    storage, agentSupervisor, eventBus
  }
}

it('keeps the local cursor stable, enforces identity before validation, and traces only directed Git queries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-message-'))
  const f = fixture()
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  try {
    const desktop = f.peer('frontend')
    const phone = f.peer('cli', secret) // A paired device cannot promote itself via HELLO.
    const cli = f.peer('cli')
    const hook = f.peer('hook')
    const empty = await desktop.read()
    for (const reader of [phone, hook, f.peer('remote')]) {
      expect((await reader.call(RPC_METHOD.DIAGNOSTICS_READ, { limit: -1 })).error?.code).toBe('UNAUTHORIZED')
    }
    expect((await cli.call(RPC_METHOD.DIAGNOSTICS_READ, { limit: 501 })).error?.code).toBe('INVALID_ARGUMENT')
    expect((await cli.read()).cursor).toBe(empty.cursor)
    expect((await phone.call(RPC_METHOD.AGENT_APPROVE, { sessionId: 1 })).error?.code).toBe('INVALID_ARGUMENT')
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    await writeFile(join(dir, secret), secret)
    f.storage.upsertWorkspace({
      workspaceId, name: secret, branch: 'main', repoPath: dir, path: dir, isMainWorktree: true, createdAtMs: 1
    })
    const traces = [createTrace(), createTrace()]
    const replies = await Promise.all([desktop, phone].map((p, i) =>
      p.call(RPC_METHOD.WORKSPACE_LIST, {}, traces[i])))
    const head = await desktop.read({ limit: 1 })
    const rest = await cli.read({ after: head.cursor })
    expect(head.hasMore).toBe(true)
    expect(rest.records.every(r => r.cursor > head.cursor)).toBe(true)
    for (const [index, reply] of replies.entries()) {
      const trace = traces[index]!
      expect(reply.trace).toMatchObject({ traceId: trace.traceId, parentSpanId: trace.spanId, spanId: expect.any(String) })
      expect(reply.result).toMatchObject([{ workspaceId, name: secret }])
      const chain = rest.records.filter(r => r.trace.traceId === trace.traceId)
      expect(chain.map(entry => entry.phase)).toEqual(['received', 'dispatched', 'completed'])
    }
    expect(JSON.stringify(rest)).not.toContain(secret)
    expect(await desktop.read({ after: rest.cursor })).toMatchObject({ records: [], cursor: rest.cursor, hasMore: false })
    expect([...desktop.events, ...phone.events, ...cli.events]).toEqual([])
  } finally {
    await f.close()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('claims one approval across desktop, paired phone and CLI, tolerating disconnects and broken observers', async () => {
  const f = fixture()
  try {
    const created = await f.agentSupervisor.createStructuredAgent({ workspaceId, cwd: '/unused', kind: 'fixture' })
    if (!created.ok) throw new Error(created.error.message)
    const { sessionId } = created.value
    const broken = f.peer('frontend')
    const slow = f.peer('frontend')
    const desktop = f.peer('frontend')
    const phone = f.peer('remote', secret, FULL_DEVICE_CAPABILITIES)
    const cli = f.peer('cli')
    const subscribe = { sessionId, paged: true }
    for (const peer of [broken, slow, desktop, phone, cli]) await peer.call(RPC_METHOD.AGENT_SUBSCRIBE, subscribe)
    broken.conn.sendEvent = () => { throw new Error(secret) }
    broken.conn.close = () => { throw new Error(secret) }
    slow.conn.sendEvent = vi.fn().mockRejectedValueOnce(new Error(secret)).mockReturnValue(false)
    const persisted: number[] = []
    f.eventBus.subscribe(e => {
      if (e.kind === 'agent') persisted.push(f.storage.lastAgentSeq(sessionId))
    })
    const turnId = 'turn-' + secret
    const requestId = 'approval-' + secret
    const root = createTrace()
    const after = (await cli.read()).cursor
    await desktop.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId, content: secret }, root)
    // Provider callbacks arrive outside the original async call stack.
    f.emit({ type: 'turn.started', turnId, userPrompt: secret })
    f.emit({ type: 'approval.requested', requestId, turnId, title: secret, detail: secret, action: secret })
    const request = phone.events.find(e => e.kind === 'agent' && e.payload.event.type === 'approval.requested')
    expect(request?.trace?.traceId).toBe(root.traceId)
    const submit = { sessionId, requestId, decision: 'allow', reason: secret }
    expect((await cli.call(RPC_METHOD.AGENT_APPROVE, { ...submit, decision: 'other' })).error?.code).toBe('INVALID_ARGUMENT')
    const first = phone.call(RPC_METHOD.AGENT_APPROVE, submit, createTrace(request?.trace))
    phone.disconnect()
    const reconnect = f.peer('remote', secret, FULL_DEVICE_CAPABILITIES)
    expect((await reconnect.call(RPC_METHOD.AGENT_SUBSCRIBE, subscribe)).result).toMatchObject({ pendingApprovals: [] })
    expect((await cli.call(RPC_METHOD.SESSION_GET, { sessionId })).result).toMatchObject({ pendingApprovalCount: 0 })
    for (const peer of [desktop, cli, reconnect]) {
      expect((await peer.call(RPC_METHOD.AGENT_APPROVE, submit)).error?.code).toBe('CONFLICT')
    }
    f.release()
    expect((await first).error).toBeUndefined()
    f.emit({ type: 'tool.started', toolCallId: secret, turnId, toolName: secret, input: secret })
    f.emit({ type: 'tool.finished', toolCallId: secret, turnId, outputSummary: secret, ok: true })
    expect((await reconnect.call(RPC_METHOD.AGENT_APPROVE, submit)).error?.code).toBe('CONFLICT')
    expect(f.resolveApproval).toHaveBeenCalledOnce()
    expect(slow.conn.close).toHaveBeenCalled()
    const expected = desktop.events.flatMap(e => e.kind === 'agent' ? [e.payload.seq] : [])
    expect(persisted).toEqual(expected)
    expect(expected).toHaveLength(5)
    expect(cli.events).toEqual(desktop.events)
    expect(phone.events.some(e => e.kind === 'agent' && e.payload.event.type === 'approval.resolved')).toBe(false)
    const page = await cli.read({ after })
    expect(page.runtime).toEqual({ connections: 5, sessions: 1, subscriptions: 5 })
    expect(page.records.some(r => r.phase === 'dropped')).toBe(true)
    const facts = page.records.filter(r => r.phase === 'committed' && r.seq)
    expect(facts.map(r => r.name)).toEqual([
      'turn.started', 'approval.requested', 'approval.resolved', 'tool.started', 'tool.finished'
    ])
    expect(facts.map(r => r.seq)).toEqual(expected)
    expect(facts.every(r => r.trace.traceId === root.traceId)).toBe(true)
    expect(facts[1]).toMatchObject({ approvalId: expect.any(String), turnId: expect.any(String) })
    expect(facts[1]?.approvalId).toBe(facts[2]?.approvalId)
    expect(page.records.find(r => r.phase === 'request' && r.name === 'agent.approve')).toMatchObject({
      seq: facts[1]?.seq, approvalId: facts[1]?.approvalId, turnId: facts[1]?.turnId
    })
    expect(new Set(page.records.filter(r => r.phase === 'received' && r.name === 'agent.approve')
      .map(r => r.connectionId)).size).toBe(4)
    expect(JSON.stringify(page)).not.toContain(secret)

    f.emit({ type: 'approval.requested', requestId: 'unknown', turnId, title: secret, detail: secret, action: secret })
    const next = { ...submit, requestId: 'unknown' }
    expect((await desktop.call(RPC_METHOD.AGENT_APPROVE, next)).error?.code).toBe('OUTCOME_UNKNOWN')
    expect((await cli.call(RPC_METHOD.AGENT_SUBSCRIBE, subscribe)).result).toMatchObject({ pendingApprovals: [] })
    expect((await reconnect.call(RPC_METHOD.AGENT_APPROVE, next)).error?.code).toBe('CONFLICT')
    expect(f.resolveApproval).toHaveBeenCalledTimes(2)
  } finally {
    await f.close()
  }
})

it('SEC-10: delivers each decision once and persists mode changes with an unwritable audit destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-audit-'))
  const logsDir = join(dir, secret)
  const warnings: string[] = []
  const audit = createSecurityAuditLogger({ logsDir, onWarning: message => warnings.push(message) })
  const f = fixture(audit)
  try {
    await writeFile(logsDir, 'not a directory')
    const desk = f.peer('frontend')
    const phone = f.peer('remote', 'limited', DEFAULT_DEVICE_CAPABILITIES)
    const created = await f.agentSupervisor.createStructuredAgent({ workspaceId, cwd: '/unused', kind: 'fixture' })
    if (!created.ok) throw new Error(created.error.message)
    const { sessionId } = created.value
    f.release()
    for (const decision of ['allow', 'deny'] as const) {
      const requestId = 'req-' + decision
      f.emit({ type: 'approval.requested', requestId, title: secret, detail: secret, action: secret })
      const submit = { sessionId, requestId, decision, reason: secret }
      expect((await desk.call(RPC_METHOD.AGENT_APPROVE, submit)).result).toMatchObject({ decision })
      expect((await desk.call(RPC_METHOD.AGENT_APPROVE, submit)).error?.code).toBe('CONFLICT')
    }
    expect(f.resolveApproval.mock.calls.map(([id, decision]) => [id, decision]))
      .toEqual([['req-allow', 'allow'], ['req-deny', 'deny']])

    const row = { scope: 'global', id: '', version: 0, confirmDangerousBypass: true, values: { safetyMode: 'bypass' } }
    expect((await phone.call(RPC_METHOD.SETTINGS_SAVE, row)).error?.code).toBe('UNAUTHORIZED')
    expect((await desk.call(RPC_METHOD.SETTINGS_SAVE, row)).result).toMatchObject({ version: 1 })
    expect(f.storage.defaults.list()[0]?.values.safetyMode).toBe('bypass')
    expect((await desk.call(RPC_METHOD.SETTINGS_SAVE, row)).error?.code).toBe('CONFLICT')
    expect((await desk.call(RPC_METHOD.SETTINGS_SAVE, { ...row, version: 1, values: { safetyMode: 'plan' } })).result)
      .toMatchObject({ version: 2 })
    expect(f.storage.defaults.list()[0]?.values.safetyMode).toBe('plan')
    expect(audit.getStatus().securityPersistenceDegraded).toBe(true)
    expect(warnings.join(' ')).not.toContain(secret)
  } finally {
    await f.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('validates scoped settings, publishes after commit and rejects stale device changes', async () => {
  const f = fixture()
  const desk = f.peer('frontend')
  const phone = f.peer('remote', secret, { ...DEFAULT_DEVICE_CAPABILITIES, adminSettings: true })
  try {
    const row = { scope: 'global', id: '', version: 0, values: { modelAgent: 'codex', model: 'test', effort: 'high' } }
    const observed: number[] = []
    f.eventBus.subscribe(e => {
      if (e.kind === 'settings') observed.push(f.storage.defaults.list()[0]!.version)
    })
    expect((await desk.call('settings.save', row)).result).toEqual({ ...row, version: 1 })
    expect((await phone.call('settings.read')).result).toMatchObject({ rows: [{ ...row, version: 1 }] })
    expect((await phone.call('settings.save', row)).error?.code).toBe('CONFLICT')
    expect((await desk.call('settings.save', { ...row, scope: 'bot', id: 'missing' })).error?.code).toBe('NOT_FOUND')
    for (const values of [{ model: '-bad' }, { token: secret }, { ...row.values, effort: 'unavailable' },
      { modelAgent: 'codex', model: 'missing' }, { agent: 'claude', ...row.values }]) {
      expect((await phone.call('settings.save', { ...row, values })).error?.code).toBe('INVALID_ARGUMENT')
    }
    expect(observed).toEqual([1])
    expect(phone.events.filter(e => e.kind === 'settings')).toEqual([
      expect.objectContaining({ payload: { type: 'settings.changed' } })
    ])
    // M2.1: remote devices cannot escalate global defaults to bypass mode.
    expect(
      (await phone.call('settings.save', { ...row, version: 1, values: { safetyMode: 'bypass' } })).error?.code
    ).toBe('UNAUTHORIZED')
    expect(
      (await desk.call('settings.save', { ...row, version: 1, confirmDangerousBypass: true, values: { safetyMode: 'bypass' } })).result
    ).toMatchObject({ version: 2, values: { safetyMode: 'bypass' } })
    expect(observed).toEqual([1, 2])
  } finally { await f.close() }
})

it('validates third-party model selection and preserves the legacy model catalog', async () => {
  const f = fixture()
  try {
    const desk = f.peer('frontend')
    expect((await desk.call('settings.read')).result).toMatchObject({
      codex: [{ name: 'test', levels: ['high'] }],
      modelOptions: expect.arrayContaining([expect.objectContaining({ kind: 'fixture', input: 'text' })])
    })
    const values = { agent: 'fixture', modelAgent: 'fixture', model: 'team/model-1' }
    const row = { scope: 'global', id: '', version: 0, values }
    for (const invalid of [{ ...values, effort: 'high' }, { modelAgent: 'unknown', model: 'team' }]) {
      expect((await desk.call('settings.save', { ...row, values: invalid })).error?.code).toBe('INVALID_ARGUMENT')
    }
    expect((await desk.call('settings.save', row)).result).toEqual({ ...row, version: 1 })
  } finally {
    await f.close()
  }
})

it('blocks plugin management from WebSocket peers', async () => {
  const f = fixture()
  try {
    const response = await f.peer('frontend').call(RPC_METHOD.DAEMON_PLUGINS, { action: 'status' })
    expect(response.error?.code).toBe('UNAUTHORIZED')
  } finally { await f.close() }
})
