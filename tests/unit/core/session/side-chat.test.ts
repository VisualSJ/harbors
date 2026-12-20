import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  NodeOperation,
  RPC_METHOD,
  ok,
  type AgentKind,
  type IEventBus,
  type IPtyRuntime,
  type IWorkspaceService,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import type { IAgentSupervisor } from '../../../../core/agent-supervisor/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createBotService } from '../../../../core/bot/index.js'
import { createRpcDispatcher } from '../../../../server/rpc-dispatcher/index.js'
import { hostParams, hostReply } from '../../../../frontend/protocol-client/internal/host.js'

function createTestEnv() {
  const dir = mkdtempSync(path.join(tmpdir(), 'harbor-side-chat-'))
  const storage = createSqliteStorage(path.join(dir, 'test.db'))
  const events: unknown[] = []
  const eventBus: IEventBus = {
    publish: (ev) => {
      events.push(ev)
    },
    subscribe: () => () => {}
  }
  const ptyRuntime = {
    listSessionIds: () => [],
    onExit: () => () => {},
    onData: () => () => {},
    create: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    resize: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    dispose: vi.fn()
  } as unknown as IPtyRuntime

  const ws: WorkspaceInfo = {
    workspaceId: 'ws-alpha',
    repoPath: dir,
    path: dir,
    name: 'Alpha',
    branch: 'main',
    isMainWorktree: true,
    createdAtMs: 1000
  }
  storage.upsertWorkspace(ws)

  const workspaceService = {
    list: () => [ws],
    get: (id: string) => (id === ws.workspaceId ? ws : undefined),
    register: vi.fn(),
    createWorktree: vi.fn(),
    remove: vi.fn()
  } as unknown as IWorkspaceService

  const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
  sessionService.registerRuntime({
    kind: 'structured',
    isLive: () => false,
    supportsResume: () => true,
    supportsConfigure: () => true,
    stop: async () => ok(undefined)
  })
  const botService = createBotService({
    storage,
    eventBus,
    sessionService,
    botsRootDir: path.join(dir, 'bots')
  })

  const createStructuredCalls: Array<Record<string, unknown>> = []
  const approvalCounts = new Map<string, number>()
  const setConfigOption = vi.fn(async () => ok([]))
  const agentSupervisor = {
    catalog: async () => [],
    hasLiveSession: () => false,
    hasPendingCreations: () => false,
    supportsResume: () => true,
    pendingApprovalCount: (sessionId: string) => approvalCounts.get(sessionId) ?? 0,
    setConfigOption,
    createStructuredAgent: async (input: Record<string, unknown>) => {
      createStructuredCalls.push(input)
      const created = sessionService.createAgentSessionRecord({
        workspaceId: String(input.workspaceId),
        cwd: String(input.cwd),
        title: (input.title as string | undefined) ?? 'Side chat',
        agentMode: 'structured',
        agentKind: (input.kind as AgentKind) ?? 'codex',
        status: 'dormant',
        sideOfSessionId: (input.sideOfSessionId as string | null | undefined) ?? null,
        launch: {
          ...(input.model ? { model: String(input.model) } : {}),
          ...(input.effort ? { effort: String(input.effort) } : {}),
          ...(input.defaultSafetyMode
            ? { safetyMode: input.defaultSafetyMode as 'plan' }
            : {})
        }
      })
      return ok(created)
    }
  } as unknown as IAgentSupervisor

  const dispatcher = createRpcDispatcher({
    workspaceService,
    sessionService,
    agentSupervisor,
    botService,
    defaults: storage.defaults,
    ptyRuntime,
    eventBus,
    getMetadata: () => ({
      pid: process.pid,
      bootId: 'boot-test',
      protocolVersion: 1,
      socketPath: '/tmp/test.sock',
      wsUrl: 'ws://127.0.0.1:0',
      startedAtMs: 1000
    }),
    onShutdown: () => {}
  })

  return {
    dir,
    storage,
    sessionService,
    botService,
    dispatcher,
    createStructuredCalls,
    approvalCounts,
    setConfigOption,
    cleanup: () => {
      dispatcher.dispose()
      sessionService.dispose()
      storage.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function makeConn(overrides?: {
  readonly id?: string
  readonly transport?: 'ws' | 'unix'
  readonly clientKind?: 'frontend' | 'cli'
  readonly managedAgent?: boolean
  readonly managedSessionId?: string
}) {
  return {
    id: overrides?.id ?? 'c1',
    transport: overrides?.transport ?? ('ws' as const),
    clientKind: overrides?.clientKind ?? ('frontend' as const),
    capabilities: [] as readonly string[],
    ...(overrides?.managedAgent ? { managedAgent: true } : {}),
    ...(overrides?.managedSessionId ? { managedSessionId: overrides.managedSessionId } : {}),
    sendFrame: vi.fn(),
    sendEvent: vi.fn(),
    sendPtyData: vi.fn(),
    close: vi.fn()
  }
}

describe('side chat persistence, promotion, guardrails, and multi-host routing', () => {
  it('persists sideOfSessionId, forces plan safety mode, blocks nesting, and promotes cleanly', async () => {
    const env = createTestEnv()
    try {
      const parent = env.sessionService.createAgentSessionRecord({
        workspaceId: 'ws-alpha',
        cwd: env.dir,
        title: 'Main Task',
        agentMode: 'structured',
        agentKind: 'codex',
        status: 'running'
      })

      const conn = makeConn()
      const createRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-1',
        method: RPC_METHOD.AGENT_CREATE,
        params: {
          workspaceId: 'ws-alpha',
          agentKind: 'codex',
          sideOfSessionId: parent.sessionId,
          defaultSafetyMode: 'bypass',
          lazy: true,
          title: 'Quick question'
        }
      })
      expect(createRes.error).toBeUndefined()
      const side = createRes.result as SessionRecord
      expect(side.sideOfSessionId).toBe(parent.sessionId)
      expect(side.launch?.safetyMode).toBe('plan')
      expect(env.storage.getSession(side.sessionId)?.sideOfSessionId).toBe(parent.sessionId)

      // Nested side chat is rejected
      const nestedRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-nested',
        method: RPC_METHOD.AGENT_CREATE,
        params: {
          workspaceId: 'ws-alpha',
          agentKind: 'codex',
          sideOfSessionId: side.sessionId,
          lazy: true
        }
      })
      expect(nestedRes.error?.code).toBe('INVALID_ARGUMENT')

      // Managed side-chat subprocess cannot self-promote or spawn workers
      const managedConn = makeConn({
        id: 'c-managed',
        transport: 'unix',
        clientKind: 'cli',
        managedAgent: true,
        managedSessionId: side.sessionId
      })
      const selfPromoteRes = await env.dispatcher.handler.onRpcRequest(managedConn, {
        id: 'req-self-promote',
        method: RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT,
        params: { sessionId: side.sessionId }
      })
      expect(selfPromoteRes.error?.code).toBe('UNAUTHORIZED')

      // Unpromoted side chat locks mode to plan (agent.setConfig rejects non-plan)
      const lockRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-lock-mode',
        method: RPC_METHOD.AGENT_SET_CONFIG,
        params: { sessionId: side.sessionId, configId: 'mode', value: 'bypass' }
      })
      expect(lockRes.error?.code).toBe('CONFLICT')
      expect(env.setConfigOption).not.toHaveBeenCalled()

      // Promote side chat from frontend clears sideOfSessionId in SQLite and unlocks mode switching
      const promoteRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-promote',
        method: RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT,
        params: { sessionId: side.sessionId }
      })
      expect(promoteRes.error).toBeUndefined()
      const promoted = promoteRes.result as SessionRecord
      expect(promoted.sideOfSessionId).toBeUndefined()
      expect(env.storage.getSession(side.sessionId)?.sideOfSessionId).toBeUndefined()

      const unlockRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-unlock-mode',
        method: RPC_METHOD.AGENT_SET_CONFIG,
        params: { sessionId: side.sessionId, configId: 'mode', value: 'bypass', confirmDangerousBypass: true }
      })
      expect(unlockRes.error).toBeUndefined()
      expect(env.setConfigOption).toHaveBeenCalledWith(side.sessionId, 'mode', 'bypass')
    } finally {
      env.cleanup()
    }
  })

  it('bubbles side chat approvals to host execution, supports direct clear delete, and cascades delete on parent removal', async () => {
    const env = createTestEnv()
    try {
      const parent = env.sessionService.createAgentSessionRecord({
        workspaceId: 'ws-alpha',
        cwd: env.dir,
        title: 'Main Task',
        agentMode: 'structured',
        agentKind: 'codex',
        status: 'dormant'
      })
      const conn = makeConn()
      const side1 = (
        await env.dispatcher.handler.onRpcRequest(conn, {
          id: 'req-side-1',
          method: RPC_METHOD.AGENT_CREATE,
          params: { workspaceId: 'ws-alpha', agentKind: 'codex', sideOfSessionId: parent.sessionId, lazy: true }
        })
      ).result as SessionRecord
      const side2 = (
        await env.dispatcher.handler.onRpcRequest(conn, {
          id: 'req-side-2',
          method: RPC_METHOD.AGENT_CREATE,
          params: { workspaceId: 'ws-alpha', agentKind: 'codex', sideOfSessionId: parent.sessionId, lazy: true }
        })
      ).result as SessionRecord

      // Side approval bubbles into parent.execution without inflating local parent.pendingApprovalCount
      env.approvalCounts.set(side1.sessionId, 2)
      const parentGet = (
        await env.dispatcher.handler.onRpcRequest(conn, {
          id: 'req-parent-get',
          method: RPC_METHOD.SESSION_GET,
          params: { sessionId: parent.sessionId }
        })
      ).result as SessionRecord
      expect(parentGet.pendingApprovalCount).toBe(0)
      expect(parentGet.execution).toMatchObject({
        status: 'waiting_approval',
        sessionId: side1.sessionId,
        pendingApprovalCount: 2,
        reason: 'side'
      })
      env.approvalCounts.clear()

      // Direct delete on unpromoted idle side chat succeeds without archiving
      const directDelete = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-direct-delete',
        method: RPC_METHOD.SESSION_DELETE,
        params: { sessionId: side1.sessionId, confirm: true }
      })
      expect(directDelete.error).toBeUndefined()
      expect(env.storage.getSession(side1.sessionId)).toBeUndefined()

      // Archiving and deleting parent cascades deletion of remaining unpromoted side chat
      const archiveParent = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-archive-parent',
        method: RPC_METHOD.SESSION_ARCHIVE,
        params: { sessionId: parent.sessionId }
      })
      expect(archiveParent.error).toBeUndefined()
      const deleteParent = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-delete-parent',
        method: RPC_METHOD.SESSION_DELETE,
        params: { sessionId: parent.sessionId, confirm: true }
      })
      expect(deleteParent.error).toBeUndefined()
      expect(env.storage.getSession(parent.sessionId)).toBeUndefined()
      expect(env.storage.getSession(side2.sessionId)).toBeUndefined()
    } finally {
      env.cleanup()
    }
  })

  it('supports Bot side chats with plan read-only mode and blocks Bot side chat subprocesses from spawning workers', async () => {
    const env = createTestEnv()
    try {
      const botRes = await env.botService.create({
        name: 'Steward',
        purpose: 'Help across repos',
        agentKind: 'codex'
      })
      expect(botRes.ok).toBe(true)
      if (!botRes.ok) return
      const botId = botRes.value.botId

      const mainBotChat = await env.botService.createSession(botId, 'Main Bot Thread')
      expect(mainBotChat.ok).toBe(true)
      if (!mainBotChat.ok) return

      const conn = makeConn()
      const sideRes = await env.dispatcher.handler.onRpcRequest(conn, {
        id: 'req-bot-side',
        method: RPC_METHOD.BOT_CREATE_SESSION,
        params: {
          botId,
          title: 'Side Bot Q',
          sideOfSessionId: mainBotChat.value.sessionId,
          model: 'gpt-5.4',
          effort: 'high'
        }
      })
      expect(sideRes.error).toBeUndefined()
      const side = sideRes.result as SessionRecord
      expect(side.botId).toBe(botId)
      expect(side.sideOfSessionId).toBe(mainBotChat.value.sessionId)
      expect(side.launch).toMatchObject({
        model: 'gpt-5.4',
        effort: 'high',
        safetyMode: 'plan'
      })

      // Even though side.botId is set, side chat subprocess is treated as leaf and blocked from worker.start
      const managedBotSideConn = makeConn({
        id: 'c-bot-side',
        transport: 'unix',
        clientKind: 'cli',
        managedAgent: true,
        managedSessionId: side.sessionId
      })
      const workerStartRes = await env.dispatcher.handler.onRpcRequest(managedBotSideConn, {
        id: 'req-worker-block',
        method: RPC_METHOD.WORKER_START,
        params: {
          workspaceId: 'ws-alpha',
          prompt: 'Do not allow from side chat'
        }
      })
      expect(workerStartRes.error?.code).toBe('UNAUTHORIZED')
    } finally {
      env.cleanup()
    }
  })

  it('qualifies sideOfSessionId across hosts and whitelists session.promoteSideChat in NodeOperation', () => {
    const peer = 'a'.repeat(64)
    const stripped = hostParams(peer, {
      workspaceId: `@${peer}/ws-1`,
      sideOfSessionId: `@${peer}/sess-main`
    })
    expect(stripped).toEqual({
      workspaceId: 'ws-1',
      sideOfSessionId: 'sess-main'
    })

    const qualified = hostReply(peer, {
      sessionId: 'sess-side',
      workspaceId: 'ws-1',
      sideOfSessionId: 'sess-main'
    })
    expect(qualified).toEqual({
      sessionId: `@${peer}/sess-side`,
      workspaceId: `@${peer}/ws-1`,
      sideOfSessionId: `@${peer}/sess-main`
    })

    expect(
      NodeOperation.safeParse({
        op: 'workbench',
        method: 'session.promoteSideChat',
        params: { sessionId: 'sess-side' }
      }).success
    ).toBe(true)
  })
})
