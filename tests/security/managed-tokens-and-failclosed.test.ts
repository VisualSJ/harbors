import { installTestAgent } from '../fixtures/install-test-agent.js'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  COMPAT_PROTOCOL_TAG,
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
  type SessionRecord,
  type TaskRecord
} from '../../contracts/index.js'
import {
  createAgentSupervisor,
  createEventBus,
  createSessionService,
  createSqliteStorage
} from '../../core/index.js'
import { createPtyRuntime, spawnPtyProcess } from '../../pty/index.js'
import { spawnPipeFallbackProcess } from '../../pty/process-spawn/index.js'
import { createNoopSecurityAuditPort } from '../../server/auth/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'
import {
  connectProcessHost,
  ensureProcessHost,
  probeProcessHostStatus,
  stopDetachedProcessHost
} from '../../server/process-host/index.js'
import { createRpcDispatcher } from '../../server/rpc-dispatcher/index.js'
import { startUnixTransport } from '../../server/transport-unix/index.js'
import { startWsTransport } from '../../server/transport-ws/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { createTerminalControl } from '../../server/rpc-dispatcher/internal/terminal-control.js'

const tempDirs: string[] = []
const activeDaemons: HarborDaemonHandle[] = []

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
    'HARBOR_SESSION_ID',
    'HARBOR_WORKER_OWNER',
    'HARBOR_BOT_SESSION_ID',
    'HARBOR_BOT_ID',
    'HARBOR_DELEGATED_BY',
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
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()
    if (d) {
      await d.shutdown({ stopProcessHost: true }).catch(() => {})
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await chmod(dir, 0o700).catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function sendHelloOverWs(
  wsUrl: string,
  params: Record<string, unknown>
): Promise<{ readonly response?: RpcResponse; readonly closeCode: number }> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const decoder = new FrameDecoder()
    let response: RpcResponse | undefined
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('Timed out waiting for WebSocket hello response'))
    }, 3000)

    ws.once('open', () => {
      const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'ws-hello-1',
        method: RPC_METHOD.HELLO,
        params
      })
      if (!encoded.ok) {
        clearTimeout(timer)
        ws.terminate()
        reject(new Error(encoded.error.message))
        return
      }
      ws.send(encoded.value)
    })

    ws.on('message', (raw: Buffer) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      const decoded = decoder.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      if (!decoded.ok) return
      for (const frame of decoded.value) {
        if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
          const parsed = decodeJsonPayload<RpcResponse>(frame.payload)
          if (parsed.ok) response = parsed.value
        }
      }
    })

    ws.once('close', (closeCode) => {
      clearTimeout(timer)
      resolve({ response, closeCode })
    })

    ws.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

