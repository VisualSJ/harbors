import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  isValidWorkerNotice,
  ok,
  RPC_METHOD,
  type AgentEvent,
  type IAgentAdapter,
  type IAgentRegistry,
  type IPtyRuntime,
  type SessionRecord,
  type WorkerNotice
} from '@harbor/contracts'
import {
  createAgentSupervisor,
  createEventBus,
  createSessionService,
  createSqliteStorage,
  createWorkerService
} from '@harbor/core'
import { connectRpcClient } from '../../../../cli/rpc-client/index.js'
import { runAgentCommand } from '../../../../cli/cmd-agent/index.js'
import { startHarborDaemon } from '../../../../server/bootstrap/index.js'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'
import { createWorkerNotifications } from '../../../../server/bootstrap/internal/worker-notifications.js'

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
  writeFileSync(join(repoDir, 'README.md'), '# Repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
}

describe('PR 3 coalesced Worker notifications, 2-min delegated hibernation, and automatic archive GC', () => {
  it('coalesces 2+ parallel finished dispatches into a single batch wakeup turn (both 300ms event window and busy-parent backlog)', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })

    const dir = makeTempDir('hb-coalesce-')
    const dbPath = join(dir, 'state.db')
    const eventBus = createEventBus()
    const sessions = new Map<string, SessionRecord>()
    const sentTurns: Array<{
      parent: string
      message: string
      workerNotice?: WorkerNotice
    }> = []

    const setSession = (id: string, status: SessionRecord['status'], isParent = false) => {
      sessions.set(id, {
        sessionId: id,
        workspaceId: isParent ? '__harbor_bots__' : 'ws_1',
        cwd: dir,
        title: `Session ${id}`,
        agentMode: 'structured',
        agentKind: 'codex',
        management: 'active',
        status,
        resumable: true,
        ...(isParent
          ? { botId: 'bot_1', capabilities: status === 'idle' ? ['send'] : [] }
          : { createdBySessionId: 'p_1', createdByBotId: 'bot_1' }),
        cols: 120,
        rows: 36,
        createdAtMs: 1,
        updatedAtMs: 1
      })
    }

    setSession('p_1', 'idle', true)
    setSession('w_1', 'running')
    setSession('w_2', 'running')
    setSession('w_3', 'running')

    const workers = createWorkerService(dbPath, eventBus)
    onTestFinished(() => workers.close())

    const notifications = createWorkerNotifications({
      workers,
      path: dbPath,
      eventBus,
      coalesceWindowMs: 300,
      session: (id) => sessions.get(id),
      storage: { latestAgentEvent: () => undefined },
      send: async (parent, message, opts) => {
        if (opts?.beforeSend && !opts.beforeSend()) {
          return ok(undefined)
        }
        sentTurns.push({ parent, message, workerNotice: opts?.workerNotice })
        return ok(undefined)
      }
    })
    onTestFinished(() => notifications.close())

    // 1. Event-driven 300ms coalescing window: w_1 and w_2 finish 100ms apart -> wakes p_1 ONCE!
    const d1 = workers.start({
      workerSessionId: 'w_1',
      parentSessionId: 'p_1',
      botId: 'bot_1',
      title: 'Implement API',
      requestId: 'req_1',
      source: 'bot',
      beforeSeq: 0
    })
    const d2 = workers.start({
      workerSessionId: 'w_2',
      parentSessionId: 'p_1',
      botId: 'bot_1',
      title: 'Write unit tests',
      requestId: 'req_2',
      source: 'bot',
      beforeSeq: 0
    })

    eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w_1',
        workspaceId: 'ws_1',
        seq: 1,
        timestampMs: Date.now(),
        event: { type: 'turn.started', turnId: 't1' }
      }
    })
    eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w_2',
        workspaceId: 'ws_1',
        seq: 1,
        timestampMs: Date.now(),
        event: { type: 'turn.started', turnId: 't2' }
      }
    })

    setSession('w_1', 'idle')
    eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w_1',
        workspaceId: 'ws_1',
        seq: 2,
        timestampMs: Date.now(),
        event: { type: 'turn.finished', turnId: 't1', outcome: 'completed' }
      }
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(sentTurns).toHaveLength(0)

    setSession('w_2', 'idle')
    eventBus.publish({
      kind: 'agent',
      payload: {
        sessionId: 'w_2',
        workspaceId: 'ws_1',
        seq: 2,
        timestampMs: Date.now(),
        event: { type: 'turn.finished', turnId: 't2', outcome: 'completed' }
      }
    })

    await vi.advanceTimersByTimeAsync(250)
    expect(sentTurns).toHaveLength(1)
    expect(sentTurns[0]!.message).toContain(d1.dispatchId)
    expect(sentTurns[0]!.message).toContain(d2.dispatchId)
    expect(sentTurns[0]!.workerNotice?.batch).toHaveLength(2)
    expect(workers.outbox.due()).toEqual([])

    // 2. Busy parent backlog: while p_1 is running, w_1, w_2, w_3 finish at wildly different times;
    //    when p_1 returns to idle, all 3 are delivered in ONE single batch turn!
    setSession('p_1', 'running', true)
    const b1 = workers.start({
      workerSessionId: 'w_1',
      parentSessionId: 'p_1',
      botId: 'bot_1',
      title: 'Step A',
      requestId: 'b_1',
      source: 'bot',
      beforeSeq: 2
    })
    const b2 = workers.start({
      workerSessionId: 'w_2',
      parentSessionId: 'p_1',
      botId: 'bot_1',
      title: 'Step B',
      requestId: 'b_2',
      source: 'bot',
      beforeSeq: 2
    })
    const b3 = workers.start({
      workerSessionId: 'w_3',
      parentSessionId: 'p_1',
      botId: 'bot_1',
      title: 'Step C',
      requestId: 'b_3',
      source: 'bot',
      beforeSeq: 0
    })

    for (const [wid, seqStart, seqEnd, outcome] of [
      ['w_1', 3, 4, 'completed'],
      ['w_2', 3, 4, 'failed'],
      ['w_3', 1, 2, 'interrupted']
    ] as const) {
      eventBus.publish({
        kind: 'agent',
        payload: {
          sessionId: wid,
          workspaceId: 'ws_1',
          seq: seqStart,
          timestampMs: Date.now(),
          event: { type: 'turn.started', turnId: `tb_${wid}` }
        }
      })
      await vi.advanceTimersByTimeAsync(1000)
      eventBus.publish({
        kind: 'agent',
        payload: {
          sessionId: wid,
          workspaceId: 'ws_1',
          seq: seqEnd,
          timestampMs: Date.now(),
          event: { type: 'turn.finished', turnId: `tb_${wid}`, outcome }
        }
      })
    }

    await vi.advanceTimersByTimeAsync(2000)
    expect(sentTurns).toHaveLength(1) // Parent is still running -> deferred

    setSession('p_1', 'idle', true)
    eventBus.publish({
      kind: 'session',
      payload: { type: 'session.updated', session: sessions.get('p_1')! }
    })
    await vi.advanceTimersByTimeAsync(350)

    expect(sentTurns).toHaveLength(2)
    const batchMsg = sentTurns[1]!
    expect(batchMsg.message).toContain(b1.dispatchId)
    expect(batchMsg.message).toContain(b2.dispatchId)
    expect(batchMsg.message).toContain(b3.dispatchId)
    expect(batchMsg.message).toContain('interrupted')
    expect(batchMsg.workerNotice?.batch?.map((x) => x.dispatchId)).toEqual([
      b1.dispatchId,
      b2.dispatchId,
      b3.dispatchId
    ])

    // A busy parent can accumulate more receipts than one protocol batch accepts.
    const ids: string[] = []
    for (let i = 0; i < 33; i++) {
      const workerSessionId = '@' + 'a'.repeat(64) + '/remote_' + i
      const d = workers.start({
        workerSessionId, parentSessionId: 'p_1', botId: 'bot_1', title: 'Remote ' + i,
        requestId: 'remote_' + i, source: 'bot', beforeSeq: 0
      })
      ids.push(d.dispatchId)
      workers.syncRemote(d.dispatchId, { status: 'completed', endSeq: 2 })
    }
    notifications.tick()
    await vi.advanceTimersByTimeAsync(1000)
    const notices = sentTurns.slice(2).map(t => t.workerNotice!)
    expect(notices).toHaveLength(2)
    expect(notices.every(isValidWorkerNotice)).toBe(true)
    expect(notices[0]!.batch).toHaveLength(32)
    expect(notices[0]!.dispatchId).toBe(ids[0])
    expect(notices.flatMap(n => n.batch ?? [n]).map(n => n.dispatchId)).toEqual(ids)
    expect(workers.outbox.due()).toEqual([])
  })

  it('hibernates cross-host delegated sessions and error-state Workers at 2 minutes and reports remote interrupted turns', async () => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })

    const storage = createSqliteStorage(':memory:')
    onTestFinished(() => storage.close())
    const eventBus = createEventBus()
    const ptyStub = {
      listSessionIds: () => [],
      onData: () => () => {},
      onExit: () => () => {}
    } as unknown as IPtyRuntime
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime: ptyStub })
    onTestFinished(() => sessionService.dispose())

    const listeners = new Map<string, (ev: AgentEvent) => void>()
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
        source: 'builtin'
      },
      async spawnStructured(opts) {
        return ok({
          sessionId: opts.sessionId,
          agentKind: 'codex',
          onEvent(fn) {
            listeners.set(opts.sessionId, fn)
            fn({
              type: 'agent.session_bound',
              externalSessionId: `ext_${opts.sessionId}`,
              resumable: true
            })
            return () => listeners.delete(opts.sessionId)
          },
          async sendTurn() {
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async stop() {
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
      catalog: async () => [],
      detector: { detectFromProcess: () => null },
      hookBridge: { parseHook: () => [] }
    }
    const supervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime: ptyStub,
      agentRegistry: registry,
      idleHibernateMs: 30 * 60 * 1000 // 30 minutes default
    })
    onTestFinished(() => supervisor.dispose())
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: supervisor.hasLiveSession,
      refreshIdleTimer: supervisor.refreshIdleTimer,
      supportsResume: supervisor.supportsResume,
      supportsInterrupt: supervisor.supportsInterrupt,
      supportsConfigure: supervisor.supportsConfigure,
      hibernate: supervisor.hibernate,
      stop: supervisor.stop
    })

    // 1. Cross-host delegated session (createdByBotId: null, delegatedFrom present) hibernates at 2 min, not 30 min!
    const delegatedRes = await supervisor.createStructuredAgent({
      workspaceId: '__harbor_bots__',
      cwd: '/tmp',
      kind: 'codex',
      botId: 'bot_remote_target',
      createdByBotId: null,
      createdBySessionId: null,
      delegatedFrom: {
        hostId: 'a'.repeat(64),
        botId: 'bot_caller',
        sessionId: 'sess_caller'
      }
    })
    expect(delegatedRes.ok).toBe(true)
    if (!delegatedRes.ok) return
    const delegatedId = delegatedRes.value.sessionId

    // 2. Error-state Worker ALSO hibernates cleanly to 'dormant' at 2 min!
    const errWorkerRes = await supervisor.createStructuredAgent({
      workspaceId: 'ws_1',
      cwd: '/tmp',
      kind: 'codex',
      createdByBotId: 'bot_local',
      createdBySessionId: 'sess_parent'
    })
    expect(errWorkerRes.ok).toBe(true)
    if (!errWorkerRes.ok) return
    const errWorkerId = errWorkerRes.value.sessionId
    listeners.get(errWorkerId)?.({ type: 'turn.started', turnId: 't_err' })
    listeners.get(errWorkerId)?.({
      type: 'turn.finished',
      turnId: 't_err',
      outcome: 'failed',
      errorMessage: 'build failed'
    })
    expect(sessionService.getSession(errWorkerId)?.status).toBe('error')

    // 3. Regular user session stays 'idle' at 2 min (waits full 30 min)
    const userRes = await supervisor.createStructuredAgent({
      workspaceId: 'ws_1',
      cwd: '/tmp',
      kind: 'codex'
    })
    expect(userRes.ok).toBe(true)
    if (!userRes.ok) return

    await vi.advanceTimersByTimeAsync(120_000)
    expect(sessionService.getSession(delegatedId)?.status).toBe('dormant')
    expect(sessionService.getSession(errWorkerId)?.status).toBe('dormant')
    expect(sessionService.getSession(userRes.value.sessionId)?.status).toBe('idle')

    // 4. Verify nodeResources statusOf reports 'interrupted' when delegated session turn was interrupted
    await supervisor.sendTurn(delegatedId, 'run remote work')
    listeners.get(delegatedId)?.({ type: 'turn.started', turnId: 't_rem_int' })
    listeners.get(delegatedId)?.({
      type: 'turn.finished',
      turnId: 't_rem_int',
      outcome: 'interrupted'
    })
    const executeNode = nodeResources({
      workspaceService: { list: () => [] } as never,
      botService: { list: () => [], get: () => undefined } as never,
      sessionService,
      agentSupervisor: supervisor
    })
    const statusRes = await executeNode(
      {
        op: 'delegate',
        action: 'status',
        sessionId: delegatedId,
        afterSeq: 0
      },
      { nodeId: 'a'.repeat(64), trusted: true }
    )
    expect(statusRes).toMatchObject({
      sessionId: delegatedId,
      status: 'interrupted'
    })
  })

  it('auto-archives 24h dormant Workers via background GC and cleans clean temporary worktrees while preserving dirty/unmerged ones', async () => {
    const harborHome = makeTempDir('hb-gc-home-')
    const repoDir = makeTempDir('hb-gc-repo-')
    const mockBinDir = makeTempDir('hb-gc-bin-')
    initGitRepo(repoDir)

    const mockCodex = join(mockBinDir, 'codex')
    writeFileSync(
      mockCodex,
      `#!${process.execPath}
if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write('codex-cli 0.1.0\\n')
  process.exit(0)
}
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-3333-4444-555555555555' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done in worktree' } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
  process.exit(0)
})
`,
      { mode: 0o755 }
    )
    const prevPath = process.env.PATH
    process.env.PATH = `${mockBinDir}:${prevPath ?? ''}`
    onTestFinished(() => {
      process.env.PATH = prevPath
    })

    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true,
      dormantWorkerArchiveMs: 120
    })
    onTestFinished(async () => {
      await daemon.shutdown({ stopProcessHost: true }).catch(() => {})
    })

    const clientRes = await connectRpcClient({ harborHome, autoStart: false })
    expect(clientRes.ok).toBe(true)
    if (!clientRes.ok) return
    const client = clientRes.value
    onTestFinished(() => client.close())

    const wsRes = await client.call<{ workspaceId: string }>(RPC_METHOD.WORKSPACE_REGISTER, {
      repoPath: repoDir,
      name: 'gc-repo'
    })
    expect(wsRes.ok).toBe(true)
    if (!wsRes.ok) return
    const workspaceId = wsRes.value.workspaceId

    const botRes = await client.call<{ botId: string }>(RPC_METHOD.BOT_CREATE, {
      name: 'GCBot',
      agentKind: 'codex'
    })
    expect(botRes.ok).toBe(true)
    if (!botRes.ok) return

    const parentChatRes = await client.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
      botId: botRes.value.botId,
      title: 'Parent Chat'
    })
    expect(parentChatRes.ok).toBe(true)
    if (!parentChatRes.ok) return
    const parentId = parentChatRes.value.sessionId

    // Worker 1: Clean managed worktree -> should be removed on archive!
    const wCleanRes = await client.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: parentId,
        workspaceId,
        agentKind: 'codex',
        worktree: true,
        title: 'Clean Worktree Task',
        initialPrompt: 'Inspect repo'
      }
    )
    if (!wCleanRes.ok) throw new Error(`wClean failed: ${JSON.stringify(wCleanRes.error)}`)
    const cleanWtPath = wCleanRes.value.cwd
    expect(cleanWtPath).not.toBe(repoDir)
    expect(existsSync(cleanWtPath)).toBe(true)

    // Worker 2: Dirty managed worktree -> directory MUST be preserved on archive!
    const wDirtyRes = await client.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: parentId,
        workspaceId,
        agentKind: 'codex',
        worktree: true,
        branch: 'feat/dirty-keep',
        title: 'Dirty Worktree Task',
        initialPrompt: 'Edit repo'
      }
    )
    if (!wDirtyRes.ok) throw new Error(`wDirty failed: ${JSON.stringify(wDirtyRes.error)}`)
    const dirtyWtPath = wDirtyRes.value.cwd
    writeFileSync(join(dirtyWtPath, 'UNSAVED.txt'), 'precious work', 'utf8')

    // Worker 3: Unmerged commit in managed worktree -> directory MUST be preserved on archive!
    const wUnmergedRes = await client.call<SessionRecord & { dispatchId: string }>(
      RPC_METHOD.WORKER_START,
      {
        parentSessionId: parentId,
        workspaceId,
        agentKind: 'codex',
        worktree: true,
        branch: 'feat/unmerged-keep',
        title: 'Unmerged Commit Task',
        initialPrompt: 'Commit feature'
      }
    )
    if (!wUnmergedRes.ok) throw new Error(`wUnmerged failed: ${JSON.stringify(wUnmergedRes.error)}`)
    const unmergedWtPath = wUnmergedRes.value.cwd
    writeFileSync(join(unmergedWtPath, 'FEATURE.ts'), 'export const x = 1\n', 'utf8')
    execFileSync('git', ['add', 'FEATURE.ts'], { cwd: unmergedWtPath })
    execFileSync('git', ['commit', '-m', 'feat: unmerged commit'], { cwd: unmergedWtPath })

    // Wait for all 3 workers to finish their turn and hibernate
    for (const wid of [wCleanRes.value.sessionId, wDirtyRes.value.sessionId, wUnmergedRes.value.sessionId]) {
      await vi.waitFor(async () => {
        const s = await client.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId: wid })
        expect(s.ok && (s.value.status === 'idle' || s.value.status === 'dormant')).toBe(true)
      }, { timeout: 5000 })
      await client.call(RPC_METHOD.AGENT_HIBERNATE, { sessionId: wid })
    }

    // Consume pending reports so workers have no archive blockers
    for (const did of [wCleanRes.value.dispatchId, wDirtyRes.value.dispatchId, wUnmergedRes.value.dispatchId]) {
      await client.call(RPC_METHOD.WORKER_READ, {
        dispatchId: did,
        acknowledge: true
      })
    }

    // Background dormantWorkerArchiveMs (120ms) GC automatically transitions all 3 dormant workers to 'archived'!
    await vi.waitFor(async () => {
      for (const wid of [wCleanRes.value.sessionId, wDirtyRes.value.sessionId, wUnmergedRes.value.sessionId]) {
        const s = await client.call<SessionRecord>(RPC_METHOD.SESSION_GET, { sessionId: wid })
        expect(s.ok ? s.value.management : null).toBe('archived')
      }
    }, { timeout: 5000 })

    // Clean worktree was automatically removed; dirty & unmerged worktrees were safely preserved!
    await vi.waitFor(() => {
      expect(existsSync(cleanWtPath)).toBe(false)
    }, { timeout: 5000 })
    expect(existsSync(join(dirtyWtPath, 'UNSAVED.txt'))).toBe(true)
    expect(existsSync(join(unmergedWtPath, 'FEATURE.ts'))).toBe(true)

    // Verify CLI flag validation for --worktree / --branch / --scope / --offset / --limit
    const badBranch = await runAgentCommand({
      worker: true,
      subcommand: 'start',
      positionals: [],
      flags: { workspace: 'gc-repo', branch: 'feat/no-wt', prompt: 'hi' },
      json: true,
      harborHome
    })
    expect(badBranch.exitCode).toBe(2)

    const badScope = await runAgentCommand({
      worker: true,
      subcommand: 'list',
      positionals: [],
      flags: { scope: 'invalid' },
      json: true,
      harborHome
    })
    expect(badScope.exitCode).toBe(2)

    const cliReadRes = await runAgentCommand({
      worker: true,
      subcommand: 'read',
      positionals: [],
      flags: { dispatch: wDirtyRes.value.dispatchId, offset: '0', limit: '512' },
      json: true,
      harborHome
    })
    expect(cliReadRes.exitCode).toBe(0)
  })
})
