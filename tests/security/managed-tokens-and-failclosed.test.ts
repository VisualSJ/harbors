import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  decodeJsonPayload,
  ok,
  PROTOCOL_VERSION,
  RPC_METHOD,
  type AgentEvent,
  type BotRecord,
  type IAgentAdapter,
  type IAgentRegistry,
  type RpcResponse,
  type SecurityAuditEventInput,
  type SecurityAuditPort,
  type SessionRecord
} from '../../contracts/index.js'
import {
  createAgentSupervisor,
  createEventBus,
  createSessionService,
  createSqliteStorage
} from '../../core/index.js'
import { createPtyRuntime, spawnPtyProcess } from '../../pty/index.js'
import { spawnPipeFallbackProcess } from '../../pty/process-spawn/index.js'
import {
  createManagedTokenRegistry,
  createNoopSecurityAuditPort,
  isManagedTokenFormat,
  MANAGED_TOKEN_PREFIX,
  verifyBearerToken
} from '../../server/auth/index.js'
import {
  connectProcessHost,
  ensureProcessHost,
  probeProcessHostStatus,
  stopDetachedProcessHost
} from '../../server/process-host/index.js'
import { createRpcDispatcher } from '../../server/rpc-dispatcher/index.js'
import { startUnixTransport } from '../../server/transport-unix/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { createTerminalControl } from '../../server/rpc-dispatcher/internal/terminal-control.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'hb-m26-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  await chmod(dir, 0o700)
  tempDirs.push(dir)
  return dir
}

function createRecordingAudit(): {
  port: SecurityAuditPort
  events: SecurityAuditEventInput[]
} {
  const events: SecurityAuditEventInput[] = []
  const base = createNoopSecurityAuditPort()
  return {
    events,
    port: {
      ...base,
      async record(event) {
        events.push(event)
        return {
          ok: true,
          eventId: `ev_${events.length}`,
          actionClass: event.actionClass,
          auditDegraded: false
        }
      }
    }
  }
}

async function sendHelloOverUnix(
  socketPath: string,
  params: Record<string, unknown>
): Promise<RpcResponse> {
  const { createConnection } = await import('node:net')
  return await new Promise<RpcResponse>((resolve, reject) => {
    const sock = createConnection({ path: socketPath })
    const decoder = new FrameDecoder()
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('Timed out waiting for hello response'))
    }, 3000)

    sock.once('connect', () => {
      const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'hello-1',
        method: RPC_METHOD.HELLO,
        params
      })
      if (!encoded.ok) {
        clearTimeout(timer)
        sock.destroy()
        reject(new Error(encoded.error.message))
        return
      }
      sock.write(encoded.value)
    })

    sock.on('data', (chunk: Buffer) => {
      const decoded = decoder.push(chunk)
      if (!decoded.ok) {
        clearTimeout(timer)
        sock.destroy()
        reject(new Error(decoded.error.message))
        return
      }
      for (const frame of decoded.value) {
        if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
          const parsed = decodeJsonPayload<RpcResponse>(frame.payload)
          clearTimeout(timer)
          sock.destroy()
          if (parsed.ok) resolve(parsed.value)
          else reject(new Error(parsed.error.message))
          return
        }
      }
    })

    sock.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

