import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  createHarborError,
  err,
  hostKey,
  ok,
  RPC_METHOD,
  type IAgentRegistry,
  type IPtyRuntime,
  type TaskRecord
} from '@harbor/contracts'
import {
  builtInSessionTypes,
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createTaskService
} from '@harbor/core'
import { authorizeAction } from '../../server/auth/index.js'
import { createRpcDispatcher, type DispatcherConnection } from '../../server/rpc-dispatcher/index.js'

const HOST_A = 'a'.repeat(64)

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makePtyStub(): IPtyRuntime {
  return {
    create: async () => err(createHarborError('UNAVAILABLE', 'stub')),
    attach: async () => err(createHarborError('NOT_FOUND', 'stub')),
    detach: () => {},
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    kill: async () => ok(undefined),
    inspectForeground: async () => err(createHarborError('NOT_FOUND', 'stub')),
    listSessionIds: () => [],
    onData: () => () => {},
    onExit: () => () => {},
    dispose: async () => {}
  }
}

function makeRegistryStub(): IAgentRegistry {
  return {
    register: () => {},
    unregister: () => false,
    getAdapter: () => undefined,
    listKinds: () => [],
    listManifests: () => [],
    catalog: async () => [],
    detector: { detectFromProcess: () => null },
    hookBridge: { parseHook: () => [] }
  }
}

function makeUnixConn(
  id: string,
  opts: {
    managedAgent?: boolean
    managedSessionId?: string
    clientKind?: 'cli' | 'frontend'
  } = {}
): DispatcherConnection {
  return {
    id,
    transport: 'unix',
    clientKind: opts.clientKind ?? 'cli',
    managedAgent: opts.managedAgent,
    managedSessionId: opts.managedSessionId,
    capabilities: [],
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {}
  }
}

describe('Managed session controlled task access (Authz engine)', () => {
  it('checks managed command shapes before object-level authorization', () => {
    const subject = { kind: 'managed_agent' as const, sessionId: 'sess_1' }
    const botSubject = {
      kind: 'managed_agent' as const,
      sessionId: 'sess_bot_1',
      botId: 'bot_1',
      isGenuineBotCaller: true
    }

    expect(authorizeAction({ subject, action: RPC_METHOD.TASK_LIST }).allowed).toBe(true)
    expect(
      authorizeAction({
        subject,
        action: RPC_METHOD.TASK_CHANGE,
        params: { action: 'comment', id: 't1', note: 'summary' }
      }).allowed
    ).toBe(true)
    expect(
      authorizeAction({
        subject,
        action: RPC_METHOD.TASK_CHANGE,
        params: { action: 'edit', id: 't1', fields: { title: 'Renamed title' } }
      }).allowed
    ).toBe(true)

    // Main project session & Bot session can create plain todo drafts with all allowed draft fields
    for (const caller of [
      subject, botSubject,
      { kind: 'managed_agent' as const, sessionId: 'sess_worker', isLeafWorker: true },
      { kind: 'managed_agent' as const, sessionId: 'sess_worker_env', workerOwner: 'bot_1' }
    ]) {
      expect(
        authorizeAction({
          subject: caller,
          action: RPC_METHOD.TASK_CHANGE,
          params: {
            action: 'create',
            fields: {
              title: 'Draft subtask',
              description: 'Details',
              acceptance: '- [ ] Check',
              priority: 1,
              planned: '2026-12-26',
              due: 1798156800000,
              tags: ['draft'],
              parent: 't1',
              depends: ['t0'],
              assigneeBotId: 'bot_1'
            },
            note: 'User requested split'
          }
        }).allowed
      ).toBe(true)
    }

    expect(authorizeAction({
      subject: { kind: 'managed_agent', sessionId: 'sess_side', botId: 'bot_1', isSideChat: true },
      action: RPC_METHOD.TASK_CHANGE,
      params: { action: 'create', fields: { title: 'Denied draft' } }
    }).allowed).toBe(false)

    // Missing sessionId is denied even for allowed task actions
    const noSession = { kind: 'managed_agent' as const }
    expect(authorizeAction({ subject: noSession, action: RPC_METHOD.TASK_LIST }).allowed).toBe(false)
    expect(
      authorizeAction({
        subject: noSession,
        action: RPC_METHOD.TASK_CHANGE,
        params: { action: 'comment', id: 't1', note: 'hi' }
      }).allowed
    ).toBe(false)
    expect(
      authorizeAction({
        subject: noSession,
        action: RPC_METHOD.TASK_CHANGE,
        params: { action: 'create', fields: { title: 'No identity' } }
      }).allowed
    ).toBe(false)

    // Disallowed create fields & schedule/safety/session/source params are denied
    for (const badCreate of [
      { action: 'create', fields: { title: '   ' } },
      { action: 'create', fields: {} },
      { action: 'create', id: 'custom-id', fields: { title: 'Forced ID' } },
      { action: 'create', fields: { title: 'Scheduled' }, at: Date.now() + 60_000 },
      { action: 'create', fields: { title: 'Interval' }, minutes: 30 },
      {
        action: 'create',
        fields: { title: 'Recurring' },
        recurrence: { mode: 'calendar', frequency: 'daily' }
      },
      { action: 'create', fields: { title: 'Safety override', launchSafetyMode: 'plan' } },
      { action: 'create', fields: { title: 'Bypass override', launchSafetyMode: 'bypass' } },
      {
        action: 'create',
        fields: { title: 'Native override', nativeLaunchMode: { agent: 'codex', value: 'auto' } }
      },
      { action: 'create', fields: { title: 'Pre-linked', sessionIds: ['sess_1'] } },
      { action: 'create', fields: { title: 'Forged source', source: 'https://example.com' } },
      { action: 'create', fields: { title: 'RunNow safety' }, runNowSafetyMode: 'plan' }
    ]) {
      expect(
        authorizeAction({ subject, action: RPC_METHOD.TASK_CHANGE, params: badCreate }).allowed
      ).toBe(false)
    }

    // Disallowed edit fields & schedule params are denied
    for (const badParams of [
      { action: 'edit', id: 't1', fields: { acceptance: '- [x] self-check' } },
      { action: 'edit', id: 't1', fields: { assigneeBotId: 'bot_2' } },
      { action: 'edit', id: 't1', fields: { launchSafetyMode: 'auto' } },
      { action: 'edit', id: 't1', fields: { sessionIds: ['sess_2'] } },
      { action: 'edit', id: 't1', fields: { title: '   ' } },
      { action: 'edit', id: 't1', fields: { title: 'ok' }, at: Date.now() + 60_000 }
    ]) {
      expect(
        authorizeAction({ subject, action: RPC_METHOD.TASK_CHANGE, params: badParams }).allowed
      ).toBe(false)
    }

    // Disallowed actions & other task.* RPCs are denied
    for (const action of [
      'delete',
      'take',
      'backlog',
      'submitReview',
      'returnReview',
      'link',
      'unlink',
      'schedule',
      'unschedule',
      'pause',
      'resume',
      'runNow',
      'confirmMissedRun'
    ]) {
      expect(
        authorizeAction({
          subject,
          action: RPC_METHOD.TASK_CHANGE,
          params: { action, id: 't1' }
        }).allowed
      ).toBe(false)
    }
    for (const method of [RPC_METHOD.TASK_SYNC_LOG, RPC_METHOD.TASK_UNMERGE_PREVIEW, RPC_METHOD.TASK_UNMERGE]) {
      expect(authorizeAction({ subject, action: method }).allowed).toBe(false)
    }
  })
})

