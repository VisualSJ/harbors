import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  hostKey,
  ok,
  RPC_METHOD,
  type AgentEvent,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type SessionRecord,
  type TaskRecord
} from '@harbor/contracts'
import {
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createTaskService,
  createWorkerService,
  createWorkspaceService
} from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'

const REMOTE_HOST = 'f'.repeat(64)

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@harbors.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Harbor Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'index.ts'), 'export const v = 1\n', 'utf8')
  execFileSync('git', ['add', 'index.ts'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
}

function makeConn(
  id: string,
  opts: {
    kind?: 'frontend' | 'cli'
    managedAgent?: boolean
    managedSessionId?: string
  } = {}
): DispatcherConnection {
  const kind = opts.kind ?? 'frontend'
  return {
    id,
    clientKind: kind,
    transport: kind === 'cli' ? 'unix' : 'ws',
    capabilities: [],
    ...(opts.managedAgent ? { managedAgent: true } : {}),
    ...(opts.managedSessionId ? { managedSessionId: opts.managedSessionId } : {}),
    sendFrame: () => true,
    sendEvent: () => true,
    sendPtyData: () => true,
    close: () => {}
  }
}

describe('PR 3 RPC orchestration: stop-all subtasks, wait barrier, smart read, task inheritance, worktrees & same-Bot cross-chat ops', () => {
  function setupFixture(offline = () => false) {
    const rootDir = makeTempDir('hb-pr3-rpc-')
    const repoDir = join(rootDir, 'project-repo')
    const unregisteredDir = join(rootDir, 'unregistered-repo')
    initGitRepo(repoDir)
    initGitRepo(unregisteredDir)

    const dbPath = join(rootDir, 'state.db')
    const storage = createSqliteStorage(dbPath)
    onTestFinished(() => storage.close())
    const eventBus = createEventBus()
    const ptyStub = {
      listSessionIds: () => [],
      onData: () => () => {},
      onExit: () => () => {}
    } as unknown as IPtyRuntime

    const tasks = createTaskService(join(rootDir, 'tasks.db'), { nodeId: 'a'.repeat(64) })
    onTestFinished(() => tasks.close())
    const workers = createWorkerService(dbPath, eventBus)
    onTestFinished(() => workers.close())

    let onArchived = (_s: SessionRecord) => {}
    const sessionService = createSessionService({
      storage,
      eventBus,
      ptyRuntime: ptyStub,
      archiveBlocker: (id) => workers.archiveBlocker(id),
      onSessionArchived: (s) => onArchived(s)
    })
    onTestFinished(() => sessionService.dispose())

    const workspaceService = createWorkspaceService({
      storage,
      eventBus,
      worktreesRoot: join(rootDir, 'worktrees'),
      removalsDir: join(rootDir, 'removals'),
      closeSession: async (id) => {
        const res = await sessionService.stopSession(id)
        return res.ok ? ok(undefined) : res
      }
    })
    onArchived = (s) => {
      if (s.launch?.managedWorktree) {
        void workspaceService.cleanupManagedWorkerWorktree?.(s.launch.managedWorktree, s.sessionId)
      }
    }

    const spawnedEnvs = new Map<string, Readonly<Record<string, string>> | undefined>()
    const emitters = new Map<string, (ev: AgentEvent) => void>()
    const interruptedSessions: string[] = []
    let autoCompleteTurns = true
    let customReplyGenerator: ((sessionId: string, prompt: string) => string[]) | undefined

    const adapter: IAgentAdapter = {
      kind: 'codex',
      supportsStructured: true,
      manifest: {
        kind: 'codex',
        displayName: 'Codex',
        description: 'Codex',
        defaultCommand: 'codex',
        supportsStructured: true,
        supportsPty: false,
        supportsResume: true,
        supportsInterrupt: true,
        source: 'builtin'
      },
      async spawnStructured(opts) {
        spawnedEnvs.set(opts.sessionId, opts.env)
        let listener: ((ev: AgentEvent) => void) | undefined
        let turnSeq = 0
        return ok({
          sessionId: opts.sessionId,
          agentKind: 'codex',
          onEvent(fn) {
            listener = fn
            emitters.set(opts.sessionId, fn)
            fn({
              type: 'agent.session_bound',
              externalSessionId: `ext_${opts.sessionId}`,
              resumable: true,
              title: 'Auto adapter bound title that must not clobber explicit --title'
            })
            return () => {
              if (listener === fn) listener = undefined
              emitters.delete(opts.sessionId)
            }
          },
          async sendTurn(content, turnOpts) {
            if (turnOpts?.interrupt && !content.trim()) {
              interruptedSessions.push(opts.sessionId)
              listener?.({ type: 'turn.finished', turnId: `t_${turnSeq}`, outcome: 'interrupted' })
              listener?.({ type: 'session.status', status: 'idle' })
              return ok(undefined)
            }
            turnSeq += 1
            const tid = `t_${turnSeq}`
            listener?.({ type: 'turn.started', turnId: tid, userPrompt: content })
            if (autoCompleteTurns) {
              const deltas = customReplyGenerator?.(opts.sessionId, content) ?? [`reply:${tid}`]
              for (let i = 0; i < deltas.length; i++) {
                listener?.({
                  type: 'message.delta',
                  turnId: tid,
                  messageId: `m_${tid}_${i}`,
                  role: 'assistant',
                  delta: deltas[i]!
                })
              }
              listener?.({ type: 'turn.finished', turnId: tid, outcome: 'completed' })
              listener?.({ type: 'session.status', status: 'idle' })
            }
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async stop() {
            interruptedSessions.push(opts.sessionId)
            return ok(undefined)
          }
        })
      }
    }

    const registry: IAgentRegistry = {
      register: () => {},
      unregister: () => false,
      getAdapter: (k) => (k === 'codex' ? adapter : undefined),
      listKinds: () => ['codex'],
      listManifests: () => [adapter.manifest],
      catalog: async () => [{ ...adapter.manifest, resolvedBinaryPath: '/bin/codex', installed: true }],
      detector: { detectFromProcess: () => null },
      hookBridge: { parseHook: () => [] }
    }

    const resolveTaskId = ({
      sessionId,
      createdBySessionId
    }: {
      readonly sessionId: string
      readonly createdBySessionId?: string | null
    }) => {
      const localNid = tasks.getNodeId()
      const matches = (t: TaskRecord, sid: string) => {
        if (t.archived) return false
        const ids = t.sessionIds?.length ? t.sessionIds : t.sessionId ? [t.sessionId] : []
        const qual = localNid ? hostKey(localNid, sid) : undefined
        return (
          t.launchSessionId === sid ||
          ids.includes(sid) ||
          (qual !== undefined && ids.includes(qual))
        )
      }
      const all = tasks.list()
      return (
        all.find((t) => matches(t, sessionId))?.id ??
        (createdBySessionId ? all.find((t) => matches(t, createdBySessionId))?.id : undefined)
      )
    }

    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime: ptyStub,
      agentRegistry: registry,
      harborHome: rootDir,
      resolveTaskId
    })
    onTestFinished(() => supervisor.dispose())
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: supervisor.hibernate,
      stop: supervisor.stop
    })

    const botService = createBotService({
      storage,
      eventBus,
      sessionService,
      botsRootDir: join(rootDir, 'bots')
    })

    const remoteDelegateCalls: Array<{ action: string; sessionId?: string }> = []
    const dispatcher = createRpcDispatcher({
      tasks,
      workers,
      eventBus,
      ptyRuntime: ptyStub,
      workspaceService,
      sessionService,
      agentSupervisor: supervisor,
      botService,
      defaults: storage.defaults,
      resolvePeerHost: () => REMOTE_HOST,
      delegatePeer: async (_host, input) => {
        remoteDelegateCalls.push({ action: input.action, sessionId: input.sessionId })
        if (offline()) throw Error('Offline')
        return {
          hostId: REMOTE_HOST,
          hostName: 'Remote Mac',
          sessionId: input.reservedSessionId ?? input.sessionId ?? 'sess_rem',
          botId: input.botId ?? 'bot_rem',
          title: input.title ?? 'Remote Task',
          beforeSeq: 0,
          sessionState: 'present',
          status: input.action === 'stop' ? 'interrupted' : 'running'
        }
      },
      getMetadata: () => ({
        pid: 1,
        bootId: 'boot-pr3',
        protocolVersion: 1,
        socketPath: '',
        wsUrl: '',
        startedAtMs: 1
      }),
      onShutdown: () => {}
    })
    onTestFinished(() => dispatcher.dispose())

    const uiConn = makeConn('ui-1', { kind: 'frontend' })
    dispatcher.handler.onConnect(uiConn)

    return {
      rootDir,
      repoDir,
      unregisteredDir,
      tasks,
      workers,
      workspaceService,
      sessionService,
      supervisor,
      botService,
      dispatcher,
      uiConn,
      spawnedEnvs,
      emitters,
      interruptedSessions,
      remoteDelegateCalls,
      setAutoComplete: (v: boolean) => {
        autoCompleteTurns = v
      },
      setCustomReply: (fn?: (sid: string, prompt: string) => string[]) => {
        customReplyGenerator = fn
      }
    }
  }

  it('requires an explicit live inline owner chain and prefers the current child over siblings', async () => {
    const f = setupFixture()
    const ws = await f.workspaceService.registerExisting(f.repoDir, 'main')
    const bot = await f.botService.create({ name: 'Owner', agentKind: 'codex' })
    if (!ws.ok || !bot.ok) throw Error('setup')
    const makeParent = async (name: string) => {
      const chat = await f.botService.createSession(bot.value.botId, name)
      if (!chat.ok) throw Error('chat')
      const managedSessionId = chat.value.sessionId
      const conn = makeConn(name, { kind: 'cli', managedAgent: true, managedSessionId })
      f.dispatcher.handler.onConnect(conn)
      return conn
    }
    const a = await makeParent('upstream')
    const draft = f.tasks.command({ action: 'create', fields: { title: 'parent', assigneeBotId: bot.value.botId } })
    const parent: TaskRecord = { ...draft, status: 'in_progress', launchSessionId: a.managedSessionId! }
    const child = { ...draft, id: 'child', status: 'in_progress' as const, parent: parent.id, inlineParent: true }
    let rows: TaskRecord[] = [parent, child]
    vi.spyOn(f.tasks, 'list').mockImplementation(() => rows)
    const start = (id: string, taskId: string, extra = {}) => f.dispatcher.handler.onRpcRequest(a, {
      id, method: RPC_METHOD.WORKER_START, params: { workspaceId: ws.value.workspaceId, initialPrompt: id, taskId, ...extra }
    })
    for (const override of [{ inlineParent: false }, { launchSessionId: 'another' }, { parent: 'missing' },
      { manualHold: true }, { wakeUncertain: true }, { stopPending: true }, { status: 'paused' }, { status: 'pending_review' }]) {
      rows = [parent, { ...child, ...override } as TaskRecord]
      expect((await start('blocked', child.id)).error).toBeDefined()
    }
    rows = [parent, child]
    const first = await start('child-start', child.id)
    expect(first.error).toBeUndefined()
    const { sessionId, dispatchId } = first.result as SessionRecord & { dispatchId: string }
    expect(f.workers.latest(sessionId)?.taskId).toBe(child.id)
    await f.dispatcher.handler.onRpcRequest(a, { id: 'ack', method: RPC_METHOD.WORKER_READ, params: { dispatchId } })
    const sibling = { ...child, id: 'sibling' }
    rows = [parent, { ...child, status: 'done' } as TaskRecord, sibling]
    expect((await start('sibling-start', sibling.id)).result).toMatchObject({ sessionId, reused: true })
    expect((await start('parent', parent.id)).result).not.toMatchObject({ sessionId })
    expect((await start('sibling-again', sibling.id)).result).toMatchObject({ sessionId, reused: true })
  })

  it.each(['dependencies', 'independent siblings'])('serially reuses acknowledged %s with a fresh dispatch and rejects stale control', async relation => {
    const f = setupFixture()
    const ws = await f.workspaceService.registerExisting(f.repoDir, 'main')
    const bot = await f.botService.create({ name: 'Owner', agentKind: 'codex' })
    if (!ws.ok || !bot.ok) throw Error('setup')
    const makeParent = async (name: string) => {
      const chat = await f.botService.createSession(bot.value.botId, name)
      if (!chat.ok) throw Error('chat')
      const managedSessionId = chat.value.sessionId
      const conn = makeConn(name, { kind: 'cli', managedAgent: true, managedSessionId })
      f.dispatcher.handler.onConnect(conn)
      return conn
    }
    const a = await makeParent('upstream')
    const b = await makeParent('downstream')
    const parent = relation === 'independent siblings'
      ? f.tasks.command({ action: 'create', fields: { title: 'shared parent' } }).id : null
    const bind = (conn: DispatcherConnection, depends: string[]) => {
      const { id } = f.tasks.command({ action: 'create', fields: { title: conn.id, parent, depends, assigneeBotId: bot.value.botId } })
      const started = f.tasks.command({ action: 'start', id })
      f.tasks.linkSession(id, started.version, conn.managedSessionId!)
      return id
    }
    const start = (conn: DispatcherConnection, id: string, taskId: string, extra = {}) =>
      f.dispatcher.handler.onRpcRequest(conn, { id, method: RPC_METHOD.WORKER_START,
        params: { workspaceId: ws.value.workspaceId, initialPrompt: id, taskId, ...extra } })
    const first = bind(a, [])
    const created = await start(a, 'implement', first)
    expect(created.error).toBeUndefined()
    const { sessionId, dispatchId } = created.result as SessionRecord & { dispatchId: string }
    f.tasks.command({ action: 'complete', id: first })
    const second = bind(b, parent ? [] : [first])
    expect((await start(b, 'fake', first, { newSession: true })).error).toBeDefined()
    expect((await start(b, 'unread', second, { reuseSessionId: sessionId })).error).toBeDefined()
    await f.dispatcher.handler.onRpcRequest(a, { id: 'read', method: RPC_METHOD.WORKER_READ, params: { dispatchId } })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.repoDir, stdio: 'ignore' })
    git('switch', '-c', 'another')
    expect((await start(b, 'wrong-checkout', second, { reuseSessionId: sessionId })).error).toBeDefined()
    git('switch', 'main')
    const review = await start(b, 'review', second, { independentReview: true })
    expect(review.error).toBeUndefined()
    expect((review.result as SessionRecord).sessionId).not.toBe(sessionId)
    f.setAutoComplete(false)
    const next = await start(b, 'continue', second)
    expect(next.result).toMatchObject({ sessionId, reused: true })
    const handoff = f.supervisor.listAgentEvents(sessionId, 0).map(e => e.event)
      .findLast(e => e.type === 'turn.started')
    expect(handoff).toMatchObject({ userPrompt: expect.stringContaining('Current dispatch task ' + JSON.stringify(second)) })
    expect(handoff).toMatchObject({ userPrompt: expect.stringContaining('continue') })
    const current = f.workers.open(sessionId)!
    expect(current).toMatchObject({ taskId: second, parentSessionId: b.managedSessionId, previousDispatchId: dispatchId })
    expect(current.dispatchId).not.toBe(dispatchId)
    for (const caller of [a, b]) {
      expect((await f.dispatcher.handler.onRpcRequest(caller, { id: 'late', method: RPC_METHOD.WORKER_STOP,
        params: { sessionId, dispatchId } })).error).toBeDefined()
    }
    expect(f.workers.open(sessionId)?.dispatchId).toBe(current.dispatchId)
    f.emitters.get(sessionId)!({ type: 'turn.finished', outcome: 'completed', turnId: current.turnId! })
    f.emitters.get(sessionId)!({ type: 'session.status', status: 'idle' })
    expect(f.workers.unconsumedByParent(b.managedSessionId!).map(d => d.dispatchId)).toContain(current.dispatchId)
    expect(f.workers.unconsumedByParent(a.managedSessionId!)).toHaveLength(0)
    f.setAutoComplete(true)
    await f.supervisor.sendTurn(sessionId, 'user takes over')
    expect((await start(b, 'taken', second, { reuseSessionId: sessionId })).error).toBeDefined()
  })

  it('reuses only matching task dispatches and protects idle work from other conversations', async () => {
    const f = setupFixture()
    const ws = await f.workspaceService.registerExisting(f.repoDir, 'main')
    const bot = await f.botService.create({ name: 'Owner', agentKind: 'codex' })
    if (!ws.ok || !bot.ok) throw Error('setup')
    const makeParent = async (name: string) => {
      const chat = await f.botService.createSession(bot.value.botId, name)
      if (!chat.ok) throw Error('chat')
      const managedSessionId = chat.value.sessionId
      const conn = makeConn(name, { kind: 'cli', managedAgent: true, managedSessionId })
      f.dispatcher.handler.onConnect(conn)
      return conn
    }
    const a = await makeParent('first')
    const b = await makeParent('second')
    const bind = (conn: DispatcherConnection) => {
      const { id } = f.tasks.command({ action: 'create', fields: { title: conn.id, assigneeBotId: bot.value.botId } })
      const started = f.tasks.command({ action: 'start', id })
      f.tasks.linkSession(id, started.version, conn.managedSessionId!)
      return id
    }
    const start = (conn: DispatcherConnection, id: string, extra = {}) =>
      f.dispatcher.handler.onRpcRequest(conn, { id, method: RPC_METHOD.WORKER_START,
        params: { workspaceId: ws.value.workspaceId, initialPrompt: 'implement', ...extra } })
    f.tasks.command({ action: 'create', fields: { title: 'bookmark', sessionIds: [a.managedSessionId!] } })
    const first = await start(a, 'bookmark')
    expect(first.error).toBeUndefined()
    const bookmark = (first.result as SessionRecord).sessionId
    expect(f.workers.latest(bookmark)?.taskId).toBeNull()
    const taskId = bind(a)
    bind(b)
    const created = await start(a, 'create')
    expect(created.error).toBeUndefined()
    const worker = (created.result as SessionRecord).sessionId
    expect(worker).not.toBe(bookmark)
    expect(f.workers.latest(worker)).toMatchObject({ taskId, status: 'completed' })
    const retry = await start(a, 'reuse')
    expect(retry.result).toMatchObject({ sessionId: worker, reused: true })
    await start(a, 'reuse')
    expect(f.workers.list(worker)).toHaveLength(2)
    expect((await start(b, 'steal', { reuseSessionId: worker, taskId })).error?.message).toContain('占用')
    for (const method of [RPC_METHOD.WORKER_SEND, RPC_METHOD.AGENT_SEND_TURN, RPC_METHOD.SESSION_ARCHIVE]) {
      expect((await f.dispatcher.handler.onRpcRequest(b, { id: method, method,
        params: { sessionId: worker, content: 'steal' } })).error).toBeDefined()
    }
    expect((await start(a, 'fresh', { newSession: true })).result).not.toMatchObject({ sessionId: worker })
    expect((await start(a, 'choose', { reuseSessionId: worker })).result).toMatchObject({ sessionId: worker })
    const leaf = makeConn('leaf', { kind: 'cli', managedAgent: true, managedSessionId: worker })
    f.dispatcher.handler.onConnect(leaf)
    expect((await start(leaf, 'nested')).error?.code).toBe('UNAUTHORIZED')
    expect((await start(a, 'escape', { cwd: f.unregisteredDir })).error).toBeDefined()
    const manual = await f.supervisor.createStructuredAgent({ workspaceId: ws.value.workspaceId,
      cwd: ws.value.path, kind: 'codex', title: 'user' })
    if (!manual.ok) throw Error('manual')
    const reuseSessionId = manual.value.sessionId
    expect((await start(a, 'manual', { reuseSessionId })).error).toBeDefined()
    expect((await start(f.uiConn, 'selected', { reuseSessionId, parentSessionId: a.managedSessionId })).result)
      .toMatchObject({ sessionId: reuseSessionId, reused: true })
    expect((await start(a, 'again', { reuseSessionId })).error).toBeDefined()
    f.setAutoComplete(false)
    expect((await start(a, 'active', { reuseSessionId: worker })).error).toBeUndefined()
    expect((await start(a, 'busy', { reuseSessionId: worker })).error?.code).toBe('CONFLICT')
    expect((await start(a, 'fallback')).result).not.toMatchObject({ sessionId: worker })
    rmSync(f.repoDir, { recursive: true })
    expect((await start(a, 'missing')).error?.code).toBe('UNAUTHORIZED')
    symlinkSync(f.unregisteredDir, f.repoDir, 'junction')
    expect((await start(a, 'redirected', { reuseSessionId: worker })).error?.code).toBe('UNAUTHORIZED')
    expect((await start(a, 'redirected-wt', { worktree: true })).error?.code).toBe('UNAUTHORIZED')
  })

  it('allows archived history from a main session and isolates side chats, stale callers and raw streams', async () => {
    const f = setupFixture()
    const ws = await f.workspaceService.registerExisting(f.repoDir, 'main')
    if (!ws.ok) throw Error(ws.error.message)
    const create = async (title: string, sideOfSessionId?: string) => {
      const chat = await f.supervisor.createStructuredAgent({
        workspaceId: ws.value.workspaceId, cwd: f.repoDir, kind: 'codex', title, sideOfSessionId
      })
      if (!chat.ok) throw Error(chat.error.message)
      return chat.value.sessionId
    }
    const main = await create('Main')
    const side = await create('Side', main)
    const prior = await create('Prior')
    expect(await f.sessionService.archiveSession(prior)).toMatchObject({ ok: true })
    const read = (managedSessionId: string | undefined, sessionId: string, method: string = RPC_METHOD.SESSION_HISTORY) => {
      const conn = makeConn('reader-' + managedSessionId, { kind: 'cli', managedAgent: true, managedSessionId })
      f.dispatcher.handler.onConnect(conn)
      return f.dispatcher.handler.onRpcRequest(conn, { id: 'read', method, params: { sessionId } })
    }
    expect((await read(main, prior)).result).toMatchObject({ items: [] })
    expect((await read(side, side)).result).toMatchObject({ items: [] })
    for (const caller of [undefined, 'missing', prior, side]) {
      expect((await read(caller, main)).error?.code).toBe('UNAUTHORIZED')
    }
    expect((await read(main, side)).error?.code).toBe('UNAUTHORIZED')
    for (const method of [RPC_METHOD.AGENT_HISTORY, RPC_METHOD.AGENT_SUBSCRIBE]) {
      expect((await read(main, prior, method)).error?.code).toBe('UNAUTHORIZED')
    }
  })

  it('reports startup time and separate session counts', async () => {
    const f = setupFixture()
    const res = await f.dispatcher.handler.onRpcRequest(f.uiConn, {
      id: 'status', method: RPC_METHOD.DAEMON_STATUS, params: {}
    })
    expect(res.result).toMatchObject({ running: true, startedAtMs: 1, activeSessions: 0, activePtySessions: 0 })
    expect(res.result).not.toHaveProperty('uptimeMs')
  })

  it('keeps borrowed and legacy branches and removes only newly created branches', async () => {
    const { workspaceService, repoDir } = setupFixture()
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim()
    git('branch', 'borrowed')
    for (const branch of ['borrowed', 'legacy', 'switched', 'created']) {
      const result = await workspaceService.createManagedWorkerWorktree!({ repoPath: repoDir, branch })
      if (!result.ok) throw Error(result.error.message)
      expect(result.value.branchCreated).toBe(branch !== 'borrowed')
      const { path, repoPath, baseCommit } = result.value
      if (branch === 'switched') git('-C', path, 'switch', '--quiet', '-c', 'different')
      const metadata = branch === 'legacy' ? { branch, path, repoPath, baseCommit } : result.value
      expect(await workspaceService.cleanupManagedWorkerWorktree!(metadata)).toEqual({ removed: true })
      expect(git('branch', '--list', branch)).toBe(branch === 'created' ? '' : branch)
    }
  })

  it('waits through a remote approval boundary and reads complete code points', async () => {
    const f = setupFixture()
    const { dispatchId } = f.workers.start({
      parentSessionId: 'parent', workerSessionId: hostKey(REMOTE_HOST, 'remote'),
      botId: 'bot', title: 'Remote', source: 'bot', beforeSeq: 0, requestId: 'remote'
    })
    f.workers.syncRemote(dispatchId, {
      status: 'waiting_approval', resultSummary: JSON.stringify({ assistantReply: '😀A' })
    })
    const wait = await f.dispatcher.handler.onRpcRequest(f.uiConn, {
      method: RPC_METHOD.WORKER_WAIT, id: 'approval', params: { dispatchIds: [dispatchId, dispatchId], timeoutMs: 100 }
    })
    expect(wait.result).toMatchObject({
      allSettled: true, items: [{ dispatch: { status: 'waiting_approval', finishedAtMs: null } }]
    })
    for (const [start, offset, assistantReply, nextOffset] of [
      [0, 0, '😀', 2], [1, 2, 'A', null], [2, 2, 'A', null], [3, 3, '', null]
    ] as const) {
      const res = await f.dispatcher.handler.onRpcRequest(f.uiConn, {
        id: 'remote-page', method: RPC_METHOD.WORKER_READ, params: { dispatchId, offset: start, limit: 1 }
      })
      expect(res.result).toMatchObject({ summary: { offset, assistantReply, nextOffset, totalChars: 3 } })
    }
  })

  it('supports idle parent one-click worker.stop --all across local & remote child dispatches without self-waking parent', async () => {
    const f = setupFixture()
    const wsRes = await f.workspaceService.registerExisting(f.repoDir, 'main-project')
    expect(wsRes.ok).toBe(true)
    if (!wsRes.ok) return

    const botRes = await f.botService.create({ name: 'Alpha', agentKind: 'codex' })
    expect(botRes.ok).toBe(true)
    if (!botRes.ok) return
    const parentRes = await f.botService.createSession(botRes.value.botId, 'Parent Idle Chat')
    expect(parentRes.ok).toBe(true)
    if (!parentRes.ok) return
    const parentId = parentRes.value.sessionId

    const botCli = makeConn('cli-parent', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: parentId
    })
    f.dispatcher.handler.onConnect(botCli)

    f.setAutoComplete(false)
    const localStart = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 's1',
      method: RPC_METHOD.WORKER_START,
      params: {
        workspaceId: wsRes.value.workspaceId,
        title: 'Custom Explicit Worker Title',
        initialPrompt: 'Long running local task'
      }
    })
    expect(localStart.error).toBeUndefined()
    const localWorker = localStart.result as SessionRecord & { dispatchId: string }
    expect(localWorker.title).toBe('Custom Explicit Worker Title')

    const remoteStart = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 's2',
      method: RPC_METHOD.WORKER_START,
      params: {
        targetBotId: 'bot_rem',
        targetHost: REMOTE_HOST,
        title: 'Remote Child Bot',
        initialPrompt: 'Long running remote task'
      }
    })
    expect(remoteStart.error).toBeUndefined()
    const remoteWorker = remoteStart.result as SessionRecord & { dispatchId: string }

    // Parent is idle/dormant waiting for 2 active subtasks
    const parentBefore = (
      await f.dispatcher.handler.onRpcRequest(f.uiConn, {
        id: 'g1',
        method: RPC_METHOD.SESSION_GET,
        params: { sessionId: parentId }
      })
    ).result as SessionRecord
    expect(parentBefore.execution?.activeWorkerCount).toBe(2)

    for (const params of [
      { parentSessionId: parentId },
      { parentSessionId: parentId, all: false },
      { parentSessionId: parentId, all: true, sessionId: localWorker.sessionId }
    ]) {
      const res = await f.dispatcher.handler.onRpcRequest(f.uiConn, {
        id: 'invalid-stop', method: RPC_METHOD.WORKER_STOP, params
      })
      expect(res.error?.code).toBe('INVALID_ARGUMENT')
    }
    expect(f.workers.get(localWorker.dispatchId)?.finishedAtMs).toBeNull()
    expect(f.workers.get(remoteWorker.dispatchId)?.finishedAtMs).toBeNull()
    expect(f.interruptedSessions).toEqual([])
    expect(f.remoteDelegateCalls.some(c => c.action === 'stop')).toBe(false)

    // User clicks "停止在途子任务 (2)" from frontend UI
    const stopAllRes = await f.dispatcher.handler.onRpcRequest(f.uiConn, {
      id: 'stop-all',
      method: RPC_METHOD.WORKER_STOP,
      params: { parentSessionId: parentId, all: true }
    })
    expect(stopAllRes.error).toBeUndefined()
    expect(stopAllRes.result).toMatchObject({
      parentSessionId: parentId,
      stoppedCount: 2
    })

    expect(f.workers.get(localWorker.dispatchId)?.status).toBe('interrupted')
    expect(f.workers.get(remoteWorker.dispatchId)?.status).toBe('interrupted')
    expect(f.interruptedSessions).toContain(localWorker.sessionId)
    expect(f.remoteDelegateCalls.some((c) => c.action === 'stop')).toBe(true)
    // Outbox remains empty so parent is NOT woken back up!
    expect(f.workers.outbox.due()).toEqual([])

    const parentAfter = (
      await f.dispatcher.handler.onRpcRequest(f.uiConn, {
        id: 'g2',
        method: RPC_METHOD.SESSION_GET,
        params: { sessionId: parentId }
      })
    ).result as SessionRecord
    expect(parentAfter.execution?.activeWorkerCount).toBe(0)
  })

  it('keeps failed remote stops retryable and confirms the dispatch only after acknowledgement', async () => {
    let offline = true
    const f = setupFixture(() => offline)
    const bot = await f.botService.create({ name: 'Origin', agentKind: 'codex' })
    if (!bot.ok) throw Error(bot.error.message)
    const parent = await f.botService.createSession(bot.value.botId)
    if (!parent.ok) throw Error(parent.error.message)
    const parentSessionId = parent.value.sessionId
    const d = f.workers.start({ workerSessionId: hostKey(REMOTE_HOST, 'remote'), parentSessionId,
      botId: bot.value.botId, requestId: 'dispatch', source: 'bot', title: 'Remote', beforeSeq: 0 })
    const stop = (id: string) => f.dispatcher.handler.onRpcRequest(f.uiConn, {
      id, method: RPC_METHOD.WORKER_STOP, params: { parentSessionId, all: true }
    })
    expect((await stop('offline')).error?.code).toBe('OUTCOME_UNKNOWN')
    expect(f.workers.openRemote()).toMatchObject([{ dispatchId: d.dispatchId, status: 'uncertain' }])
    f.workers.syncRemote(d.dispatchId, { status: 'completed', endSeq: 10 })
    expect(f.workers.pendingStop(f.workers.get(d.dispatchId)!)).toBe(true)
    expect(f.workers.resolve(d.dispatchId)).toBe(false)
    offline = false
    expect((await stop('retry')).result).toMatchObject({ stoppedCount: 1 })
    expect(f.workers.get(d.dispatchId)?.status).toBe('interrupted')
    expect(f.workers.outbox.due()).toEqual([])
  })

  it('supports worker.wait barriers (--dispatch id1,id2 & --all) and worker.read cross-turn aggregation, >2MiB smart truncation, pagination & changedFiles', async () => {
    const f = setupFixture()
    const wsRes = await f.workspaceService.registerExisting(f.repoDir, 'main-project')
    if (!wsRes.ok) throw new Error(wsRes.error.message)
    const botRes = await f.botService.create({ name: 'Builder', agentKind: 'codex' })
    if (!botRes.ok) throw new Error(botRes.error.message)
    const parentRes = await f.botService.createSession(botRes.value.botId, 'Orchestrator')
    if (!parentRes.ok) throw new Error(parentRes.error.message)
    const parentId = parentRes.value.sessionId
    const botCli = makeConn('cli-orch', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: parentId
    })
    f.dispatcher.handler.onConnect(botCli)

    // Start 2 in-flight workers asynchronously, complete them while worker.wait --all is waiting
    f.setAutoComplete(false)
    const w1Res = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'w1',
      method: RPC_METHOD.WORKER_START,
      params: { workspaceId: wsRes.value.workspaceId, initialPrompt: 'Task 1' }
    })
    const w2Res = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'w2',
      method: RPC_METHOD.WORKER_START,
      params: { workspaceId: wsRes.value.workspaceId, initialPrompt: 'Task 2' }
    })
    const w1 = w1Res.result as SessionRecord & { dispatchId: string }
    const w2 = w2Res.result as SessionRecord & { dispatchId: string }

    const waitAllPromise = f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'wait-all',
      method: RPC_METHOD.WORKER_WAIT,
      params: { all: true, timeoutMs: 5000 }
    })

    // Emit multi-turn output on w1 (> 2.5 MiB total streamed across Turn 1 and Turn 2!) and normal output on w2
    const timer1 = setTimeout(() => {
      const emit1 = f.emitters.get(w1.sessionId)
      if (!emit1) return
      const headMarker = 'HEAD_MARKER_ALPHA_' + 'A'.repeat(15_000)
      const streamChunk = 'M'.repeat(250_000)
      const tailMarker = 'Z'.repeat(15_000) + '_TAIL_MARKER_OMEGA'
      emit1({
        type: 'message.delta',
        turnId: 't_1',
        messageId: 'm1',
        role: 'assistant',
        delta: headMarker
      })
      // Simulate a second turn inside the same dispatch range streaming > 2.5 MiB of deltas
      emit1({ type: 'turn.started', turnId: 't_1_followup', userPrompt: 'continue' })
      for (let i = 0; i < 10; i++) {
        emit1({
          type: 'message.delta',
          turnId: 't_1_followup',
          messageId: 'm2',
          role: 'assistant',
          delta: streamChunk
        })
      }
      emit1({
        type: 'message.delta',
        turnId: 't_1_followup',
        messageId: 'm2',
        role: 'assistant',
        delta: tailMarker
      })
      emit1({ type: 'turn.finished', turnId: 't_1_followup', outcome: 'completed' })
    }, 25)
    onTestFinished(() => clearTimeout(timer1))

    // Finish t_1 on w1 & w2 so both dispatches settle cleanly
    const timer2 = setTimeout(() => {
      const emit1 = f.emitters.get(w1.sessionId)
      if (emit1) {
        emit1({ type: 'turn.finished', turnId: 't_1', outcome: 'completed' })
        emit1({ type: 'session.status', status: 'idle' })
      }
      const emit2 = f.emitters.get(w2.sessionId)
      if (emit2) {
        emit2({
          type: 'message.delta',
          turnId: 't_1',
          messageId: 'm_w2',
          role: 'assistant',
          delta: '😀Worker 2 completed cleanly'
        })
        emit2({ type: 'turn.finished', turnId: 't_1', outcome: 'completed' })
        emit2({ type: 'session.status', status: 'idle' })
      }
    }, 45)
    onTestFinished(() => clearTimeout(timer2))

    const waitAllRes = await waitAllPromise
    expect(waitAllRes.error).toBeUndefined()
    const waitResult = waitAllRes.result as {
      allSettled: boolean
      items: Array<{
        dispatch: { dispatchId: string }
        failureReason: string | null
        summary: {
          assistantReply: string
          truncated: boolean
          totalChars: number
          nextOffset?: number | null
        }
      }>
    }
    expect(waitResult.allSettled).toBe(true)
    expect(waitResult.items).toHaveLength(2)

    // Modify a file in repoDir to verify changedFiles detection on worker.read
    writeFileSync(join(f.repoDir, 'NEW_MODIFIED.ts'), 'export const changed = true\n', 'utf8')

    // Default worker.read on > 2.2 MiB multi-turn dispatch: NO BACKPRESSURE, <= 32768 chars, preserves BOTH head & tail + changedFiles!
    const readRes = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'read-huge',
      method: RPC_METHOD.WORKER_READ,
      params: { dispatchId: w1.dispatchId }
    })
    expect(readRes.error).toBeUndefined()
    const readPayload = readRes.result as {
      failureReason: string | null
      changedFiles?: string[]
      summary: {
        assistantReply: string
        truncated: boolean
        totalChars: number
        nextOffset?: number | null
      }
    }
    expect(readPayload.failureReason).toBeNull()
    expect(readPayload.changedFiles).toContain('NEW_MODIFIED.ts')
    expect(readPayload.summary.truncated).toBe(true)
    expect(readPayload.summary.totalChars).toBeGreaterThan(2_200_000)
    expect(readPayload.summary.assistantReply.length).toBeLessThanOrEqual(32_768)
    expect(readPayload.summary.assistantReply).toContain('HEAD_MARKER_ALPHA_')
    expect(readPayload.summary.assistantReply).toContain('_TAIL_MARKER_OMEGA')
    expect(readPayload.summary.assistantReply).toContain('--offset')

    // Paginated worker.read with --offset and --limit reads exact middle segment
    const pageRes = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'read-page',
      method: RPC_METHOD.WORKER_READ,
      params: {
        dispatchId: w1.dispatchId,
        offset: readPayload.summary.nextOffset ?? 12_000,
        limit: 4096
      }
    })
    expect(pageRes.error).toBeUndefined()
    const pageSummary = (pageRes.result as { summary: { assistantReply: string; limit: number } })
      .summary
    expect(pageSummary.assistantReply.length).toBe(4096)
    expect(pageSummary.limit).toBe(4096)

    const firstCharacter = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'one-unit-page', method: RPC_METHOD.WORKER_READ,
      params: { dispatchId: w2.dispatchId, offset: 0, limit: 1 }
    })
    expect(firstCharacter.result).toMatchObject({ summary: { assistantReply: '😀', nextOffset: 2 } })

    // Multi-ID worker.wait --dispatch id1,id2 also works immediately on settled dispatches
    const multiWaitRes = await f.dispatcher.handler.onRpcRequest(botCli, {
      id: 'wait-multi',
      method: RPC_METHOD.WORKER_WAIT,
      params: { dispatchIds: [w1.dispatchId, w2.dispatchId], timeoutMs: 2000 }
    })
    expect(multiWaitRes.error).toBeUndefined()
    expect((multiWaitRes.result as { items: unknown[] }).items).toHaveLength(2)
  })

  it('enforces controlled workspace.create, HARBOR_TASK_ID read-only inheritance, and same-ownerBotId cross-conversation isolation', async () => {
    const f = setupFixture()
    f.setAutoComplete(true)

    const wsRes = await f.workspaceService.registerExisting(f.repoDir, 'registered-main')
    if (!wsRes.ok) throw new Error(wsRes.error.message)

    const botARes = await f.botService.create({ name: 'BotA', agentKind: 'codex' })
    const botBRes = await f.botService.create({ name: 'BotB', agentKind: 'codex' })
    if (!botARes.ok || !botBRes.ok) throw new Error('bot create failed')

    const chatA1 = (await f.botService.createSession(botARes.value.botId, 'BotA Chat 1'))
    const chatA2 = (await f.botService.createSession(botARes.value.botId, 'BotA Chat 2'))
    const chatB1 = (await f.botService.createSession(botBRes.value.botId, 'BotB Chat 1'))
    if (!chatA1.ok || !chatA2.ok || !chatB1.ok) throw new Error('session create failed')

    // User manual project session (must NEVER be controllable by any Bot!)
    const manualUserSess = await f.supervisor.createStructuredAgent({
      workspaceId: wsRes.value.workspaceId,
      cwd: f.repoDir,
      kind: 'codex',
      title: 'Human Project Session'
    })
    if (!manualUserSess.ok) throw new Error(manualUserSess.error.message)

    // Bind a Task to BotA Chat 1
    const boundTask = f.tasks.command({
      action: 'create',
      fields: {
        title: 'Harden runtime PR 3',
        description: 'Task bound to BotA Chat 1',
        sessionIds: [chatA1.value.sessionId]
      }
    })
    const secretOtherTask = f.tasks.command({
      action: 'create',
      fields: { title: 'Unrelated private task' }
    })

    const connA1 = makeConn('conn-a1', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: chatA1.value.sessionId
    })
    const connA2 = makeConn('conn-a2', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: chatA2.value.sessionId
    })
    const connB1 = makeConn('conn-b1', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: chatB1.value.sessionId
    })
    f.dispatcher.handler.onConnect(connA1)
    f.dispatcher.handler.onConnect(connA2)
    f.dispatcher.handler.onConnect(connB1)

    // 1. Controlled workspace.create:
    // - Main Bot A CAN call workspace.create on registered main project repoDir
    const okCreateWt = await f.dispatcher.handler.onRpcRequest(connA1, {
      id: 'wt-ok',
      method: RPC_METHOD.WORKSPACE_CREATE,
      params: { repoPath: f.repoDir, name: 'bot-derived-wt' }
    })
    expect(okCreateWt.error).toBeUndefined()
    // - Main Bot A CANNOT call workspace.create on unregisteredDir, and CANNOT call workspace.register anywhere!
    const badCreateUnreg = await f.dispatcher.handler.onRpcRequest(connA1, {
      id: 'wt-unreg',
      method: RPC_METHOD.WORKSPACE_CREATE,
      params: { repoPath: f.unregisteredDir, name: 'escape-wt' }
    })
    expect(badCreateUnreg.error?.code).toBe('UNAUTHORIZED')
    const badRegister = await f.dispatcher.handler.onRpcRequest(connA1, {
      id: 'ws-reg',
      method: RPC_METHOD.WORKSPACE_REGISTER,
      params: { repoPath: f.unregisteredDir }
    })
    expect(badRegister.error?.code).toBe('UNAUTHORIZED')

    // 2. Start child Worker from BotA Chat 1 -> receives HARBOR_TASK_ID automatically + read-only Task visibility
    const workerStart = await f.dispatcher.handler.onRpcRequest(connA1, {
      id: 'w-a1',
      method: RPC_METHOD.WORKER_START,
      params: {
        workspaceId: wsRes.value.workspaceId,
        worktree: true,
        branch: 'feat/pr3-worker',
        title: 'Task-Aware Worker',
        initialPrompt: 'Implement task'
      }
    })
    expect(workerStart.error).toBeUndefined()
    const workerRecord = workerStart.result as SessionRecord & { dispatchId: string }
    expect(f.spawnedEnvs.get(workerRecord.sessionId)?.HARBOR_TASK_ID).toBe(boundTask.id)

    // Hibernate & resume Worker -> HARBOR_TASK_ID is STILL preserved on resume!
    await f.supervisor.hibernate(workerRecord.sessionId)
    f.spawnedEnvs.delete(workerRecord.sessionId)
    await f.supervisor.sendTurn(workerRecord.sessionId, 'quick check')
    expect(f.spawnedEnvs.get(workerRecord.sessionId)?.HARBOR_TASK_ID).toBe(boundTask.id)

    // Leaf Worker connection: can READ parent's boundTask (boundOnly & list), can search secretOtherTask, CANNOT mutate boundTask or call workspace.create!
    const connLeaf = makeConn('conn-leaf', {
      kind: 'cli',
      managedAgent: true,
      managedSessionId: workerRecord.sessionId
    })
    f.dispatcher.handler.onConnect(connLeaf)

    const leafHistory = await f.dispatcher.handler.onRpcRequest(connLeaf, {
      id: 'leaf-history', method: RPC_METHOD.SESSION_HISTORY, params: { sessionId: chatA1.value.sessionId }
    })
    expect(leafHistory.error?.code).toBe('UNAUTHORIZED')

    const leafCurrentTasks = await f.dispatcher.handler.onRpcRequest(connLeaf, {
      id: 'leaf-t-cur',
      method: RPC_METHOD.TASK_LIST,
      params: { boundOnly: true }
    })
    expect(leafCurrentTasks.error).toBeUndefined()
    expect((leafCurrentTasks.result as TaskRecord[]).map((t) => t.id)).toEqual([boundTask.id])

    const leafAllVisible = await f.dispatcher.handler.onRpcRequest(connLeaf, {
      id: 'leaf-t-all',
      method: RPC_METHOD.TASK_LIST,
      params: {}
    })
    expect((leafAllVisible.result as TaskRecord[]).map(t => t.id)).toEqual(
      expect.arrayContaining([boundTask.id, secretOtherTask.id])
    )

    // A child can create its own draft without acquiring write access to the inherited task.
    const ownDraft = await f.dispatcher.handler.onRpcRequest(connLeaf, {
      id: 'child-draft', method: RPC_METHOD.TASK_CHANGE,
      params: { action: 'create', fields: { title: 'Child follow-up' } }
    })
    expect(ownDraft.result).toMatchObject({ author: `session:${workerRecord.sessionId}`, status: 'todo' })
    for (const badMutation of [
      { action: 'complete', id: boundTask.id },
      { action: 'comment', id: boundTask.id, note: 'attempt write' },
      { action: 'edit', id: boundTask.id, fields: { title: 'hijack title' } },
      { action: 'delete', id: boundTask.id },
      { action: 'create', fields: { title: 'leaf task', safetyMode: 'bypass' } }
    ]) {
      const res = await f.dispatcher.handler.onRpcRequest(connLeaf, {
        id: `leaf-mut-${badMutation.action}`,
        method: RPC_METHOD.TASK_CHANGE,
        params: badMutation
      })
      expect(res.error?.code).toBe('UNAUTHORIZED')
    }
    const leafWsCreate = await f.dispatcher.handler.onRpcRequest(connLeaf, {
      id: 'leaf-ws-create',
      method: RPC_METHOD.WORKSPACE_CREATE,
      params: { repoPath: f.repoDir, name: 'leaf-wt' }
    })
    expect(leafWsCreate.error?.code).toBe('UNAUTHORIZED')

    // 3. Same-ownerBotId cross-conversation Worker discovery, reuse & archive:
    // Acknowledge Chat 1's report first
    await f.dispatcher.handler.onRpcRequest(connA1, {
      id: 'ack-a1',
      method: RPC_METHOD.WORKER_READ,
      params: { dispatchId: workerRecord.dispatchId }
    })

    // Default worker.list in Chat 2 returns ONLY Chat 2's workers (0), preventing cross-chat mixups
    const defaultListA2 = await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'list-a2-default',
      method: RPC_METHOD.WORKER_LIST,
      params: {}
    })
    expect(defaultListA2.result).toEqual([])

    // worker.list --scope bot in Chat 2 discovers Bot A's own Worker from Chat 1!
    const botScopeListA2 = await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'list-a2-bot',
      method: RPC_METHOD.WORKER_LIST,
      params: { scope: 'bot' }
    })
    expect(
      (botScopeListA2.result as Array<{ session: SessionRecord }>).map((x) => x.session.sessionId)
    ).toContain(workerRecord.sessionId)

    // Bot B --scope bot CANNOT see Bot A's Worker (even if passing botId: botA!)
    const botScopeListB1 = await f.dispatcher.handler.onRpcRequest(connB1, {
      id: 'list-b1-bot',
      method: RPC_METHOD.WORKER_LIST,
      params: { scope: 'bot', botId: botARes.value.botId }
    })
    expect(botScopeListB1.result).toEqual([])

    // Chat 2 (same Bot A) CAN reuse idle workerRecord via worker.send, and can hibernate & archive it once done!
    const reuseRes = await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'reuse-a2',
      method: RPC_METHOD.WORKER_SEND,
      params: { sessionId: workerRecord.sessionId, content: 'Follow-up from Chat 2' }
    })
    expect(reuseRes.error).toBeUndefined()
    const reuseDispatchId = (reuseRes.result as { dispatchId: string }).dispatchId
    expect(f.workers.get(reuseDispatchId)?.parentSessionId).toBe(chatA2.value.sessionId)

    // Consume Chat 2's report so archiveBlocker is clear
    await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'ack-a2',
      method: RPC_METHOD.WORKER_READ,
      params: { dispatchId: reuseDispatchId }
    })

    const hibFromA2 = await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'hib-a2',
      method: RPC_METHOD.AGENT_HIBERNATE,
      params: { sessionId: workerRecord.sessionId }
    })
    expect(hibFromA2.error).toBeUndefined()

    // Strict ownership boundaries: Chat 2 CANNOT touch user manual session or Bot B!
    for (const forbiddenTarget of [manualUserSess.value.sessionId, chatB1.value.sessionId, chatA1.value.sessionId]) {
      const sendAttempt = await f.dispatcher.handler.onRpcRequest(connA2, {
        id: `forbid-send-${forbiddenTarget}`,
        method: RPC_METHOD.WORKER_SEND,
        params: { sessionId: forbiddenTarget, content: 'hijack' }
      })
      expect(sendAttempt.error).toBeDefined()

      const archAttempt = await f.dispatcher.handler.onRpcRequest(connA2, {
        id: `forbid-arch-${forbiddenTarget}`,
        method: RPC_METHOD.SESSION_ARCHIVE,
        params: { sessionId: forbiddenTarget }
      })
      expect(archAttempt.error?.code).toBe('UNAUTHORIZED')
    }
    const botBHijack = await f.dispatcher.handler.onRpcRequest(connB1, {
      id: 'forbid-b1-arch',
      method: RPC_METHOD.SESSION_ARCHIVE,
      params: { sessionId: workerRecord.sessionId }
    })
    expect(botBHijack.error?.code).toBe('UNAUTHORIZED')

    // Chat 2 CAN archive Bot A's own finished Worker!
    const archFromA2 = await f.dispatcher.handler.onRpcRequest(connA2, {
      id: 'arch-a2',
      method: RPC_METHOD.SESSION_ARCHIVE,
      params: { sessionId: workerRecord.sessionId }
    })
    expect(archFromA2.error).toBeUndefined()
    expect(f.sessionService.getSession(workerRecord.sessionId)?.management).toBe('archived')
  })
})
