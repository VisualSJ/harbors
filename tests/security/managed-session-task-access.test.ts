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
  it('allows only task.list, task.change(comment), and task.change(edit title-only) with verified sessionId', () => {
    const subject = { kind: 'managed_agent' as const, sessionId: 'sess_1' }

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

    // Disallowed edit fields & schedule params are denied
    for (const badParams of [
      { action: 'edit', id: 't1', fields: { description: 'tamper' } },
      { action: 'edit', id: 't1', fields: { title: 'ok', description: 'extra' } },
      { action: 'edit', id: 't1', fields: { acceptance: '- [x] self-check' } },
      { action: 'edit', id: 't1', fields: { assigneeBotId: 'bot_2' } },
      { action: 'edit', id: 't1', fields: { launchSafetyMode: 'auto' } },
      { action: 'edit', id: 't1', fields: { priority: 0 } },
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
      'create',
      'complete',
      'cancel',
      'delete',
      'start',
      'take',
      'backlog',
      'reopen',
      'archive',
      'restore',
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
      tasks,
      eventBus,
      dispatcher,
      setTaskPluginEnabled: (enabled: boolean) => {
        taskPluginEnabled = enabled
      },
      getNotifications: () => taskChangeNotifications
    }
  }

  it('scopes task.list strictly to bound sessions, returns full history, and enforces title-only edit + note with session author & grant invalidation', async () => {
    const { tasks, dispatcher, setTaskPluginEnabled, getNotifications } = setupHarness()

    const boundTask = tasks.command({
      action: 'create',
      fields: {
        title: 'Original Task Title',
        description: 'Detailed context',
        acceptance: '- [ ] Check A',
        assigneeBotId: 'bot_1'
      },
      at: Date.now() + 60_000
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

    // Unbound task must remain completely invisible and inaccessible
    const unboundTask = tasks.command({
      action: 'create',
      fields: { title: 'Private Unbound Task', description: 'Top secret' }
    })

    const managedConn = makeUnixConn('conn-managed', {
      managedAgent: true,
      managedSessionId: 'sess_bound'
    })
    dispatcher.handler.onConnect(managedConn)

    // 1. task.list even with compact: true returns ONLY bound tasks WITH full history & sessionMirrors
    const listRes = await dispatcher.handler.onRpcRequest(managedConn, {
      id: 'req-1',
      method: RPC_METHOD.TASK_LIST,
      params: { compact: true }
    })
    expect(listRes.error).toBeUndefined()
    const listed = listRes.result as TaskRecord[]
    expect(listed.map((t) => t.id).sort()).toEqual([boundTask.id, qualifiedBound.id].sort())
    const foundBound = listed.find((t) => t.id === boundTask.id)!
    expect(foundBound.history.some((h) => h.note === 'Initial human note')).toBe(true)
    expect(foundBound.sessionMirrors).toBeDefined()
    expect(foundBound.sessionRefs?.sess_peer?.scopeName).toBe('Frontend')

    // 2. Adding a note stamps author as session:<managedSessionId> and keeps active executionGrant intact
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
    expect(noted.executionGrant?.authorizationStatus).toBe('active')

    // 3. Renaming title records old -> new audit trail, stamps session author, and preserves grant invalidation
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
    expect(renamed.executionGrant?.authorizationStatus).toBe('invalidated')
    expect(renamed.history.some((h) => h.action === 'grant_invalidated')).toBe(true)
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
      { action: 'edit', id: boundTask.id, fields: { title: 'x', description: 'tampered' } },
      { action: 'edit', id: boundTask.id, fields: { launchSafetyMode: 'bypass' } },
      { action: 'complete', id: boundTask.id },
      { action: 'delete', id: boundTask.id },
      { action: 'start', id: boundTask.id },
      { action: 'link', id: boundTask.id, sessionId: 'sess_evil' }
    ].entries()) {
      const denied = await dispatcher.handler.onRpcRequest(managedConn, {
        id: `req-deny-${idx}`,
        method: RPC_METHOD.TASK_CHANGE,
        params
      })
      expect(denied.error?.code).toBe('UNAUTHORIZED')
    }

    // 6. Spoofing via fromBotSession without verified conn.managedSessionId is UNAUTHORIZED
    const unverifiedConn = makeUnixConn('conn-spoof', { managedAgent: true })
    dispatcher.handler.onConnect(unverifiedConn)
    const spoofed = await dispatcher.handler.onRpcRequest(unverifiedConn, {
      id: 'req-spoof',
      method: RPC_METHOD.TASK_LIST,
      params: { fromBotSession: 'sess_bound' }
    })
    expect(spoofed.error?.code).toBe('UNAUTHORIZED')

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
    expect(enabledAgents).toContain('harbor task rename')
    expect(enabledAgents).toContain('harbor task note')
    expect(enabledAgents).toContain('Never rename a task title proactively')
    expect(readFileSync(claudePath, 'utf8')).toContain('harbor task note')

    // Disabled -> re-sync (even with onlyIfModified: true) removes task references completely
    taskEnabled = false
    await botService.syncInstructions(created.value.botId, { onlyIfModified: true })
    const disabledAgents = readFileSync(agentsPath, 'utf8')
    expect(disabledAgents).not.toContain('harbor task')
    expect(readFileSync(claudePath, 'utf8')).not.toContain('harbor task')
  })
})
