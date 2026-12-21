import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FRAME_KIND,
  FrameDecoder,
  PROTOCOL_VERSION,
  RPC_METHOD,
  decodeJsonPayload,
  decodePtyDataPayload,
  encodeJsonFrame,
  type RpcResponse,
  type ServerEvent,
  type TerminalSnapshot
} from '../../contracts/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'

const tempDirs: string[] = []
const runningDaemons: HarborDaemonHandle[] = []

afterEach(async () => {
  while (runningDaemons.length > 0) {
    const d = runningDaemons.pop()
    if (d) await d.shutdown()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function createTempHarborHome(): Promise<string> {
  // Keep path short enough for macOS Unix socket sun_path (104 bytes)
  const dir = await mkdtemp(join(tmpdir(), 'hb-e2e-'))
  tempDirs.push(dir)
  return dir
}

describe('harbor end-to-end smoke test (daemon + Unix Socket CLI + WebSocket Frontend)', () => {
  it('runs real PTY + snapshot attach over Unix Socket and streams AgentEvents over WebSocket', async () => {
    const harborHome = await createTempHarborHome()
    const workspaceDir = await createTempHarborHome()

    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0
    })
    runningDaemons.push(daemon)

    // 1. Connect via real CLI Unix Socket client (validates 0o700 dir trust + token auth)
    const connected = await connectRpcClient({
      socketPath: daemon.metadata.socketPath,
      token: daemon.token,
      autoStart: false
    })
    expect(connected.ok).toBe(true)
    if (!connected.ok) return
    const cliClient = connected.value

    try {
      const statusRes = await cliClient.call<{ pid: number; protocolVersion: number }>(
        RPC_METHOD.DAEMON_STATUS
      )
      expect(statusRes.ok).toBe(true)
      if (!statusRes.ok) return
      expect(statusRes.value.pid).toBe(process.pid)
      expect(statusRes.value.protocolVersion).toBe(PROTOCOL_VERSION)

      // 2. Register workspace and create a real interactive PTY terminal
      const wsInfoRes = await cliClient.call<{ workspaceId: string; path: string }>(
        RPC_METHOD.WORKSPACE_REGISTER,
        { repoPath: workspaceDir, name: 'smoke-ws' }
      )
      expect(wsInfoRes.ok).toBe(true)
      if (!wsInfoRes.ok) return
      expect(wsInfoRes.value.path).toBe(workspaceDir)

      const createdRes = await cliClient.call<{
        session: { sessionId: string }
        snapshot: TerminalSnapshot
      }>(RPC_METHOD.TERMINAL_CREATE, {
        workspaceId: wsInfoRes.value.workspaceId,
        cols: 80,
        rows: 24,
        command: '/bin/sh'
      })
      expect(createdRes.ok).toBe(true)
      if (!createdRes.ok) return
      const sessionId = createdRes.value.session.sessionId
      expect(sessionId).toBeTruthy()

      // 3. Attach via Unix Socket and observe live PTY_DATA + snapshot recovery.
      const receivedChunks: string[] = []
      cliClient.onFrame((frame) => {
        if (frame.kind === FRAME_KIND.PTY_DATA) {
          const decoded = decodePtyDataPayload(frame.payload)
          if (decoded.ok && decoded.value.sessionId === sessionId) {
            receivedChunks.push(new TextDecoder().decode(decoded.value.data))
          }
        }
      })

      const attachedRes = await cliClient.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, {
        sessionId,
        cols: 80,
        rows: 24
      })
      expect(attachedRes.ok).toBe(true)

      // Only the shell output contains the joined marker, never the PTY input echo.
      const marker = 'HARBOR_SMOKE_OK_9472'
      expect(cliClient.sendPtyWrite(sessionId, "printf '%s_%s\\n' HARBOR_SMOKE OK_9472\n").ok).toBe(true)
      await expect.poll(() => receivedChunks.join(''), { timeout: 5000 }).toContain(marker)

      // Re-attach to verify headless VT snapshot preserves output
      const reattachedRes = await cliClient.call<TerminalSnapshot>(RPC_METHOD.TERMINAL_ATTACH, {
        sessionId,
        cols: 80,
        rows: 24
      })
      expect(reattachedRes.ok).toBe(true)
      if (!reattachedRes.ok) return
      expect(reattachedRes.value.snapshotAnsi).toContain(marker)

      // 4. Connect via native WebSocket (same API as Frontend transport), authenticate, subscribe & verify AgentEvent push
      const ws = new WebSocket(daemon.metadata.wsUrl)
      ws.binaryType = 'arraybuffer'
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true })
        ws.addEventListener('error', (e) => reject(e), { once: true })
      })

      const decoder = new FrameDecoder()
      const wsEvents: ServerEvent[] = []
      const rpcWaiters = new Map<string, (res: RpcResponse) => void>()

      ws.addEventListener('message', (evt) => {
        if (!(evt.data instanceof ArrayBuffer)) return
        const frames = decoder.push(new Uint8Array(evt.data))
        if (!frames.ok) return
        for (const f of frames.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
            const parsed = decodeJsonPayload<RpcResponse>(f.payload)
            if (parsed.ok) {
              const waiter = rpcWaiters.get(parsed.value.id)
              if (waiter) {
                rpcWaiters.delete(parsed.value.id)
                waiter(parsed.value)
              }
            }
          } else if (f.kind === FRAME_KIND.CTRL_EVENT) {
            const parsed = decodeJsonPayload<ServerEvent>(f.payload)
            if (parsed.ok) wsEvents.push(parsed.value)
          }
        }
      })

      const wsRpc = (id: string, method: string, params?: unknown): Promise<RpcResponse> =>
        new Promise((resolve) => {
          rpcWaiters.set(id, resolve)
          const frame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params })
          if (!frame.ok) throw new Error(frame.error.message)
          ws.send(frame.value)
        })

      const helloRes = await wsRpc('ws-hello', RPC_METHOD.HELLO, {
        compatTag: 'harbor.compat.v1',
        protocolVersion: PROTOCOL_VERSION,
        token: daemon.token,
        clientKind: 'frontend',
        capabilities: ['binary-frames', 'agent-events-v1', 'chat-attachments']
      })
      expect(helloRes.error).toBeUndefined()
      expect(helloRes.result).toMatchObject({ chatAttachments: true })
      const terminal = await wsRpc('ws-terminal', RPC_METHOD.SESSION_GET, { sessionId })
      expect(terminal.result).toMatchObject({ attachmentCapabilities: { images: false, files: false } })

      const subRes = await wsRpc('ws-sub', RPC_METHOD.AGENT_SUBSCRIBE, { sessionId: 'all' })
      expect(subRes.error).toBeUndefined()

      // Ingest a Claude PermissionRequest hook over CLI socket -> must fan out as AgentEvent over WebSocket!
      const hook = await cliClient.call(RPC_METHOD.AGENT_HOOK, {
        sessionId,
        agentKind: 'claude',
        hookName: 'PermissionRequest',
        payload: {
          request_id: 'req-e2e-1',
          tool_name: 'Bash',
          tool_input: { command: 'ls -la' }
        }
      })

      expect(hook.ok).toBe(true)
      await expect.poll(() => wsEvents.find(e =>
        e.kind === 'agent' && e.payload.event.type === 'approval.requested'
      ), { timeout: 3000 }).toMatchObject({
        payload: { sessionId, event: { requestId: 'req-e2e-1' } }
      })

      ws.close()
      const workspaceId = wsInfoRes.value.workspaceId
      const removed = await cliClient.call(RPC_METHOD.WORKSPACE_REMOVE, { workspaceId })
      expect(removed.ok).toBe(true)
      await access(workspaceDir)
      expect(await cliClient.call(RPC_METHOD.WORKSPACE_LIST)).toMatchObject({ ok: true, value: [] })
      const sessions = await cliClient.call(RPC_METHOD.SESSION_LIST, { workspaceId })
      expect(sessions).toMatchObject({
        ok: true, value: expect.arrayContaining([expect.objectContaining({ sessionId, status: 'exited' })])
      })
    } finally {
      await cliClient.close()
    }
  })

  it('rejects WebSocket handshake with invalid bearer token', async () => {
    const harborHome = await createTempHarborHome()
    const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0 })
    runningDaemons.push(daemon)

    const ws = new WebSocket(daemon.metadata.wsUrl)
    ws.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', (e) => reject(e), { once: true })
    })

    const decoder = new FrameDecoder()
    const reply = await new Promise<RpcResponse>((resolve) => {
      ws.addEventListener('message', (evt) => {
        if (!(evt.data instanceof ArrayBuffer)) return
        const frames = decoder.push(new Uint8Array(evt.data))
        if (!frames.ok) return
        for (const f of frames.value) {
          if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
            const parsed = decodeJsonPayload<RpcResponse>(f.payload)
            if (parsed.ok) resolve(parsed.value)
          }
        }
      })
      const badHello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'bad-1',
        method: RPC_METHOD.HELLO,
        params: {
          compatTag: 'harbor.compat.v1',
          protocolVersion: PROTOCOL_VERSION,
          token: 'wrong-token-value',
          clientKind: 'frontend',
          capabilities: []
        }
      })
      if (badHello.ok) ws.send(badHello.value)
    })

    expect(reply.error?.code).toBe('UNAUTHORIZED')
    ws.close()
  })
})