describe('Managed session controlled task access (RPC Dispatcher + TaskService)', () => {
  function setupHarness(opts?: { taskPluginEnabled?: boolean }) {
    const dir = makeTempDir('hb-managed-task-')
    const dbPath = join(dir, 'state.db')
    const storage = createSqliteStorage(dbPath)
    const eventBus = createEventBus()
    const ptyRuntime = makePtyStub()
    const sessionService = createSessionService({
      types: builtInSessionTypes,
      storage,
      eventBus,
      ptyRuntime
    })
    const agentSupervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry: makeRegistryStub()
    })
    const tasks = createTaskService(dbPath, { nodeId: HOST_A })
    let taskPluginEnabled = opts?.taskPluginEnabled ?? true
    let taskChangeNotifications = 0
    const dispatcher = createRpcDispatcher({
      ptyRuntime,
      workspaceService: {
        list: () => [],
        get: () => undefined
      } as unknown as Parameters<typeof createRpcDispatcher>[0]['workspaceService'],
      sessionService,
      agentSupervisor,
      eventBus,
      tasks,
      admitBusiness: (method) => {
        if (method.startsWith('task.') && !taskPluginEnabled) {
          throw Error('Task management is disabled')
        }
        return undefined
      },
      onTasksChanged: () => {
        taskChangeNotifications++
        eventBus.publish({ kind: 'node', payload: { type: 'node.changed', topic: 'tasks' } })
      },
      getMetadata: () => ({
        pid: process.pid,
        bootId: 'boot-test',
        protocolVersion: 1,
        socketPath: join(dir, 'daemon.sock'),
        wsUrl: 'ws://127.0.0.1:0',
        startedAtMs: Date.now()
      }),
      onShutdown: () => {}
    })

    onTestFinished(() => {
      dispatcher.dispose()
      tasks.close()
      sessionService.dispose()
      storage.close()
    })

    return {
      dir,
      dbPath,
      tasks,
      sessionService,
      eventBus,
      dispatcher,
      setTaskPluginEnabled: (enabled: boolean) => {
        taskPluginEnabled = enabled
      },
      getNotifications: () => taskChangeNotifications
    }
  }

  it('keeps scheduling pending until human approval and binds the receipt to the initiating session', async () => {
    const { dir, tasks, sessionService, dispatcher } = setupHarness()
    const sessionId = 'sess_proposal'
    sessionService.createAgentSessionRecord({
      sessionId, workspaceId: 'ws_1', cwd: dir, title: 'Propose', agentMode: 'structured',
      agentKind: 'codex', status: 'idle', botId: null
    })
    const agent = makeUnixConn('applicant', { managedAgent: true, managedSessionId: sessionId })
    const human = makeUnixConn('workbench', { clientKind: 'frontend' })
    const requestId = '11e0b112-f18a-401b-8c79-a807b2a0cbe5'
    const call = (conn: DispatcherConnection, params: Record<string, unknown>) =>
      dispatcher.handler.onRpcRequest(conn, { id: 'req', method: RPC_METHOD.TASK_APPROVAL, params })
    const acceptance = Array.from({ length: 8 }, (_, i) => '- [ ] item ' + i).join('\n')
    const recurrence = { mode: 'calendar', frequency: 'daily', timeOfDay: '06:00', timeZone: 'Asia/Shanghai' }
    const command = { action: 'create', fields: { title: 'Daily', acceptance, assigneeBotId: 'bot_1' }, recurrence }
    const request = { action: 'request', requestId, command }
    const decide = { action: 'decide', requestId, decision: 'allow' }
    expect(await call(agent, request)).toMatchObject({ result: { status: 'pending' } })
    expect((await call(agent, decide)).error?.code).toBe('UNAUTHORIZED')
    expect((await call({ ...human, trusted: false }, decide)).error?.code).toBe('UNAUTHORIZED')
    expect((await call(agent, { ...request, command: { ...command, recurrence: { ...recurrence, launchSafetyMode: 'bypass' } } })).error).toBeDefined()
    expect(tasks.list()).toHaveLength(0)
    expect((await call(human, { action: 'list', sessionId })).result).toMatchObject([{ requestId }])
    const [one, two] = await Promise.all([call(human, decide), call(human, decide)])
    expect(one.result).toMatchObject({ status: 'applied' })
    expect(two.result).toEqual(one.result)
    expect(tasks.list()).toHaveLength(1)
    const task = tasks.list()[0]!
    expect(task).toMatchObject({ acceptance, schedule: { recurrence } })
    expect((await call(agent, { action: 'get', requestId })).result).toMatchObject({ taskId: task.id, nextRunAt: task.schedule?.at })
    expect(() => tasks.approvals.get(requestId, 'other')).toThrow()
    expect((await call(agent, request)).result).toEqual(one.result)
    expect((await call(agent, { ...request, command: { ...command, at: 5000 } })).error).toBeDefined()
  })

  function assign(tasks: ReturnType<typeof createTaskService>, id: string, sessionId: string, handoffFrom?: string) {
    const linked = tasks.command({ action: 'link', id, sessionId })
    const cmd = { action: 'start' as const, id, sessionId }
    const pending = tasks.command({ ...cmd, version: linked.version, delivery: { phase: 'reserve', id: sessionId, handoffFrom } })
    return tasks.command({ ...cmd, version: pending.version, delivery: { phase: 'confirm', id: sessionId } })
  }

  it('persists receipts atomically across restart, denies stale edits and expires abandoned requests', () => {
    let time = Date.now()
    const path = join(makeTempDir('hb-approval-'), 'test.db')
    const options = { now: () => time, nodeId: HOST_A }
    let service = createTaskService(path, options)
    const actor = { kind: 'managed_session' as const, sessionId: 'a' }
    const task = service.command({ action: 'create', fields: { title: 'draft' } }, actor)
    assign(service, task.id, 'a')
    const edit = { action: 'edit' as const, id: task.id, fields: { acceptance: 'one\ntwo' }, at: time + 3600000 }
    service.approvals.request('a', 'stale', edit)
    service.command({ action: 'edit', id: task.id, fields: { title: 'new' } })
    expect(service.approvals.decide('stale', true, 'human').status).toBe('failed')
    service.approvals.request('a', 'deny', edit)
    expect(service.approvals.decide('deny', false, 'human').status).toBe('denied')
    expect(service.approvals.decide('deny', true, 'human').status).toBe('denied')
    service.approvals.request('a', 'expired', edit)
    time += 16 * 60000
    expect(service.approvals.decide('expired', true, 'human').status).toBe('expired')
    expect(service.list()[0]?.schedule).toBeUndefined()
    service.approvals.request('a', 'ok', edit)
    service.close()
    service = createTaskService(path, options)
    const applied = service.approvals.decide('ok', true, 'human')
    expect(applied.status).toBe('applied')
    service.close()
    service = createTaskService(path, options)
    expect(service.approvals.decide('ok', true, 'human')).toEqual(applied)
    expect(service.list()[0]).toMatchObject({ title: 'new', acceptance: 'one\ntwo', schedule: { at: edit.at }, version: applied.version })
    service.close()
  })

  it('searches archived work without chat previews and checks current authority for every write', async () => {
    const { dir, tasks, sessionService, dispatcher, setTaskPluginEnabled, getNotifications } = setupHarness()

    sessionService.createAgentSessionRecord({
      sessionId: 'sess_bound',
      workspaceId: 'ws_1',
      cwd: dir,
      title: 'Bound Session',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: 'bot_1'
    })

    const boundTask = tasks.command({
      action: 'create',
      fields: {
        title: 'Original Task Title',
        description: 'Detailed context',
        acceptance: '- [ ] Check A',
        assigneeBotId: 'bot_1'
      },
    })
    tasks.command({
      action: 'link',
      id: boundTask.id,
      sessionId: 'sess_bound',
      sessionSnapshot: { scopeName: 'MyBot', title: 'Investigate bug', kind: 'bot', lastState: 'running' }
    })
    tasks.command({
      action: 'link',
      id: boundTask.id,
      sessionId: 'sess_peer',
      sessionSnapshot: { scopeName: 'Frontend', title: 'UI fix', kind: 'project', lastState: 'idle' }
    })
    tasks.command({ action: 'comment', id: boundTask.id, note: 'Initial human note' })

    // Also create a task bound via local-node-qualified session id
    const qualifiedBound = tasks.command({
      action: 'create',
      fields: {
        title: 'Qualified Local Ref',
        sessionIds: [hostKey(HOST_A, 'sess_bound')]
      }
    })

    // An archived task in a separate tree remains searchable
    const unboundTask = tasks.command({
      action: 'create',
      fields: { title: 'Private Unbound Task', description: 'Top secret' }
    })

    tasks.command({ action: 'comment', id: unboundTask.id, note: 'Archived proof' })
    tasks.command({ action: 'archive', id: unboundTask.id })
    const managedConn = makeUnixConn('conn-managed', {
      managedAgent: true,
      managedSessionId: 'sess_bound'
    })
    dispatcher.handler.onConnect(managedConn)

    // 1. task.list returns ledger history without live previews
    const listRes = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-1',
      method: RPC_METHOD.TASK_LIST,
      params: { compact: true }
    })
    expect(listRes.error).toBeUndefined()
    const listed = listRes.result as TaskRecord[]
    expect(listed.map((t) => t.id).sort()).toEqual([boundTask.id, qualifiedBound.id, unboundTask.id].sort())
    const foundBound = listed.find((t) => t.id === boundTask.id)!
    expect(foundBound.history.some((h) => h.note === 'Initial human note')).toBe(true)
    expect(foundBound.sessionMirrors).toBeUndefined()
    expect(foundBound.sessionRefs).toBeUndefined()
    expect(foundBound.sessionRelation).toBe('linked')
    const result = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'search', method: RPC_METHOD.TASK_LIST, params: { query: 'ARCHIVED proof' }
    })
    expect(result.result).toMatchObject([{ id: unboundTask.id, archived: true }])
    const change = (params: Record<string, unknown>) => dispatcher.handler.onRpcRequest(managedConn, {
      id: 'change', method: RPC_METHOD.TASK_CHANGE, params
    })
    for (const id of [boundTask.id, qualifiedBound.id]) {
      expect((await change({ action: 'comment', id, note: 'bookmark' })).error?.code).toBe('UNAUTHORIZED')
    }
    assign(tasks, boundTask.id, 'sess_bound')

    const current = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'relations', method: RPC_METHOD.TASK_LIST, params: { boundOnly: true }
    })
    expect(current.result).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: boundTask.id, sessionRelation: 'execution' }),
      expect.objectContaining({ id: qualifiedBound.id, sessionRelation: 'linked' })
    ]))
    expect(tasks.list().every(t => !t.sessionRelation)).toBe(true)

    // 2. Adding a note stamps author as session:<managedSessionId>
    const noteRes = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-2',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'comment', id: boundTask.id, note: '已定位根因并验证单测' }
    })
    expect(noteRes.error).toBeUndefined()
    const noted = noteRes.result as TaskRecord
    expect(noted.history.at(-1)).toMatchObject({
      action: 'comment',
      author: 'session:sess_bound',
      note: '已定位根因并验证单测'
    })

    // 3. Renaming title records old -> new audit trail and stamps session author
    const renameRes = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-3',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'edit', id: boundTask.id, fields: { title: 'Clarified Task Title' } }
    })
    expect(renameRes.error).toBeUndefined()
    const renamed = renameRes.result as TaskRecord
    expect(renamed.title).toBe('Clarified Task Title')
    expect(renamed.history.at(-1)).toMatchObject({
      action: 'edit',
      author: 'session:sess_bound',
      note: '标题：Original Task Title → Clarified Task Title'
    })
    expect(getNotifications()).toBe(2)

    // 4. Attempting to touch unbound task (by full id or short prefix) is UNAUTHORIZED
    const unboundNote = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-4',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'comment', id: unboundTask.id, note: 'cross-task leak' }
    })
    expect(unboundNote.error?.code).toBe('UNAUTHORIZED')

    const unboundPrefix = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-4b',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'edit', id: unboundTask.id.slice(0, 10), fields: { title: 'Hijack' } }
    })
    expect(unboundPrefix.error?.code).toBe('UNAUTHORIZED')

    // 5. Attempting disallowed fields or actions on bound task is UNAUTHORIZED
    for (const [idx, params] of [
      { action: 'edit', id: boundTask.id, fields: { title: 'x', acceptance: 'tampered' } },
      { action: 'edit', id: boundTask.id, fields: { launchSafetyMode: 'bypass' } },
      { action: 'complete', id: boundTask.id },
      { action: 'delete', id: boundTask.id },
      { action: 'delete', id: unboundTask.id, confirmDelete: true },
      { action: 'link', id: boundTask.id, sessionId: 'sess_evil' }
    ].entries()) {
      const denied = await dispatcher.handler.onRpcRequest(managedConn, {
        id: `req-deny-${idx}`,
        method: RPC_METHOD.TASK_CHANGE,
        params
      })
      expect(denied.error?.code).toBe('UNAUTHORIZED')
    }

    const submit = await change({ action: 'submitReview', id: boundTask.id, note: 'tests passed' })
    expect((submit.result as TaskRecord).history.at(-1)).toMatchObject({ author: 'session:sess_bound', note: 'tests passed' })
    expect((await change({ action: 'complete', id: boundTask.id })).error?.code).toBe('UNAUTHORIZED')
    const grant = { action: 'comment', id: boundTask.id, version: (submit.result as TaskRecord).version,
      note: 'delegate', finalReview: 'delegate' } as const
    expect((await change(grant)).error?.code).toBe('UNAUTHORIZED')
    const delegated = tasks.command(grant)
    expect(delegated.finalReviewDelegated).toBe(true)
    tasks.command({ ...grant, version: delegated.version, finalReview: 'revoke' })
    expect((await change({ action: 'complete', id: boundTask.id })).error?.code).toBe('UNAUTHORIZED')
    tasks.command({ action: 'returnReview', id: boundTask.id, note: 'recheck' })
    tasks.approvals.request('sess_bound', 'before-transfer', {
      action: 'edit', id: boundTask.id, fields: { acceptance: 'old request' }
    })
    assign(tasks, boundTask.id, 'replacement', 'sess_bound')
    expect(tasks.approvals.decide('before-transfer', true, 'human').status).toBe('failed')
    expect((await change({ action: 'comment', id: boundTask.id, note: 'stale' })).error?.code).toBe('UNAUTHORIZED')
    expect(() => tasks.approvals.request('sess_bound', 'stale', {
      action: 'edit', id: boundTask.id, fields: { acceptance: 'stale' }
    })).toThrow()

    // 6. Spoofing via fromBotSession without managedSessionId, or referencing unknown/nonexistent managedSessionId, is UNAUTHORIZED
    const unverifiedConn = makeUnixConn('conn-spoof', { managedAgent: true })
    dispatcher.handler.onConnect(unverifiedConn)
    const spoofed = await dispatcher.handler.onRpcRequest(unverifiedConn, {
      id: 'req-spoof',
      method: RPC_METHOD.TASK_LIST,
      params: { fromBotSession: 'sess_bound' }
    })
    expect(spoofed.error?.code).toBe('UNAUTHORIZED')

    const unknownSessionConn = makeUnixConn('conn-unknown-sess', {
      managedAgent: true,
      managedSessionId: 'sess_does_not_exist'
    })
    dispatcher.handler.onConnect(unknownSessionConn)
    const unknownList = await dispatcher.handler.onRpcRequest(unknownSessionConn, {
      id: 'req-unknown-sess',
      method: RPC_METHOD.TASK_LIST,
      params: {}
    })
    expect(unknownList.error?.code).toBe('UNAUTHORIZED')

    // 7. When task plugin is disabled, managed session is rejected via admitBusiness
    setTaskPluginEnabled(false)
    const disabledList = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-disabled-list',
      method: RPC_METHOD.TASK_LIST,
      params: {}
    })
    expect(disabledList.error?.code).toBe('UNAVAILABLE')

    const disabledNote = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-disabled-note',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'comment', id: boundTask.id, note: 'blocked when disabled' }
    })
    expect(disabledNote.error?.code).toBe('UNAVAILABLE')
  })

  it('allows main managed sessions to create plain todo drafts/subtasks with persisted session:<id> author, enforces visibility on parent/depends, keeps boundOnly isolated, and includes project children and blocks side-chats', async () => {
    const { dir, dbPath, tasks, sessionService, dispatcher } = setupHarness()

    // Register real session records covering all 4 roles:
    // 1) Main Bot session
    sessionService.createAgentSessionRecord({
      sessionId: 'sess_main_bot',
      workspaceId: '__harbor_bots__',
      cwd: dir,
      title: 'Main Bot Chat',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: 'bot_1'
    })
    // 2) Main user project session
    sessionService.createAgentSessionRecord({
      sessionId: 'sess_main_proj',
      workspaceId: 'ws_1',
      cwd: dir,
      title: 'Main Project Chat',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: null
    })
    // 3) Leaf Worker session (createdByBotId without botId)
    sessionService.createAgentSessionRecord({
      sessionId: 'sess_leaf_worker',
      workspaceId: 'ws_1',
      cwd: dir,
      title: 'Leaf Worker',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'running',
      botId: null,
      createdBySessionId: 'sess_main_bot',
      createdByBotId: 'bot_1'
    })
    // 4) Side-chat session (sideOfSessionId set even on a Bot)
    sessionService.createAgentSessionRecord({
      sessionId: 'sess_side_chat',
      workspaceId: '__harbor_bots__',
      cwd: dir,
      title: 'Side Q&A',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: 'bot_1',
      sideOfSessionId: 'sess_main_bot'
    })

    // Seed one bound parent task for sess_main_bot and one unrelated private user task
    const boundParent = tasks.command({
      action: 'create',
      fields: { title: 'Bound Epic Task', sessionIds: ['sess_main_bot'] }
    })
    const privateTask = tasks.command({
      action: 'create',
      fields: { title: 'Private Unrelated Todo' }
    })

    const botConn = makeUnixConn('conn-main-bot', {
      managedAgent: true,
      managedSessionId: 'sess_main_bot'
    })
    const projConn = makeUnixConn('conn-main-proj', {
      managedAgent: true,
      managedSessionId: 'sess_main_proj'
    })
    const workerConn = makeUnixConn('conn-leaf-worker', {
      managedAgent: true,
      managedSessionId: 'sess_leaf_worker'
    })
    const sideConn = makeUnixConn('conn-side-chat', {
      managedAgent: true,
      managedSessionId: 'sess_side_chat'
    })
    for (const c of [botConn, projConn, workerConn, sideConn]) {
      dispatcher.handler.onConnect(c)
    }

    sessionService.createAgentSessionRecord({
      sessionId: 'sess_contact', workspaceId: '__harbor_bots__', cwd: dir,
      agentMode: 'structured', agentKind: 'codex', status: 'idle', botId: 'bot_2',
      createdBySessionId: 'sess_main_bot', createdByBotId: 'bot_1'
    })
    const contact = makeUnixConn('conn-contact', { managedAgent: true, managedSessionId: 'sess_contact' })
    dispatcher.handler.onConnect(contact)
    const visible = await dispatcher.handler.onRpcRequest(contact, {
      id: 'peer-tasks', method: RPC_METHOD.TASK_LIST, params: {}
    })
    expect(visible.result).toHaveLength(2)
    assign(tasks, boundParent.id, 'sess_main_bot')

    const childDraft = await dispatcher.handler.onRpcRequest(workerConn, {
      id: 'req-child-draft', method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'create', fields: { title: 'Child draft' } }
    })
    expect(childDraft.result).toMatchObject({ author: 'session:sess_leaf_worker', status: 'todo' })
    const sideDraft = await dispatcher.handler.onRpcRequest(sideConn, {
      id: 'req-denied-role', method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'create', fields: { title: 'Should be rejected' } }
    })
    expect(sideDraft.error?.code).toBe('UNAUTHORIZED')
    for (const params of [
      { action: 'comment', id: boundParent.id, note: 'Side chat' },
      { action: 'edit', id: boundParent.id, fields: { title: 'Side chat' } }
    ]) {
      expect(authorizeAction({
        subject: { kind: 'managed_agent', sessionId: 'sess_side_chat', isSideChat: true },
        action: RPC_METHOD.TASK_CHANGE, params
      }).allowed).toBe(false)
      const response = await dispatcher.handler.onRpcRequest(sideConn, {
        id: 'side-' + params.action, method: RPC_METHOD.TASK_CHANGE, params
      })
      expect(response.error?.code).toBe('UNAUTHORIZED')
    }

    // Main project session can create a top-level todo draft (with draft assigneeBotId, zero auto-trigger)
    const projCreateRes = await dispatcher.handler.onRpcRequest(projConn, {
      id: 'req-proj-create',
      method: RPC_METHOD.TASK_CHANGE,
      params: {
        action: 'create',
        fields: {
          title: 'Project Follow-up Draft',
          description: 'Clean up edge cases',
          priority: 1,
          assigneeBotId: 'bot_1'
        }
      }
    })
    expect(projCreateRes.error).toBeUndefined()
    const projDraft = projCreateRes.result as TaskRecord
    expect(projDraft.status).toBe('todo')
    expect(projDraft.author).toBe('session:sess_main_proj')
    expect(projDraft.activeLaunchId).toBeUndefined()
    expect(projDraft.schedule).toBeUndefined()
    expect(projDraft.sessionIds).toEqual([])
    expect(projDraft.history[0]).toMatchObject({
      action: 'create',
      author: 'session:sess_main_proj'
    })

    // Main Bot session can split subtasks & dependencies referencing its visible tasks
    const sub1Res = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-bot-sub1',
      method: RPC_METHOD.TASK_CHANGE,
      params: {
        action: 'create',
        fields: {
          title: 'Subtask 1: Schema',
          parent: boundParent.id,
          tags: ['backend']
        }
      }
    })
    expect(sub1Res.error).toBeUndefined()
    const sub1 = sub1Res.result as TaskRecord
    expect(sub1.parent).toBe(boundParent.id)
    expect(sub1.author).toBe('session:sess_main_bot')

    const sub2Res = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-bot-sub2',
      method: RPC_METHOD.TASK_CHANGE,
      params: {
        action: 'create',
        fields: {
          title: 'Subtask 2: Handler',
          parent: boundParent.id,
          depends: [sub1.id]
        }
      }
    })
    expect(sub2Res.error).toBeUndefined()
    const sub2 = sub2Res.result as TaskRecord
    expect(sub2.parent).toBe(boundParent.id)
    expect(sub2.depends).toEqual([sub1.id])

    // Referencing privateTask (or another session's projDraft, or nonexistent ID) in parent/depends is UNAUTHORIZED
    for (const badRef of [
      { parent: privateTask.id },
      { parent: privateTask.id.slice(0, 10) },
      { depends: [privateTask.id] },
      { parent: projDraft.id },
      { depends: [sub1.id, 'nonexistent-task-uid'] }
    ]) {
      const leakAttempt = await dispatcher.handler.onRpcRequest(botConn, {
        id: 'req-bad-ref',
        method: RPC_METHOD.TASK_CHANGE,
        params: {
          action: 'create',
          fields: { title: 'Cross-scope probe', ...badRef }
        }
      })
      expect(leakAttempt.error?.code).toBe('UNAUTHORIZED')
    }

    // Disallowed schedule / safety / sessionIds / source on create are UNAUTHORIZED
    for (const badCreate of [
      { action: 'create', fields: { title: 'Timed' }, at: Date.now() + 60_000 },
      {
        action: 'create',
        fields: { title: 'Recurring' },
        recurrence: { mode: 'calendar', frequency: 'daily' }
      },
      { action: 'create', fields: { title: 'Safety', launchSafetyMode: 'auto' } },
      { action: 'create', fields: { title: 'Self-bind', sessionIds: ['sess_main_bot'] } },
      { action: 'create', fields: { title: 'Spoof source', source: 'https://internal' } }
    ]) {
      const res = await dispatcher.handler.onRpcRequest(botConn, {
        id: 'req-bad-create',
        method: RPC_METHOD.TASK_CHANGE,
        params: badCreate
      })
      expect(res.error?.code).toBe('UNAUTHORIZED')
    }

    // boundOnly: true returns ONLY boundParent (protecting `harbor task current`),
    // while normal TASK_LIST includes every tree
    const boundOnlyRes = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-list-bound',
      method: RPC_METHOD.TASK_LIST,
      params: { boundOnly: true }
    })
    expect(boundOnlyRes.error).toBeUndefined()
    expect((boundOnlyRes.result as TaskRecord[]).map((t) => t.id)).toEqual([boundParent.id])

    const allVisibleRes = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-list-visible',
      method: RPC_METHOD.TASK_LIST,
      params: {}
    })
    expect(allVisibleRes.error).toBeUndefined()
    expect((allVisibleRes.result as TaskRecord[]).map((t) => t.id).sort()).toEqual(
      [boundParent.id, sub1.id, sub2.id, privateTask.id, projDraft.id, (childDraft.result as TaskRecord).id].sort()
    )

    // Parent owner can manage its subtree
    const renameSub1 = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-rename-sub1',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'edit', id: sub1.id, fields: { title: 'Subtask 1: Wire Schema' } }
    })
    expect(renameSub1.error).toBeUndefined()
    expect((renameSub1.result as TaskRecord).title).toBe('Subtask 1: Wire Schema')

    const noteSub1 = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-note-sub1',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'comment', id: sub1.id, note: 'Draft ready for review' }
    })
    expect(noteSub1.error).toBeUndefined()

    const startSub1 = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'req-start-sub1',
      method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'start', id: sub1.id, inlineParent: true }
    })
    expect(startSub1.error).toBeUndefined()
    expect(startSub1.result).toMatchObject({ inlineParent: true, status: 'in_progress' })
    expect((startSub1.result as TaskRecord).launchSessionId).toBeUndefined()
    const change = (params: Record<string, unknown>) => dispatcher.handler.onRpcRequest(botConn, {
      id: 'subtree', method: RPC_METHOD.TASK_CHANGE, params: { id: sub1.id, ...params }
    })
    expect((await change({ action: 'complete' })).error?.code).toBe('UNAUTHORIZED')
    expect((await change({ action: 'edit', fields: { depends: [privateTask.id] } })).error?.code).toBe('UNAUTHORIZED')
    const crossBot = await dispatcher.handler.onRpcRequest(botConn, {
      id: 'draft-other', method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'create', fields: { parent: boundParent.id, title: 'Other Bot', assigneeBotId: 'bot_2' } }
    })
    const otherId = (crossBot.result as TaskRecord).id
    expect((await change({ action: 'start', id: otherId })).error?.message).toContain('其他 Bot')
    expect(tasks.readyForBot()).toEqual([])
    tasks.command({ action: 'cancel', id: otherId })
    expect((await change({ action: 'edit', fields: { description: 'work', priority: 1 } })).error).toBeUndefined()
    for (const action of ['pauseTask', 'resumeTask', 'submitReview', 'returnReview', 'submitReview', 'complete']) {
      const result = await change({ action, note: 'evidence' })
      expect((result.result as TaskRecord).history.at(-1)).toMatchObject({ action, author: 'session:sess_main_bot' })
    }
    tasks.command({ action: 'complete', id: sub2.id })
    tasks.command({ action: 'complete', id: boundParent.id })
    expect((await change({ action: 'comment', note: 'expired' })).error?.code).toBe('UNAUTHORIZED')

    // Reopening TaskService from SQLite AND syncing to a peer preserves top-level `author = session:<id>`
    const reloaded = createTaskService(dbPath, { nodeId: HOST_A })
    const peerTasks = createTaskService(join(dir, 'peer.db'), { nodeId: 'b'.repeat(64) })
    try {
      const reloadedSub1 = reloaded.list().find((t) => t.id === sub1.id)!
      expect(reloadedSub1.author).toBe('session:sess_main_bot')
      expect(reloadedSub1.history[0]?.author).toBe('session:sess_main_bot')

      const delta = reloaded.exportSyncDelta({})
      peerTasks.applySyncBatch(HOST_A, 'HostA', delta.mutations)
      const syncedSub1 = peerTasks.list().find((t) => t.id === sub1.id)!
      expect(syncedSub1.author).toBe('session:sess_main_bot')
    } finally {
      reloaded.close()
      peerTasks.close()
    }
  })

  it('syncs task CLI instructions into Bot AGENTS.md only when task plugin is enabled and leaves zero residue when disabled', async () => {
    const dir = makeTempDir('hb-bot-task-plugin-')
    const storage = createSqliteStorage(join(dir, 'state.db'))
    const eventBus = createEventBus()
    const ptyRuntime = makePtyStub()
    const sessionService = createSessionService({
      types: builtInSessionTypes,
      storage,
      eventBus,
      ptyRuntime
    })
    onTestFinished(() => {
      sessionService.dispose()
      storage.close()
    })

    let taskEnabled = true
    const botService = createBotService({
      storage,
      eventBus,
      sessionService,
      botsRootDir: join(dir, 'bots'),
      isTaskPluginEnabled: () => taskEnabled
    })

    const created = await botService.create({ name: 'Steward', agentKind: 'claude' })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const agentsPath = join(created.value.homePath, 'AGENTS.md')
    const claudePath = join(created.value.homePath, 'CLAUDE.md')

    // Enabled -> includes concise commands & strict guardrails
    const enabledAgents = readFileSync(agentsPath, 'utf8')
    expect(enabledAgents).toContain('harbor task current --json')
    expect(enabledAgents).toContain('harbor task create')
    expect(enabledAgents).toContain('harbor task rename')
    expect(enabledAgents).toContain('harbor task note')
    for (const doc of [enabledAgents, readFileSync(claudePath, 'utf8')]) {
      expect(doc).toContain('Bookmarks and authorship grant no control')
      expect(doc).toContain('Never paste full chats, raw logs or credentials')
      expect(doc).toContain('harbor task get ID')
    }
    expect(readFileSync(claudePath, 'utf8')).toContain('harbor task create')
    expect(readFileSync(claudePath, 'utf8')).toContain('harbor task note')

    // Disabled -> re-sync (even with onlyIfModified: true) removes task references completely
    taskEnabled = false
    await botService.syncInstructions(created.value.botId, { onlyIfModified: true })
    const disabledAgents = readFileSync(agentsPath, 'utf8')
    expect(disabledAgents).not.toContain('harbor task')
    expect(readFileSync(claudePath, 'utf8')).not.toContain('harbor task')
  })
})