describe('Network auth enforcement, local 0o700 Unix socket IPC, and cooperative managed guardrails (SEC-09)', () => {
  it('strictly rejects missing or invalid tokens on WebSocket & HTTP network entrypoints with 4001 / 401', async () => {
    const expectedToken = 'ws-secret-bearer-token-for-network-gate'
    const audit = createRecordingAudit()
    const wsServerRes = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token: expectedToken,
      securityAudit: audit.port,
      handler: {
        async onRpcRequest(_conn, req) {
          return { id: req.id, result: { ok: true } }
        }
      }
    })
    expect(wsServerRes.ok).toBe(true)
    if (!wsServerRes.ok) return

    try {
      // 1. Omitted token on WebSocket HELLO MUST fail closed with UNAUTHORIZED + 4001
      const missingTok = await sendHelloOverWs(wsServerRes.value.wsUrl, {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        clientKind: 'frontend',
        capabilities: []
      })
      expect(missingTok.response?.error?.code).toBe('UNAUTHORIZED')
      expect(missingTok.closeCode).toBe(4001)

      // 2. Wrong token on WebSocket HELLO MUST fail closed with UNAUTHORIZED + 4001
      const wrongTok = await sendHelloOverWs(wsServerRes.value.wsUrl, {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        token: 'wrong-network-token',
        clientKind: 'frontend',
        capabilities: []
      })
      expect(wrongTok.response?.error?.code).toBe('UNAUTHORIZED')
      expect(wrongTok.closeCode).toBe(4001)
      expect(
        audit.events.filter((e) => e.action === 'ws.hello' && e.outcome === 'denied').length
      ).toBe(2)

      // 3. HTTP /api/local-image without valid Bearer token MUST return 401
      const httpBase = `http://127.0.0.1:${wsServerRes.value.port}`
      const noHeader = await fetch(`${httpBase}/api/local-image?path=/tmp/x.png`)
      expect(noHeader.status).toBe(401)
      const wrongHeader = await fetch(`${httpBase}/api/local-image?path=/tmp/x.png`, {
        headers: { Authorization: 'Bearer wrong-token' }
      })
      expect(wrongHeader.status).toBe(401)
    } finally {
      await wsServerRes.value.close()
    }
  })

  it('connects over 0o700 local daemon.sock without daemon.token while failing closed on 0o755 or symlink parent dirs', async () => {
    await withManagedEnv({}, async () => {
      const dir = await makeTempDir()
      const runDir = join(dir, 'run')
      await mkdir(runDir, { mode: 0o700, recursive: true })
      const socketPath = join(runDir, 'daemon.sock')

      const capturedConns: Array<{ managedAgent?: boolean; managedSessionId?: string }> = []
      const serverRes = await startUnixTransport({
        socketPath,
        handler: {
          onConnect(conn) {
            capturedConns.push({
              managedAgent: conn.managedAgent,
              managedSessionId: conn.managedSessionId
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
        // 1. Direct tokenless connection succeeds without any daemon.token file on disk
        const plainRes = await connectRpcClient({ harborHome: dir, autoStart: false })
        expect(plainRes.ok).toBe(true)
        if (plainRes.ok) await plainRes.value.close()
        expect(capturedConns[0]).toEqual({
          managedAgent: undefined,
          managedSessionId: undefined
        })

        // 2. Managed session env forwards cooperative managedSessionId & managedAgent without any token
        await withManagedEnv(
          { HARBOR_MANAGED_AGENT: '1', HARBOR_SESSION_ID: 'sess_coop_1', HARBOR_HOME: dir },
          async () => {
            const managedRes = await connectRpcClient({ harborHome: dir, autoStart: false })
            expect(managedRes.ok).toBe(true)
            if (managedRes.ok) await managedRes.value.close()
          }
        )
        expect(capturedConns[1]).toEqual({
          managedAgent: true,
          managedSessionId: 'sess_coop_1'
        })

        // 3. Explicit token option on startUnixTransport remains honored when configured
        const gatedSock = join(runDir, 'gated.sock')
        const gatedServer = await startUnixTransport({
          socketPath: gatedSock,
          token: 'explicit-unix-token',
          handler: {
            async onRpcRequest(_conn, req) {
              return { id: req.id, result: { ok: true } }
            }
          }
        })
        expect(gatedServer.ok).toBe(true)
        if (gatedServer.ok) {
          try {
            const missingUnixTok = await sendHelloOverUnix(gatedSock, {
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: PROTOCOL_VERSION,
              clientKind: 'cli',
              capabilities: []
            })
            expect(missingUnixTok.error?.code).toBe('UNAUTHORIZED')
          } finally {
            await gatedServer.value.close()
          }
        }

        // 4. Symlink parent directory fails closed with UNSAFE_PATH before connecting
        const symlinkRun = join(dir, 'run-link')
        await symlink(runDir, symlinkRun)
        const symlinkRes = await connectRpcClient({
          socketPath: join(symlinkRun, 'daemon.sock'),
          autoStart: false
        })
        expect(symlinkRes.ok).toBe(false)
        if (!symlinkRes.ok) expect(symlinkRes.error.code).toBe('UNSAFE_PATH')

        // 5. Permissive 0o755 parent directory fails closed with UNSAFE_PATH
        await chmod(runDir, 0o755)
        const insecureRes = await connectRpcClient({ harborHome: dir, autoStart: false })
        expect(insecureRes.ok).toBe(false)
        if (!insecureRes.ok) expect(insecureRes.error.code).toBe('UNSAFE_PATH')
      } finally {
        await chmod(runDir, 0o700).catch(() => {})
        await serverRes.value.close()
      }
    })
  })

  it('injects clean HARBOR_SESSION_ID & HARBOR_MANAGED_AGENT=1 across all 4 session creation/resume paths without leaking daemon.token', async () => {
    const dir = await makeTempDir()
    const wsDir = join(dir, 'repo')
    await mkdir(wsDir, { recursive: true })

    const storage = createSqliteStorage(join(dir, 'harbor.db'))
    const eventBus = createEventBus()
    const ptyRuntime = createPtyRuntime()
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
      harborHome: dir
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
      expect(spawn1.env?.HARBOR_SESSION_ID).toBe(s1Res.value.sessionId)
      expect(spawn1.env?.HARBOR_MANAGED_AGENT).toBe('1')
      expect(spawn1.env?.HARBOR_MANAGED_TOKEN).toBeUndefined()

      // Path 2: Hibernate -> Wake/Resume
      const hibRes = await agentSupervisor.hibernate(s1Res.value.sessionId)
      expect(hibRes.ok).toBe(true)
      const wakeRes = await agentSupervisor.sendTurn(s1Res.value.sessionId, 'wake up')
      expect(wakeRes.ok).toBe(true)
      const wakeSpawns = spawnLog.filter(
        (s) => s.sessionId === s1Res.value.sessionId && s.resumeMode === 'resume'
      )
      expect(wakeSpawns.length).toBe(1)
      expect(wakeSpawns[0]!.env?.HARBOR_SESSION_ID).toBe(s1Res.value.sessionId)
      expect(wakeSpawns[0]!.env?.HARBOR_MANAGED_AGENT).toBe('1')
      expect(wakeSpawns[0]!.env?.HARBOR_MANAGED_TOKEN).toBeUndefined()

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
      expect(spawnExt.env?.HARBOR_SESSION_ID).toBe(extRes.value.sessionId)
      expect(spawnExt.env?.HARBOR_MANAGED_AGENT).toBe('1')
      expect(spawnExt.env?.HARBOR_MANAGED_TOKEN).toBeUndefined()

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
      expect(dumped?.tok).toBeUndefined()

      await sessionService.stopSession(createdPtySession.sessionId)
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
    const project = await makeTempDir()
    let registered = false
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
      cwd: project,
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
        get: (id: string) => registered && id === 'ws-1' ? { workspaceId: id, path: project } : undefined,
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

    const createProfile = { id: 'profile', method: RPC_METHOD.BOT_CREATE, params: { name: 'Draft' } }
    for (const variant of [
      { sideOfSessionId: 'main' }, { createdBySessionId: 'parent' }, { management: 'archived' as const }
    ]) {
      sessions.set('restricted', { ...botSession, sessionId: 'restricted', ...variant })
      const result = await dispatcher.handler.onRpcRequest({ ...botConn, managedSessionId: 'restricted' }, createProfile)
      expect(result.error?.code).toBe('UNAUTHORIZED')
    }
    for (const conn of [leafConn, { ...botConn, managedSessionId: undefined }]) {
      expect((await dispatcher.handler.onRpcRequest(conn, createProfile)).error?.code).toBe('UNAUTHORIZED')
    }
    expect((await dispatcher.handler.onRpcRequest(botConn, {
      ...createProfile, params: { name: 'Draft', safetyMode: 'bypass' }
    })).error?.code).toBe('UNAUTHORIZED')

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

      // Parent identity cannot replace a missing project grant.
      const unregistered = await dispatcher.handler.onRpcRequest(botConn, {
        id: 'missing-project', method: RPC_METHOD.AGENT_SEND_TURN,
        params: { sessionId: 'sess_worker_of_a', content: 'no project' }
      })
      expect(unregistered.error?.code).toBe('UNAUTHORIZED')
      expect(sendTurnCalls).toHaveLength(0)

      // Bot A CAN sendTurn to its own delegated Worker in the registered project.
      registered = true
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

describe('Tokenless local daemon.sock across daemon restart, Codex reattach env, and cooperative guardrails', () => {
  it('preserves Codex session env across process-host hot restart, communicates tokenlessly over daemon.sock, and enforces cooperative managed guardrails', async () => {
    await withManagedEnv({}, async () => {
      const { readFile } = await import('node:fs/promises')
      const harborHome = await makeTempDir('hb-handover-sec-home-')
      const workspaceDir = await makeTempDir('hb-handover-sec-ws-')
      const turn1DumpPath = join(harborHome, 'codex-turn1-env.json')
      const turn2DumpPath = join(harborHome, 'codex-turn2-env.json')
      const finishTurn1Flag = join(harborHome, 'finish-turn1.flag')
      const mockCodexBin = join(workspaceDir, 'mock-codex.mjs')
      const threadId = '11111111-2222-3333-4444-555555555555'

      await writeFile(
        mockCodexBin,
        `#!${process.execPath}
import fs from 'node:fs'
const isResume = process.argv.includes('resume')
const dumpPath = isResume ? ${JSON.stringify(turn2DumpPath)} : ${JSON.stringify(turn1DumpPath)}
let prompt = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { prompt += c })
process.stdin.on('end', () => {
  fs.writeFileSync(dumpPath, JSON.stringify({
    argv: process.argv.slice(2),
    sessionId: process.env.HARBOR_SESSION_ID,
    managedAgent: process.env.HARBOR_MANAGED_AGENT,
    harborHome: process.env.HARBOR_HOME,
    path: process.env.PATH,
    prompt
  }))
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(threadId)} }) + '\\n')
  if (isResume) {
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Turn 2 done' } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
    process.exit(0)
    return
  }
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(finishTurn1Flag)})) {
      clearInterval(timer)
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Turn 1 done' } }) + '\\n')
      process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
      process.exit(0)
    }
  }, 25)
})
`,
        { mode: 0o755 }
      )
      await chmod(mockCodexBin, 0o755)

      // 1. Start Daemon A with external process-host
      await installTestAgent(harborHome, 'codex')
      const daemonA = await startHarborDaemon({
        harborHome,
        wsHost: '127.0.0.1',
        wsPort: 0,
        nodeLoopbackOnly: true,
        lanLoopbackOnly: true,
        processHost: 'external'
      })
      activeDaemons.push(daemonA)

      // Local WebSocket endpoint on real daemon MUST still reject missing token
      const wsMissingTok = await sendHelloOverWs(daemonA.metadata.wsUrl, {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        clientKind: 'frontend',
        capabilities: []
      })
      expect(wsMissingTok.response?.error?.code).toBe('UNAUTHORIZED')
      expect(wsMissingTok.closeCode).toBe(4001)

      let codexSessionId = ''
      let leafWorkerSessionId = ''
      // Local CLI connects tokenlessly via harborHome (daemon.sock)
      const clientARes = await connectRpcClient({ harborHome, autoStart: false })
      expect(clientARes.ok).toBe(true)
      if (!clientARes.ok) return
      try {
        const wsRes = await clientARes.value.call<{ workspaceId: string }>(
          RPC_METHOD.WORKSPACE_REGISTER,
          { repoPath: workspaceDir, name: 'handover-sec-ws' }
        )
        expect(wsRes.ok).toBe(true)
        if (!wsRes.ok) return
        const workspaceId = wsRes.value.workspaceId

        const botRes = await clientARes.value.call<{ botId: string }>(RPC_METHOD.BOT_CREATE, {
          name: 'Steward',
          agentKind: 'codex'
        })
        expect(botRes.ok).toBe(true)

        const codexRes = await clientARes.value.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
          workspaceId,
          kind: 'codex',
          commandOverride: mockCodexBin,
          initialPrompt: 'Turn 1 before restart'
        })
        expect(codexRes.ok).toBe(true)
        if (!codexRes.ok) return
        codexSessionId = codexRes.value.sessionId

        if (botRes.ok) {
          const workerRes = await clientARes.value.call<SessionRecord>(RPC_METHOD.AGENT_CREATE, {
            workspaceId,
            kind: 'codex',
            mode: 'pty',
            createdByBotId: botRes.value.botId,
            commandOverride: process.execPath,
            argsOverride: ['-e', 'setInterval(() => {}, 1000)']
          })
          expect(workerRes.ok).toBe(true)
          if (workerRes.ok) leafWorkerSessionId = workerRes.value.sessionId
        }
      } finally {
        await clientARes.value.close()
      }

      const turn1Dump = await vi.waitFor(async () => {
        const parsed = JSON.parse(await readFile(turn1DumpPath, 'utf8')) as {
          sessionId: string
          managedAgent: string
          harborHome: string
          path: string
        }
        expect(parsed.sessionId).toBe(codexSessionId)
        return parsed
      }, { timeout: 5000 })
      expect(turn1Dump.managedAgent).toBe('1')
      expect(turn1Dump.harborHome).toBe(harborHome)
      expect(turn1Dump.path).toContain(join(harborHome, 'bin'))

      // 2. Hot restart Daemon A -> Daemon B
      await daemonA.shutdown()
      activeDaemons.pop()

      const daemonB = await startHarborDaemon({
        harborHome,
        wsHost: '127.0.0.1',
        wsPort: 0,
        nodeLoopbackOnly: true,
        lanLoopbackOnly: true,
        processHost: 'external'
      })
      activeDaemons.push(daemonB)
      expect(daemonB.metadata.bootId).not.toBe(daemonA.metadata.bootId)

      // In-flight managed session communicates tokenlessly on Daemon B AND cooperative guardrails hold:
      // - main session can create plain todo draft stamped with session:<id>
      // - main session cannot self-approve (`agent.approve`) or save platform settings (`settings.save`)
      await withManagedEnv(
        { HARBOR_MANAGED_AGENT: '1', HARBOR_SESSION_ID: codexSessionId, HARBOR_HOME: harborHome },
        async () => {
          const cli = await connectRpcClient({ harborHome, autoStart: false })
          expect(cli.ok).toBe(true)
          if (!cli.ok) return
          try {
            const draft = await cli.value.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
              action: 'create',
              fields: { title: 'Post-restart draft task' }
            })
            expect(draft.ok).toBe(true)
            if (draft.ok) {
              expect(draft.value.status).toBe('todo')
              expect(draft.value.author).toBe(`session:${codexSessionId}`)
            }

            const approveAttempt = await cli.value.call(RPC_METHOD.AGENT_APPROVE, {
              sessionId: codexSessionId,
              requestId: 'req-1',
              decision: 'allow'
            })
            expect(approveAttempt.ok).toBe(false)
            if (!approveAttempt.ok) expect(approveAttempt.error.code).toBe('UNAUTHORIZED')

            const settingsAttempt = await cli.value.call(RPC_METHOD.SETTINGS_SAVE, {
              scope: 'global',
              id: '',
              version: 0,
              values: { safetyMode: 'auto' }
            })
            expect(settingsAttempt.ok).toBe(false)
            if (!settingsAttempt.ok) expect(settingsAttempt.error.code).toBe('UNAUTHORIZED')
          } finally {
            await cli.value.close()
          }
        }
      )

      // Project children have the same draft-only permission as direct project sessions
      expect(leafWorkerSessionId).toBeTruthy()
      await withManagedEnv(
        { HARBOR_MANAGED_AGENT: '1', HARBOR_SESSION_ID: leafWorkerSessionId, HARBOR_HOME: harborHome },
        async () => {
          const leafCli = await connectRpcClient({ harborHome, autoStart: false })
          expect(leafCli.ok).toBe(true)
          if (!leafCli.ok) return
          try {
            const leafCreate = await leafCli.value.call(RPC_METHOD.TASK_CHANGE, {
              action: 'create',
              fields: { title: 'Leaf worker draft attempt' }
            })
            expect(leafCreate).toMatchObject({ ok: true, value: { status: 'todo', author: `session:${leafWorkerSessionId}` } })
          } finally {
            await leafCli.value.close()
          }
        }
      )

      // 3. Finish Turn 1, then send Turn 2 (`codex exec resume`) on Daemon B and verify full buildSessionEnv (`HARBOR_SESSION_ID`, `HARBOR_HOME`, `PATH`) is preserved
      await writeFile(finishTurn1Flag, 'done', 'utf8')
      const clientBRes = await connectRpcClient({ harborHome, autoStart: false })
      expect(clientBRes.ok).toBe(true)
      if (!clientBRes.ok) return
      try {
        await expect
          .poll(
            async () => {
              const s = await clientBRes.value.call<SessionRecord>(RPC_METHOD.SESSION_GET, {
                sessionId: codexSessionId
              })
              return s.ok ? s.value.status : null
            },
            { timeout: 5000 }
          )
          .toBe('idle')

        const turn2Send = await clientBRes.value.call(RPC_METHOD.AGENT_SEND_TURN, {
          sessionId: codexSessionId,
          content: 'Turn 2 after handover'
        })
        expect(turn2Send.ok).toBe(true)

        const turn2Dump = await vi.waitFor(async () => {
          const parsed = JSON.parse(await readFile(turn2DumpPath, 'utf8')) as {
            argv: string[]
            sessionId: string
            managedAgent: string
            harborHome: string
            path: string
          }
          expect(parsed.sessionId).toBe(codexSessionId)
          return parsed
        }, { timeout: 5000 })

        expect(turn2Dump.argv).toContain('resume')
        expect(turn2Dump.argv).toContain(threadId)
        expect(turn2Dump.sessionId).toBe(codexSessionId)
        expect(turn2Dump.managedAgent).toBe('1')
        expect(turn2Dump.harborHome).toBe(harborHome)
        expect(turn2Dump.path).toContain(join(harborHome, 'bin'))
      } finally {
        await clientBRes.value.close()
      }
    })
  })
})