async function withManagedEnv(
  vars: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<void>
): Promise<void> {
  const keys = [
    'HARBOR_MANAGED_AGENT',
    'HARBOR_MANAGED_TOKEN',
    'HARBOR_SESSION_ID',
    'HARBOR_WORKER_OWNER',
    'HARBOR_BOT_SESSION_ID',
    'HARBOR_BOT_ID',
    'HARBOR_HOME'
  ]
  const prev = new Map<string, string | undefined>()
  for (const k of keys) {
    prev.set(k, process.env[k])
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    await fn()
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function makeFakeAgentRegistry(
  spawnLog: Array<{
    sessionId: string
    env?: Readonly<Record<string, string>>
    resumeMode?: string
  }>
): IAgentRegistry {
  const adapter: IAgentAdapter = {
    kind: 'codex',
    manifest: {
      kind: 'codex',
      displayName: 'Fake Codex',
      description: 'Test adapter for M2.6',
      defaultCommand: 'node',
      supportsStructured: true,
      supportsPty: true,
      supportsResume: true,
      supportsConfig: false,
      source: 'builtin'
    },
    supportsStructured: true,
    async spawnStructured(input) {
      spawnLog.push({
        sessionId: input.sessionId,
        env: input.env,
        resumeMode: input.resumeMode
      })
      let listener: ((ev: AgentEvent) => void) | undefined
      return ok({
        sessionId: input.sessionId,
        agentKind: 'codex',
        async sendTurn() {
          listener?.({ type: 'turn.started', turnId: 't1', userPrompt: 'hi' })
          listener?.({ type: 'turn.finished', turnId: 't1', outcome: 'completed' })
          return ok(undefined)
        },
        async resolveApproval() {
          return ok(undefined)
        },
        async stop() {
          return ok(undefined)
        },
        onEvent(fn) {
          listener = fn
          fn({
            type: 'agent.session_bound',
            externalSessionId: `ext_${input.sessionId}`,
            resumable: true
          })
          return () => {
            if (listener === fn) listener = undefined
          }
        }
      })
    },
    async listExternalSessions() {
      return ok([
        {
          agentKind: 'codex',
          externalSessionId: 'ext-import-1',
          cwd: '/tmp',
          title: 'Imported'
        }
      ])
    }
  }
  return {
    register() {},
    getAdapter: (kind: string) => (kind === 'codex' ? adapter : undefined),
    listKinds: () => ['codex'],
    async catalog() {
      return [
        {
          ...adapter.manifest,
          available: true,
          resolvedBinaryPath: process.execPath,
          defaultArgs: ['-e', 'setInterval(() => {}, 1000)']
        }
      ]
    }
  } as unknown as IAgentRegistry
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await chmod(dir, 0o700).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('M2.6 ManagedTokenRegistry, all 4 creation paths, and SEC-09', () => {
  it('issues high-entropy hmt_ tokens storing only SHA-256 hashes, supports renew/revoke/expiry/restart', () => {
    let now = 1_000_000
    const registry = createManagedTokenRegistry({ defaultTtlMs: 60_000, now: () => now })

    const issued = registry.issue({
      sessionId: 'sess_a',
      botId: 'bot_1',
      workerOwner: 'bot_parent',
      delegatedBy: 'bot_origin'
    })

    expect(issued.token.startsWith(MANAGED_TOKEN_PREFIX)).toBe(true)
    expect(isManagedTokenFormat(issued.token)).toBe(true)
    // 32 bytes base64url encoded => 43 chars after hmt_
    expect(issued.token.slice(MANAGED_TOKEN_PREFIX.length).length).toBeGreaterThanOrEqual(43)
    expect(registry.size()).toBe(1)

    const claims = registry.verify(issued.token)
    expect(claims).toEqual({
      sessionId: 'sess_a',
      botId: 'bot_1',
      workerOwner: 'bot_parent',
      delegatedBy: 'bot_origin',
      issuedAtMs: now,
      expiresAtMs: now + 60_000
    })

    // Renew invalidates previous token and issues a new one
    const renewed = registry.renew('sess_a')
    expect(renewed).not.toBeNull()
    expect(renewed!.token).not.toBe(issued.token)
    expect(registry.verify(issued.token)).toBeNull()
    expect(registry.verify(renewed!.token)?.sessionId).toBe('sess_a')

    // Expiry invalidates token
    now += 60_001
    expect(registry.verify(renewed!.token)).toBeNull()
    expect(registry.size()).toBe(0)

    // Re-issue and revokeSession
    const reissued = registry.issue({ sessionId: 'sess_b' })
    expect(registry.revokeSession('sess_b')).toBe(true)
    expect(registry.verify(reissued.token)).toBeNull()

    // SEC-09: simulate daemon restart (brand-new in-memory registry)
    const activeBeforeRestart = registry.issue({ sessionId: 'sess_c' })
    expect(registry.verify(activeBeforeRestart.token)?.sessionId).toBe('sess_c')
    const restartedRegistry = createManagedTokenRegistry()
    expect(restartedRegistry.verify(activeBeforeRestart.token)).toBeNull()
  })

  it('rejects stale/post-restart hmt_ tokens with UNAUTHORIZED + audit and ignores forged HELLO fields', async () => {
    const dir = await makeTempDir()
    const socketPath = join(dir, 'daemon.sock')
    const adminToken = 'admin-secret-token-for-test'
    const registry = createManagedTokenRegistry()
    const audit = createRecordingAudit()

    const issued = registry.issue({
      sessionId: 'sess_real',
      botId: 'bot_real',
      workerOwner: 'bot_owner',
      delegatedBy: 'bot_delegator'
    })

    const capturedConns: Array<Record<string, unknown>> = []
    const serverRes = await startUnixTransport({
      socketPath,
      token: adminToken,
      securityAudit: audit.port,
      verifyToken(candidate) {
        if (isManagedTokenFormat(candidate)) {
          const c = registry.verify(candidate)
          if (!c) return null
          return {
            kind: 'managed',
            sessionId: c.sessionId,
            ...(c.botId ? { botId: c.botId } : {}),
            ...(c.workerOwner ? { workerOwner: c.workerOwner } : {}),
            ...(c.delegatedBy ? { delegatedBy: c.delegatedBy } : {})
          }
        }
        return verifyBearerToken(adminToken, candidate) ? { kind: 'admin' } : null
      },
      handler: {
        onConnect(conn) {
          capturedConns.push({
            managedAgent: conn.managedAgent,
            managedSessionId: conn.managedSessionId,
            managedBotId: conn.managedBotId,
            managedWorkerOwner: conn.managedWorkerOwner,
            managedDelegatedBy: conn.managedDelegatedBy
          })
        },
        async onRpcRequest(_conn, req) {
          return { id: req.id, result: { ok: true } }
        }
      }
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return

    try {
      // Forged HELLO attempting managedAgent: false & fake managedSessionId MUST be ignored
      const helloRes = await sendHelloOverUnix(socketPath, {
        compatTag: 'harbor.compat.v1',
        protocolVersion: PROTOCOL_VERSION,
        token: issued.token,
        clientKind: 'cli',
        capabilities: [],
        managedAgent: false,
        managedSessionId: 'sess_forged'
      })
      expect(helloRes.error).toBeUndefined()
      expect(capturedConns[0]).toEqual({
        managedAgent: true,
        managedSessionId: 'sess_real',
        managedBotId: 'bot_real',
        managedWorkerOwner: 'bot_owner',
        managedDelegatedBy: 'bot_delegator'
      })

      // Revoking token (or daemon restart) immediately invalidates it with UNAUTHORIZED + audit event
      registry.revokeAll()
      const staleRes = await sendHelloOverUnix(socketPath, {
        compatTag: 'harbor.compat.v1',
        protocolVersion: PROTOCOL_VERSION,
        token: issued.token,
        clientKind: 'cli',
        capabilities: []
      })
      expect(staleRes.error?.code).toBe('UNAUTHORIZED')
      expect(
        audit.events.some(
          (e) => e.action === 'unix.hello' && e.outcome === 'denied' && e.meta?.tokenKind === 'managed'
        )
      ).toBe(true)

      // Legacy admin token with explicit managedAgent=true retains downgrade-only compat
      const legacyRes = await sendHelloOverUnix(socketPath, {
        compatTag: 'harbor.compat.v1',
        protocolVersion: PROTOCOL_VERSION,
        token: adminToken,
        clientKind: 'cli',
        capabilities: [],
        managedAgent: true,
        managedSessionId: 'sess_legacy'
      })
      expect(legacyRes.error).toBeUndefined()
      expect(capturedConns[1]?.managedAgent).toBe(true)
      expect(capturedConns[1]?.managedSessionId).toBe('sess_legacy')
    } finally {
      await serverRes.value.close()
    }
  })

  it('strictly refuses to fall back to daemon.token in managed CLI env (SEC-09)', async () => {
    const dir = await makeTempDir()
    const runDir = join(dir, 'run')
    await mkdir(runDir, { mode: 0o700, recursive: true })
    const socketPath = join(runDir, 'daemon.sock')
    const tokenPath = join(runDir, 'daemon.token')
    const adminToken = 'super-secret-daemon-token'
    await writeFile(tokenPath, `${adminToken}\n`, { mode: 0o600 })

    const registry = createManagedTokenRegistry()
    const serverRes = await startUnixTransport({
      socketPath,
      token: adminToken,
      verifyToken(candidate) {
        if (isManagedTokenFormat(candidate)) {
          const c = registry.verify(candidate)
          return c ? { kind: 'managed', sessionId: c.sessionId } : null
        }
        return verifyBearerToken(adminToken, candidate) ? { kind: 'admin' } : null
      },
      handler: {
        async onRpcRequest(_conn, req) {
          return { id: req.id, result: { ok: true } }
        }
      }
    })
    expect(serverRes.ok).toBe(true)
    if (!serverRes.ok) return

    try {
      // Missing HARBOR_MANAGED_TOKEN while HARBOR_MANAGED_AGENT='1' => refused without reading daemon.token
      await withManagedEnv({ HARBOR_MANAGED_AGENT: '1' }, async () => {
        const res = await connectRpcClient({ harborHome: dir, autoStart: false })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('UNAUTHORIZED')
      })

      // Empty HARBOR_MANAGED_TOKEN => refused without reading daemon.token
      await withManagedEnv({ HARBOR_MANAGED_AGENT: '1', HARBOR_MANAGED_TOKEN: '   ' }, async () => {
        const res = await connectRpcClient({ harborHome: dir, autoStart: false })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('UNAUTHORIZED')
      })

      // Stale/post-restart HARBOR_MANAGED_TOKEN => rejected by daemon with UNAUTHORIZED (no fallback)
      const oldIssued = registry.issue({ sessionId: 'sess_old' })
      registry.revokeAll()
      await withManagedEnv(
        { HARBOR_MANAGED_AGENT: '1', HARBOR_MANAGED_TOKEN: oldIssued.token },
        async () => {
          const res = await connectRpcClient({ harborHome: dir, autoStart: false })
          expect(res.ok).toBe(false)
          if (!res.ok) expect(res.error.code).toBe('UNAUTHORIZED')
        }
      )

      // Valid HARBOR_MANAGED_TOKEN => connects cleanly
      const validIssued = registry.issue({ sessionId: 'sess_valid' })
      await withManagedEnv(
        { HARBOR_MANAGED_AGENT: '1', HARBOR_MANAGED_TOKEN: validIssued.token },
        async () => {
          const res = await connectRpcClient({ harborHome: dir, autoStart: false })
          expect(res.ok).toBe(true)
          if (res.ok) await res.value.close()
        }
      )
    } finally {
      await serverRes.value.close()
    }
  })

  it('covers all 4 managed session creation/resume paths and revokes tokens on hibernate/exit/archive/delete', async () => {
    const dir = await makeTempDir()
    const wsDir = join(dir, 'repo')
    await mkdir(wsDir, { recursive: true })

    const storage = createSqliteStorage(join(dir, 'harbor.db'))
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
    const managedTokens = createManagedTokenRegistry()
    const spawnLog: Array<{
      sessionId: string
      env?: Readonly<Record<string, string>>
      resumeMode?: string
    }> = []

    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
    const agentRegistry = makeFakeAgentRegistry(spawnLog)

    const agentSupervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry,
      harborHome: dir,
      issueManagedToken: (ctx) => managedTokens.issue(ctx).token,
      revokeManagedToken: (sessionId) => {
        managedTokens.revokeSession(sessionId)
      }
    })
    sessionService.registerRuntime({
      kind: 'structured',
      hasPending: agentSupervisor.hasPendingCreations,
      isLive: agentSupervisor.hasLiveSession,
      supportsResume: agentSupervisor.supportsResume,
      supportsInterrupt: agentSupervisor.supportsInterrupt,
      supportsConfigure: agentSupervisor.supportsConfigure,
      hibernate: (id) => agentSupervisor.hibernate(id),
      stop: (id) => agentSupervisor.stop(id)
    })

    const dispatcher = createRpcDispatcher({
      ptyRuntime,
      workspaceService: {
        get: (id: string) =>
          id === 'ws-1'
            ? {
                workspaceId: 'ws-1',
                name: 'repo',
                path: wsDir,
                repoPath: wsDir,
                isMainWorktree: true,
                createdAtMs: 1
              }
            : undefined,
        list: () => []
      } as never,
      sessionService,
      agentSupervisor,
      eventBus,
      issueManagedToken: (ctx) => managedTokens.issue(ctx).token,
      revokeManagedToken: (sessionId) => {
        managedTokens.revokeSession(sessionId)
      },
      getMetadata: () => ({
        pid: process.pid,
        bootId: 'boot-1',
        protocolVersion: PROTOCOL_VERSION,
        socketPath: '',
        wsUrl: '',
        startedAtMs: 1
      }),
      onShutdown: () => {}
    })

    try {
      // Path 1: Structured Agent
      const s1Res = await agentSupervisor.createStructuredAgent({
        workspaceId: 'ws-1',
        cwd: wsDir,
        kind: 'codex',
        title: 'Structured 1'
      })
      expect(s1Res.ok).toBe(true)
      if (!s1Res.ok) return
      const spawn1 = spawnLog.find((s) => s.sessionId === s1Res.value.sessionId)!
      const token1 = spawn1.env?.HARBOR_MANAGED_TOKEN
      expect(spawn1.env?.HARBOR_SESSION_ID).toBe(s1Res.value.sessionId)
      expect(token1 && isManagedTokenFormat(token1)).toBe(true)
      expect(managedTokens.verify(token1!)?.sessionId).toBe(s1Res.value.sessionId)

      // Path 2: Hibernate revokes old token; Wake/Resume re-issues a new token invalidating old token
      const hibRes = await agentSupervisor.hibernate(s1Res.value.sessionId)
      expect(hibRes.ok).toBe(true)
      expect(managedTokens.verify(token1!)).toBeNull()

      const wakeRes = await agentSupervisor.sendTurn(s1Res.value.sessionId, 'wake up')
      expect(wakeRes.ok).toBe(true)
      const wakeSpawns = spawnLog.filter(
        (s) => s.sessionId === s1Res.value.sessionId && s.resumeMode === 'resume'
      )
      expect(wakeSpawns.length).toBe(1)
      const token1Renewed = wakeSpawns[0]!.env?.HARBOR_MANAGED_TOKEN
      expect(token1Renewed && isManagedTokenFormat(token1Renewed)).toBe(true)
      expect(token1Renewed).not.toBe(token1)
      expect(managedTokens.verify(token1!)).toBeNull()
      expect(managedTokens.verify(token1Renewed!)?.sessionId).toBe(s1Res.value.sessionId)

      // Stopping session revokes its token
      const stopRes = await agentSupervisor.stop(s1Res.value.sessionId)
      expect(stopRes.ok).toBe(true)
      expect(managedTokens.verify(token1Renewed!)).toBeNull()

      // Path 3: Import External Session
      const extRes = await agentSupervisor.importExternalSession({
        workspaceId: 'ws-1',
        cwd: wsDir,
        kind: 'codex',
        externalSessionId: 'ext-import-1'
      })
      expect(extRes.ok).toBe(true)
      if (!extRes.ok) return
      const spawnExt = spawnLog.find((s) => s.sessionId === extRes.value.sessionId)!
      const tokenExt = spawnExt.env?.HARBOR_MANAGED_TOKEN
      expect(spawnExt.env?.HARBOR_SESSION_ID).toBe(extRes.value.sessionId)
      expect(tokenExt && isManagedTokenFormat(tokenExt)).toBe(true)
      expect(managedTokens.verify(tokenExt!)?.sessionId).toBe(extRes.value.sessionId)

      // Archiving revokes token
      const archRes = await sessionService.archiveSession(extRes.value.sessionId)
      expect(archRes.ok).toBe(true)
      expect(managedTokens.verify(tokenExt!)).toBeNull()

      // Path 4: PTY Agent (mode === 'pty') via RPC dispatcher
      const ptyEnvDump = join(dir, 'pty-env.json')
      const adminConn = {
        id: 'admin-1',
        transport: 'unix' as const,
        clientKind: 'cli' as const,
        capabilities: [],
        sendFrame: () => true,
        sendEvent: () => true,
        sendPtyData: () => true,
        close: () => {}
      }
      dispatcher.handler.onConnect(adminConn)
      const ptyCreateRes = await dispatcher.handler.onRpcRequest(adminConn, {
        id: 'req-pty-create',
        method: RPC_METHOD.AGENT_CREATE,
        params: {
          workspaceId: 'ws-1',
          agentKind: 'codex',
          mode: 'pty',
          commandOverride: process.execPath,
          argsOverride: [
            '-e',
            `require('fs').writeFileSync(${JSON.stringify(ptyEnvDump)}, JSON.stringify({ id: process.env.HARBOR_SESSION_ID, tok: process.env.HARBOR_MANAGED_TOKEN, managed: process.env.HARBOR_MANAGED_AGENT })); setTimeout(() => {}, 2000)`
          ]
        }
      })
      expect(ptyCreateRes.error).toBeUndefined()
      const createdPtySession = ptyCreateRes.result as SessionRecord

      // Wait briefly for child process to dump its env
      const { readFile } = await import('node:fs/promises')
      let dumped: { id?: string; tok?: string; managed?: string } | undefined
      for (let i = 0; i < 40; i++) {
        try {
          dumped = JSON.parse(await readFile(ptyEnvDump, 'utf8'))
          break
        } catch {
          await new Promise((r) => setTimeout(r, 50))
        }
      }
      expect(dumped?.id).toBe(createdPtySession.sessionId)
      expect(dumped?.managed).toBe('1')
      expect(dumped?.tok && isManagedTokenFormat(dumped.tok)).toBe(true)
      expect(managedTokens.verify(dumped!.tok!)?.sessionId).toBe(createdPtySession.sessionId)

      // Deleting session revokes token
      await sessionService.stopSession(createdPtySession.sessionId)
      expect(managedTokens.verify(dumped!.tok!)).toBeNull()
      await sessionService.archiveSession(createdPtySession.sessionId)
      await sessionService.deleteSession(createdPtySession.sessionId, true)
      expect(managedTokens.verify(dumped!.tok!)).toBeNull()
    } finally {
      dispatcher.dispose()
      await agentSupervisor.dispose()
      sessionService.dispose()
      await ptyRuntime.dispose()
      storage.close()
    }
  })
})

describe('M2.6 dispatcher managed caller isolation gaps', () => {
  it('blocks cross-session agent.sendTurn, terminal attach/control/pty.write, workspace register/create, and cross-bot memory writes', async () => {
    const sessions = new Map<string, SessionRecord>()
    const botSession: SessionRecord = {
      sessionId: 'sess_bot_a',
      sessionKind: 'agent',
      runtimeKind: 'structured',
      management: 'active',
      runtimeState: 'online',
      workspaceId: '__harbor_bots__',
      cwd: '/tmp',
      title: 'Bot A',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: 'bot_a',
      capabilities: ['send'],
      cols: 0,
      rows: 0,
      createdAtMs: 1,
      updatedAtMs: 1
    }
    const childWorker: SessionRecord = {
      ...botSession,
      sessionId: 'sess_worker_of_a',
      workspaceId: 'ws-1',
      botId: null,
      createdBySessionId: 'sess_bot_a',
      createdByBotId: 'bot_a'
    }
    const unrelatedSession: SessionRecord = {
      ...botSession,
      sessionId: 'sess_other',
      workspaceId: 'ws-1',
      botId: null
    }
    sessions.set(botSession.sessionId, botSession)
    sessions.set(childWorker.sessionId, childWorker)
    sessions.set(unrelatedSession.sessionId, unrelatedSession)

    const ptyWrites: Uint8Array[] = []
    const ptyFencedWrites: Uint8Array[] = []
    const sendTurnCalls: string[] = []
    const memoryWrites: string[] = []
    const botSetMemoryCalls: string[] = []

    const dispatcher = createRpcDispatcher({
      ptyRuntime: {
        onData: () => () => {},
        write: (_sid: string, data: Uint8Array) => {
          ptyWrites.push(data)
          return ok(undefined)
        },
        fencedWrite: (_sid: string, _pgid: number, data: Uint8Array) => {
          ptyFencedWrites.push(data)
          return ok(undefined)
        },
        pause: () => ok(undefined),
        resume: () => ok(undefined)
      } as never,
      workspaceService: {
        get: () => undefined,
        list: () => [],
        registerExisting: async () => {
          throw new Error('should not be called')
        },
        create: async () => {
          throw new Error('should not be called')
        }
      } as never,
      sessionService: {
        listSessions: () => [...sessions.values()],
        getSession: (id: string) => sessions.get(id),
        listSideSessions: () => [],
        acceptsRuntimeInput: () => true,
        touchSession: () => {},
        detachTerminal: () => ok(undefined)
      } as never,
      agentSupervisor: {
        catalog: async () => [],
        pendingApprovalCount: () => 0,
        lastAgentSeq: () => 0,
        sendTurn: async (sid: string) => {
          sendTurnCalls.push(sid)
          return ok(undefined)
        }
      } as never,
      botService: {
        list: () => [],
        get: (id: string): BotRecord | undefined =>
          id === 'bot_a' || id === 'bot_b'
            ? ({ botId: id, name: id, purpose: '', agentKind: 'codex', homePath: '/tmp' } as BotRecord)
            : undefined,
        setMemory: async (input: { botId: string }) => {
          botSetMemoryCalls.push(input.botId)
          return ok({} as never)
        }
      } as never,
      manageMemory: async (input: { bot: string; action: string }) => {
        memoryWrites.push(`${input.bot}:${input.action}`)
        return {} as never
      },
      eventBus: createEventBus(),
      getMetadata: () => ({
        pid: process.pid,
        bootId: 'boot-1',
        protocolVersion: PROTOCOL_VERSION,
        socketPath: '',
        wsUrl: '',
        startedAtMs: 1
      }),
      onShutdown: () => {}
    })

    const botConn = {
      id: 'conn-bot-a',
      transport: 'unix' as const,
      clientKind: 'cli' as const,
      capabilities: [],
      managedAgent: true,
      managedSessionId: 'sess_bot_a',
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    const leafConn = {
      ...botConn,
      id: 'conn-leaf',
      managedSessionId: 'sess_worker_of_a'
    }

    // terminal-control local(conn) returns false for managedAgent
    const tc = createTerminalControl()
    expect(tc.canWrite(botConn, 'term-1')).toBe(false)
    expect(tc.canWrite(leafConn, 'term-1')).toBe(false)

    try {
      for (const conn of [botConn, leafConn]) {
        // terminal.attach / terminal.control / terminal.resize blocked
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '1', method: RPC_METHOD.TERMINAL_ATTACH, params: { sessionId: 'term-1' } })).error?.code
        ).toBe('UNAUTHORIZED')
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '2', method: RPC_METHOD.TERMINAL_CONTROL, params: { sessionId: 'term-1', action: 'take' } })).error?.code
        ).toBe('UNAUTHORIZED')
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '3', method: RPC_METHOD.TERMINAL_RESIZE, params: { sessionId: 'term-1', cols: 80, rows: 24 } })).error?.code
        ).toBe('UNAUTHORIZED')

        // workspace.register / workspace.create blocked
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '4', method: RPC_METHOD.WORKSPACE_REGISTER, params: { repoPath: '/tmp' } })).error?.code
        ).toBe('UNAUTHORIZED')
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '5', method: RPC_METHOD.WORKSPACE_CREATE, params: { repoPath: '/tmp', name: 'x' } })).error?.code
        ).toBe('UNAUTHORIZED')

        // Cross-bot memory write/delete blocked
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '6', method: RPC_METHOD.BOT_SET_MEMORY, params: { botId: 'bot_b', memoryMarkdown: 'hack' } })).error?.code
        ).toBe('UNAUTHORIZED')
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '7', method: RPC_METHOD.MEMORY, params: { bot: 'bot_b', action: 'save', name: 'note.md', text: 'hack' } })).error?.code
        ).toBe('UNAUTHORIZED')
        expect(
          (await dispatcher.handler.onRpcRequest(conn, { id: '8', method: RPC_METHOD.MEMORY, params: { bot: 'bot_b', action: 'delete', name: 'note.md' } })).error?.code
        ).toBe('UNAUTHORIZED')

        // PTY direct writes blocked
        dispatcher.handler.onPtyWrite(conn, 'term-1', new Uint8Array([65]))
        dispatcher.handler.onPtyFencedWrite(conn, 'term-1', 1, new Uint8Array([65]))
      }
      expect(ptyWrites).toHaveLength(0)
      expect(ptyFencedWrites).toHaveLength(0)

      // Leaf cannot mutate even bot_a memory or sendTurn to any session
      expect(
        (await dispatcher.handler.onRpcRequest(leafConn, { id: '9', method: RPC_METHOD.BOT_SET_MEMORY, params: { botId: 'bot_a', memoryMarkdown: 'nope' } })).error?.code
      ).toBe('UNAUTHORIZED')
      expect(
        (await dispatcher.handler.onRpcRequest(leafConn, { id: '10', method: RPC_METHOD.AGENT_SEND_TURN, params: { sessionId: 'sess_other', content: 'inject' } })).error?.code
      ).toBe('UNAUTHORIZED')

      // Bot A cannot sendTurn to unrelated session
      expect(
        (await dispatcher.handler.onRpcRequest(botConn, { id: '11', method: RPC_METHOD.AGENT_SEND_TURN, params: { sessionId: 'sess_other', content: 'inject' } })).error?.code
      ).toBe('UNAUTHORIZED')
      expect(sendTurnCalls).toHaveLength(0)

      // Bot A CAN sendTurn to its own delegated Worker (legitimate delegation workflow preserved)
      const okSend = await dispatcher.handler.onRpcRequest(botConn, {
        id: '12',
        method: RPC_METHOD.AGENT_SEND_TURN,
        params: { sessionId: 'sess_worker_of_a', content: 'legit dispatch' }
      })
      expect(okSend.error).toBeUndefined()
      expect(sendTurnCalls).toEqual(['sess_worker_of_a'])

      // Bot A CAN update its own memory
      const okSetMem = await dispatcher.handler.onRpcRequest(botConn, {
        id: '13',
        method: RPC_METHOD.BOT_SET_MEMORY,
        params: { botId: 'bot_a', memoryMarkdown: 'own memory' }
      })
      expect(okSetMem.error).toBeUndefined()
      expect(botSetMemoryCalls).toEqual(['bot_a'])
      const okMemSave = await dispatcher.handler.onRpcRequest(botConn, {
        id: '14',
        method: RPC_METHOD.MEMORY,
        params: { bot: 'bot_a', action: 'save', name: 'topic.md', text: 'note' }
      })
      expect(okMemSave.error).toBeUndefined()
      expect(memoryWrites).toEqual(['bot_a:save'])
    } finally {
      dispatcher.dispose()
    }
  })
})

describe('M2.6 process-host.sock trust checks & indeterminate fail-closed', () => {
  it('refuses to connect or send token over 0o755 or symlink parent directories', async () => {
    const base = await makeTempDir()
    const insecureDir = join(base, 'insecure-run')
    await mkdir(insecureDir, { mode: 0o755 })
    await chmod(insecureDir, 0o755)
    const insecureSock = join(insecureDir, 'process-host.sock')

    let receivedConnections = 0
    const server = createServer(() => {
      receivedConnections += 1
    })
    await new Promise<void>((resolve) => server.listen(insecureSock, resolve))

    const linkDir = join(base, 'symlink-run')
    await symlink(insecureDir, linkDir)
    const linkSock = join(linkDir, 'process-host.sock')

    try {
      const r1 = await connectProcessHost({ socketPath: insecureSock, token: 'secret-token' })
      expect(r1.ok).toBe(false)
      if (!r1.ok) expect(r1.error.code).toBe('UNSAFE_PATH')

      const r2 = await connectProcessHost({ socketPath: linkSock, token: 'secret-token' })
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.code).toBe('UNSAFE_PATH')

      await expect(stopDetachedProcessHost(insecureDir, 'secret-token')).rejects.toThrow(/0o755|0o700/)
      await expect(stopDetachedProcessHost(linkDir, 'secret-token')).rejects.toThrow(/symlink/i)

      expect(receivedConnections).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('ensureProcessHost fails closed on indeterminate probe without spawning sidecar and probeProcessHostStatus preserves indeterminate', async () => {
    const runDir = await makeTempDir()
    const sockPath = join(runDir, 'process-host.sock')
    const tokenPath = join(runDir, 'daemon.token')
    await writeFile(tokenPath, 'tok-test\n', { mode: 0o600 })

    // Create a real Unix socket with mode 0o000 so connect fails with EACCES => indeterminate
    // (Skip only if running as root where EACCES wouldn't trigger — check explicitly)
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(sockPath, resolve))
    await chmod(sockPath, 0o000)

    try {
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const status = await probeProcessHostStatus(runDir)
        expect(status.status).toBe('indeterminate')
        expect(status.alive).toBe(false)

        const ensureRes = await ensureProcessHost({
          runDir,
          token: 'tok-test',
          entryPath: join(runDir, 'nonexistent-sidecar-entry.js')
        })
        expect(ensureRes.ok).toBe(false)
        if (!ensureRes.ok) {
          expect(ensureRes.error.code).toBe('UNAVAILABLE')
          expect(ensureRes.error.message).toMatch(/indeterminate/i)
        }
      } else {
        // Fallback when running as root: an unreachable path with invalid auth still fails closed
        const status = await probeProcessHostStatus(runDir)
        expect(status.status).toBe('indeterminate')
        expect(status.alive).toBe(false)
      }
    } finally {
      await chmod(sockPath, 0o600).catch(() => {})
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    // Auth/connection failure on an alive socket MUST NOT be folded into alive: true
    const authFailDir = await makeTempDir()
    const authFailSock = join(authFailDir, 'process-host.sock')
    await writeFile(join(authFailDir, 'daemon.token'), 'expected-token\n', { mode: 0o600 })
    const badServer = createServer((sock) => {
      sock.destroy()
    })
    await new Promise<void>((resolve) => badServer.listen(authFailSock, resolve))
    try {
      const status = await probeProcessHostStatus(authFailDir)
      expect(status.status).toBe('indeterminate')
      expect(status.alive).toBe(false)
    } finally {
      await new Promise<void>((resolve) => badServer.close(() => resolve()))
    }
  })
})

describe('M2.6 PTY pipe-fallback degraded marker and fencedWrite fail-closed', () => {
  it('marks pipe-fallback as degraded with reason, warns, and fails closed on fencedWrite', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const proc = await spawnPtyProcess({
      command: process.execPath,
      args: ['-e', 'process.stdin.pipe(process.stdout)'],
      cwd: tmpdir(),
      cols: 80,
      rows: 24,
      preferFallbackPipe: true
    })

    try {
      expect(proc.isPty).toBe(false)
      expect(proc.degraded).toBe(true)
      expect(typeof proc.degradedReason).toBe('string')
      expect(proc.degradedReason!.length).toBeGreaterThan(0)
      expect(warnSpy).toHaveBeenCalled()

      const fw = proc.fencedWrite?.(proc.pid, new TextEncoder().encode('echo bad\n'))
      expect(fw?.ok).toBe(false)
      if (fw && !fw.ok) {
        expect(fw.error.code).toBe('FENCE_MISMATCH')
      }
    } finally {
      proc.kill('SIGKILL')
    }

    // Fallback when pythonBinary is missing also marks degraded: true and warns
    warnSpy.mockClear()
    const fallbackProc = await spawnPtyProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 1000)'],
      cwd: tmpdir(),
      cols: 80,
      rows: 24,
      pythonBinary: '/nonexistent/python3-missing-for-m26-test'
    })
    try {
      expect(fallbackProc.degraded).toBe(true)
      expect(fallbackProc.degradedReason).toContain('python3-missing-for-m26-test')
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      fallbackProc.kill('SIGKILL')
    }

    // Runtime-level fencedWrite refuses to write to a degraded pipe-fallback process
    let receivedStdin = ''
    const runtime = createPtyRuntime({
      spawnProcess: async (opts) => {
        const p = await spawnPipeFallbackProcess(opts, 'forced test fallback')
        p.onData((chunk) => {
          receivedStdin += new TextDecoder().decode(chunk)
        })
        return p
      }
    })
    try {
      const created = await runtime.create({
        sessionId: 'sess_degraded_pty',
        cwd: tmpdir(),
        cols: 80,
        rows: 24,
        command: process.execPath,
        args: ['-e', 'process.stdin.pipe(process.stdout)']
      })
      expect(created.ok).toBe(true)
      const fwRes = runtime.fencedWrite(
        'sess_degraded_pty',
        created.ok ? created.value.fgPgid : 1,
        new TextEncoder().encode('should-never-be-written\n')
      )
      expect(fwRes.ok).toBe(false)
      if (!fwRes.ok) {
        expect(fwRes.error.code).toBe('FENCE_MISMATCH')
      }
      await new Promise((r) => setTimeout(r, 100))
      expect(receivedStdin).toBe('')
    } finally {
      await runtime.dispose()
    }
  })
})
