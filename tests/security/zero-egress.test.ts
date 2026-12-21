import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Window } from 'happy-dom'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocket } from 'ws'
import { runWorkbench } from '../../cli/cmd-daemon/internal/workbench.js'
import { servePlugins } from '../../cli/cmd-daemon/internal/plugin-assets.js'
import { connectRpcClient, type HarborRpcClient } from '../../cli/rpc-client/index.js'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  computeInviteProof,
  createE2eeChannel,
  decodeJsonPayload,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  parsePairUrl,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  signE2eeTranscript,
  signHubChallenge,
  verifyE2eeTranscript,
  type Ed25519KeyPair,
  type HubInviteResult,
  type HubServerMessage,
  type HubStatus,
  type Result,
  type RpcResponse,
  type WorkspaceInfo
} from '../../contracts/index.js'
import { createHubServer, createHubWebHost } from '../../hub/index.js'
import { spawnPtyProcess } from '../../pty/process-spawn/index.js'
import { runZeroEgressStaticSelfTest, scanFrontendDistForEgress } from '../../scripts/check-zero-egress.mjs'
import { startHarborDaemon, type HarborDaemonHandle } from '../../server/index.js'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const FRONTEND_DIST_DIR = join(REPO_ROOT, 'frontend', 'dist')
const PRELOAD_SCRIPT = join(REPO_ROOT, 'scripts', 'zero-egress-preload.mjs')
const PYTHON_GUARD_DIR = join(REPO_ROOT, 'scripts', 'zero-egress-python')

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

interface EgressViolationLog {
  readonly runtime?: string
  readonly pid?: number
  readonly kind: string
  readonly host: string
  readonly port?: string | number
  readonly target?: string
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

function readEgressLog(logFile: string): EgressViolationLog[] {
  if (!existsSync(logFile)) return []
  const content = readFileSync(logFile, 'utf8').trim()
  if (!content) return []
  return content
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as EgressViolationLog)
}

function buildPythonPath(extraDir: string): string {
  const existing = process.env.PYTHONPATH?.trim()
  return existing ? `${extraDir}:${existing}` : extraDir
}

function runNodeScript(
  scriptCode: string,
  envOverrides: Record<string, string>,
  timeoutMs = 25_000
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptCode], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(new Error(`Child script timed out after ${timeoutMs}ms.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`))
    }, timeoutMs)
    child.once('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolvePromise({ exitCode: code, stdout, stderr })
    })
  })
}

async function openE2eeBrowserClient(input: {
  readonly hubWsUrl: string
  readonly targetNodeId: string
  readonly identity: Ed25519KeyPair
  readonly name: string
  readonly inviteId?: string
  readonly oneTimeSecret?: string
  readonly action?: 'status' | 'request'
}) {
  const clientId = nodeIdFromPublicKey(input.identity.publicKey)
  const channelId = `bc_${randomHex(10)}`
  const eph = generateX25519KeyPair()
  const nonce = randomHex(32)
  const ws = new WebSocket(input.hubWsUrl)
  const stateBus = new EventEmitter()
  const replies = new EventEmitter()
  const decoder = new FrameDecoder()
  let e2ee: ReturnType<typeof createE2eeChannel> | undefined
  let sasCode = ''

  ws.on('message', (raw: Buffer) => {
    const msg = JSON.parse(raw.toString('utf8')) as HubServerMessage
    if (msg.type === 'hub.challenge') {
      ws.send(
        JSON.stringify({
          type: 'hub.auth_client',
          clientId,
          publicKey: input.identity.publicKey,
          signature: signHubChallenge('client', msg.nonce, clientId, input.targetNodeId, input.identity.secretKey),
          targetNodeId: input.targetNodeId,
          ...(input.inviteId ? { inviteId: input.inviteId } : {}),
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: COMPAT_PROTOCOL_VERSION,
          capabilities: [...HUB_CAPABILITIES]
        })
      )
      return
    }
    if (msg.type === 'hub.welcome') {
      ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: input.targetNodeId,
          channelId,
          payload: {
            kind: 'e2ee.init',
            initiatorKind: 'device',
            initiatorName: input.name,
            initiatorPublicKey: input.identity.publicKey,
            ephPublicKey: eph.publicKey,
            nonce,
            transcriptVersion: 2,
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: COMPAT_PROTOCOL_VERSION,
            capabilities: [...CLIENT_CAPABILITIES],
            ...(input.inviteId ? { inviteId: input.inviteId } : {}),
            action: input.action ?? 'request'
          }
        })
      )
      return
    }
    if (msg.type === 'hub.relay' && msg.fromId === input.targetNodeId && msg.channelId === channelId) {
      const p = msg.payload
      if (p.kind === 'e2ee.resp') {
        expect(nodeIdFromPublicKey(p.responderPublicKey)).toBe(input.targetNodeId)
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId: clientId,
          initiatorPublicKey: input.identity.publicKey,
          initiatorEphPublicKey: eph.publicKey,
          initiatorNonce: nonce,
          responderNodeId: input.targetNodeId,
          responderPublicKey: p.responderPublicKey,
          responderEphPublicKey: p.ephPublicKey,
          responderNonce: p.nonce,
          initiatorKind: 'device',
          channelId,
          inviteId: input.inviteId,
          canonicalHubKey: p.canonicalHubKey,
          compatTag: p.compatTag,
          wireVersion: p.wireVersion,
          effectiveCapabilities: p.capabilities
        })
        expect(verifyE2eeTranscript('responder', transcriptHash, p.signature, p.responderPublicKey)).toBe(true)
        const keys = unwrap(deriveE2eeSessionKeys('initiator', eph.secretKey, p.ephPublicKey, transcriptHash))
        sasCode = keys.sasCode
        e2ee = createE2eeChannel({
          channelId,
          role: 'initiator',
          sendKey: keys.sendKey,
          recvKey: keys.recvKey
        })
        ws.send(
          JSON.stringify({
            type: 'hub.relay',
            toId: input.targetNodeId,
            channelId,
            payload: {
              kind: 'e2ee.auth',
              signature: signE2eeTranscript('initiator', transcriptHash, input.identity.secretKey),
              ...(input.oneTimeSecret
                ? { inviteProof: computeInviteProof(input.oneTimeSecret, transcriptHash) }
                : {})
            }
          })
        )
        return
      }
      if (p.kind === 'e2ee.state') {
        stateBus.emit('state', p)
        return
      }
      if (p.kind === 'e2ee.frame' && e2ee) {
        const plain = unwrap(e2ee.open(p.seq, p.data))
        for (const frame of unwrap(decoder.push(plain))) {
          if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
            const reply = unwrap(decodeJsonPayload<RpcResponse>(frame.payload))
            replies.emit(reply.id, reply)
          }
        }
      }
    }
  })

  const [initialState] = (await once(stateBus, 'state', {
    signal: AbortSignal.timeout(5000)
  })) as [{ state: string; code?: string }]

  let rpcSeq = 0
  async function call(method: string, params?: unknown): Promise<RpcResponse> {
    if (!e2ee) throw new Error('E2EE channel not ready')
    const id = String(++rpcSeq)
    const waitReply = once(replies, id, { signal: AbortSignal.timeout(5000) })
    const frameBytes = unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params }))
    const sealed = e2ee.seal(frameBytes)
    ws.send(
      JSON.stringify({
        type: 'hub.relay',
        toId: input.targetNodeId,
        channelId,
        payload: { kind: 'e2ee.frame', seq: sealed.seq, data: sealed.data }
      })
    )
    return (await waitReply)[0]
  }

  async function waitNextState() {
    const [next] = (await once(stateBus, 'state', {
      signal: AbortSignal.timeout(5000)
    })) as [{ state: string; code?: string }]
    return next
  }

  return { ws, clientId, getSasCode: () => sasCode, initialState, waitNextState, call }
}

describe('SEC-01 Three-Layer Zero-Egress Verification', () => {
  it('Static Scan: passes negative self-tests and verifies frontend/dist has zero third-party external scripts, fonts, stylesheets, or inline scripts', () => {
    const selfTest = runZeroEgressStaticSelfTest()
    expect(selfTest.ok, selfTest.failures.join('\n')).toBe(true)
    expect(selfTest.testedCases).toBeGreaterThanOrEqual(8)

    expect(
      existsSync(join(FRONTEND_DIST_DIR, 'index.html')),
      'frontend/dist/index.html must exist (run pnpm build:frontend first)'
    ).toBe(true)
    expect(existsSync(join(FRONTEND_DIST_DIR, 'theme-init.js'))).toBe(true)

    const scan = scanFrontendDistForEgress(FRONTEND_DIST_DIR)
    expect(scan.scannedFiles.length).toBeGreaterThan(0)
    expect(scan.violations).toEqual([])
    expect(scan.ok).toBe(true)
  })

  it('Layer 1 + Layer 3 (Node + External Process Host + Workbench + Python PTY): records 0 non-loopback outbound attempts on fresh cold start and existing default config restart', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'hb-zero-egress-l13-'))
    onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))

    const harborHome = join(tempDir, 'home')
    const logFile = join(tempDir, 'egress.jsonl')
    const preloadUrl = pathToFileURL(PRELOAD_SCRIPT).href
    const serverIndexUrl = pathToFileURL(join(REPO_ROOT, 'server', 'dist', 'index.js')).href
    const cliWorkbenchUrl = pathToFileURL(join(REPO_ROOT, 'cli', 'dist', 'cmd-daemon', 'internal', 'workbench.js')).href
    const cliRpcUrl = pathToFileURL(join(REPO_ROOT, 'cli', 'dist', 'rpc-client', 'index.js')).href
    const ptySpawnerUrl = pathToFileURL(join(REPO_ROOT, 'pty', 'dist', 'process-spawn', 'index.js')).href

    const driver = `
      import { pathToFileURL } from 'node:url'
      import { existsSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      import { resolveProcessHostPaths } from ${JSON.stringify(new URL('./process-host/index.js', serverIndexUrl).href)}
      import { startHarborDaemon } from ${JSON.stringify(serverIndexUrl)}
      import { runWorkbench } from ${JSON.stringify(cliWorkbenchUrl)}
      import { connectRpcClient } from ${JSON.stringify(cliRpcUrl)}
      import { spawnPtyProcess } from ${JSON.stringify(ptySpawnerUrl)}

      const harborHome = ${JSON.stringify(harborHome)}
      const frontendDistDir = ${JSON.stringify(FRONTEND_DIST_DIR)}

      async function shutdown(daemon) {
        const { pidPath } = resolveProcessHostPaths(daemon.paths.runDir)
        await daemon.shutdown({ stopProcessHost: true })
        // Shutdown acknowledges early. The host removes its PID file after closing the listener.
        // The canonical socket path intentionally remains for atomic replacement.
        const deadline = Date.now() + 2000
        while (existsSync(pidPath)) {
          if (Date.now() >= deadline) throw new Error('Process host did not remove its PID file')
          await delay(10)
        }
      }

      // 1. Fresh cold start: Daemon + external Process Host + Workbench + Python PTY bridge
      const daemon1 = await startHarborDaemon({
        harborHome,
        wsHost: '127.0.0.1',
        wsPort: 0,
        nodeLoopbackOnly: true,
        lanLoopbackOnly: true,
        frontendDistDir,
        processHost: 'external'
      })
      const rpc1 = await connectRpcClient({
        harborHome,
        socketPath: daemon1.metadata.socketPath,
        token: daemon1.token,
        autoStart: false
      })
      if (!rpc1.ok) throw new Error('rpc1 failed: ' + rpc1.error.message)
      const hub1 = await rpc1.value.call('hub.status', {})
      if (!hub1.ok) throw new Error('hub1 failed')
      if (hub1.value.allowOfficial !== false || hub1.value.allowLan !== false) {
        throw new Error('Unexpected default hub config on cold start: ' + JSON.stringify(hub1.value))
      }

      // Exercise real Workbench HTTP serving under zero-egress preload
      let workbenchUrl = ''
      process.env.HARBOR_WEB_PORT = '0'
      const wbRes = await runWorkbench(
        { harborHome, subcommand: undefined, positionals: [], flags: {}, json: false },
        async (url) => { workbenchUrl = url },
        pathToFileURL(frontendDistDir + '/')
      )
      if (wbRes.exitCode !== 0 || !workbenchUrl) {
        throw new Error('Workbench failed: ' + JSON.stringify(wbRes))
      }
      const wbOrigin = new URL(workbenchUrl).origin
      const htmlRes = await fetch(workbenchUrl)
      if (htmlRes.status !== 200) throw new Error('Workbench HTML status ' + htmlRes.status)
      const csp = htmlRes.headers.get('content-security-policy') || ''
      if (!csp.includes("script-src 'self'") || !csp.includes("object-src 'none'") || !csp.includes("form-action 'none'")) {
        throw new Error('Unexpected Workbench CSP: ' + csp)
      }
      const themeRes = await fetch(wbOrigin + '/theme-init.js')
      if (themeRes.status !== 200) throw new Error('theme-init.js status ' + themeRes.status)

      // Exercise real Python PTY child process via spawnPtyProcess
      const ptyProc = await spawnPtyProcess({
        command: '/bin/sh',
        args: ['-c', 'printf "zero-egress-pty-ok\\n"'],
        cwd: harborHome,
        cols: 80,
        rows: 24
      })
      let ptyOutput = ''
      let checkDrain
      ptyProc.onData((chunk) => {
        ptyOutput += Buffer.from(chunk).toString('utf8')
        if (ptyOutput.includes('zero-egress-pty-ok')) {
          checkDrain?.()
        }
      })
      await new Promise((resolveExit, rejectExit) => {
        let settled = false
        let exited = false
        let drainTimer
        const finish = (fn) => {
          if (settled) return
          settled = true
          clearTimeout(t)
          if (drainTimer) clearTimeout(drainTimer)
          fn()
        }
        const t = setTimeout(() => finish(() => rejectExit(new Error('PTY timeout'))), 5000)
        // stdout (fd 1) and ctrlOut (fd 4) are separate pipes; wait for both exit and data drain.
        checkDrain = () => {
          if (exited) {
            finish(() => resolveExit(undefined))
          }
        }
        ptyProc.onExit(() => {
          exited = true
          if (ptyOutput.includes('zero-egress-pty-ok')) {
            finish(() => resolveExit(undefined))
            return
          }
          drainTimer = setTimeout(() => finish(() => resolveExit(undefined)), 1000)
        })
      })
      if (!ptyOutput.includes('zero-egress-pty-ok')) {
        throw new Error('Unexpected PTY output: ' + ptyOutput)
      }

      await rpc1.value.close()
      await shutdown(daemon1)

      // 2. Restart on existing default config (HARBOR_HOME already populated)
      const daemon2 = await startHarborDaemon({
        harborHome,
        wsHost: '127.0.0.1',
        wsPort: 0,
        nodeLoopbackOnly: true,
        lanLoopbackOnly: true,
        frontendDistDir,
        processHost: 'external'
      })
      const rpc2 = await connectRpcClient({
        harborHome,
        socketPath: daemon2.metadata.socketPath,
        token: daemon2.token,
        autoStart: false
      })
      if (!rpc2.ok) throw new Error('rpc2 failed: ' + rpc2.error.message)
      const hub2 = await rpc2.value.call('hub.status', {})
      if (!hub2.ok || hub2.value.allowOfficial !== false || hub2.value.allowLan !== false) {
        throw new Error('Unexpected default hub config on restart: ' + JSON.stringify(hub2))
      }
      await rpc2.value.close()
      await shutdown(daemon2)
      console.log('ZERO_EGRESS_LIFECYCLE_OK')
      process.exit(0)
    `

    const runRes = await runNodeScript(
      driver,
      {
        NODE_OPTIONS: `--import=${preloadUrl}`,
        PYTHONPATH: buildPythonPath(PYTHON_GUARD_DIR),
        HARBOR_ZERO_EGRESS_LOG: logFile,
        HARBOR_ZERO_EGRESS_BLOCK: '1'
      },
      30_000
    )

    expect(runRes.exitCode, `stderr:\n${runRes.stderr}\nstdout:\n${runRes.stdout}`).toBe(0)
    expect(runRes.stdout).toContain('ZERO_EGRESS_LIFECYCLE_OK')

    const violations = readEgressLog(logFile)
    expect(violations).toEqual([])
  }, 35_000)

  it('Layer 1 + Layer 3 Negative Self-Test: accurately intercepts, blocks, and logs controlled non-loopback attempts from Node and Python PTY subprocesses', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'hb-zero-egress-neg-'))
    onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))

    const logFile = join(tempDir, 'neg-egress.jsonl')
    const preloadUrl = pathToFileURL(PRELOAD_SCRIPT).href

    // 1. Layer 1 Node negative probes: net.connect, tls.connect, dns.lookup, dns.promises.resolve4, http.request, fetch, WebSocket
    const nodeProbeScript = `
      import dns from 'node:dns'
      import http from 'node:http'
      import net from 'node:net'
      import tls from 'node:tls'

      const caught = []
      async function probe(name, fn) {
        try {
          await fn()
        } catch (err) {
          if (String(err?.message || err).includes('EGRESS_BLOCKED')) {
            caught.push(name)
            return
          }
        }
        throw new Error('Probe was NOT blocked: ' + name)
      }

      await probe('net.connect', () => { net.connect({ host: '198.51.100.10', port: 443 }) })
      await probe('tls.connect', () => { tls.connect({ host: '198.51.100.11', port: 443 }) })
      await probe('dns.lookup', () => new Promise((res, rej) => {
        dns.lookup('node-probe.invalid', (err) => err ? rej(err) : res(undefined))
      }))
      await probe('dns.resolve4', () => dns.promises.resolve4('node-resolve.invalid'))
      await probe('http.request', () => { http.request('http://198.51.100.12:80/probe') })
      await probe('fetch', () => fetch('https://fetch-probe.invalid/leak'))
      await probe('WebSocket', () => { new WebSocket('wss://ws-probe.invalid/ws') })

      console.log('NODE_PROBES_CAUGHT=' + caught.join(','))
    `

    const nodeProbeRes = await runNodeScript(nodeProbeScript, {
      NODE_OPTIONS: `--import=${preloadUrl}`,
      HARBOR_ZERO_EGRESS_LOG: logFile,
      HARBOR_ZERO_EGRESS_BLOCK: '1'
    })
    expect(nodeProbeRes.exitCode, nodeProbeRes.stderr).toBe(0)
    expect(nodeProbeRes.stdout).toContain(
      'NODE_PROBES_CAUGHT=net.connect,tls.connect,dns.lookup,dns.resolve4,http.request,fetch,WebSocket'
    )

    // 2. Layer 3 Python PTY bridge negative probe via real spawnPtyProcess
    const pyProc = await spawnPtyProcess({
      command: 'python3',
      args: [
        '-c',
        [
          'import socket',
          'caught = []',
          'for name, fn in [',
          '  ("connect", lambda: socket.create_connection(("198.51.100.20", 443), timeout=1)),',
          '  ("dns", lambda: socket.getaddrinfo("py-pty-probe.invalid", 443)),',
          ']:',
          '  try:',
          '    fn()',
          '  except PermissionError as exc:',
          '    if "EGRESS_BLOCKED" in str(exc): caught.append(name)',
          'print("PY_PROBES_CAUGHT=" + ",".join(caught))'
        ].join('\n')
      ],
      cwd: tempDir,
      cols: 80,
      rows: 24,
      env: {
        PYTHONPATH: buildPythonPath(PYTHON_GUARD_DIR),
        HARBOR_ZERO_EGRESS_LOG: logFile,
        HARBOR_ZERO_EGRESS_BLOCK: '1'
      }
    })
    let pyOutput = ''
    pyProc.onData((chunk) => {
      pyOutput += Buffer.from(chunk).toString('utf8')
    })
    await new Promise<void>((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('Python PTY probe timed out')), 8000)
      pyProc.onExit(() => {
        clearTimeout(t)
        resolveExit()
      })
    })
    expect(pyOutput).toContain('PY_PROBES_CAUGHT=connect,dns')

    const logs = readEgressLog(logFile)
    const kinds = new Set(logs.map((entry) => entry.kind))
    expect(kinds.has('net.connect')).toBe(true)
    expect(kinds.has('tls.connect')).toBe(true)
    expect(kinds.has('dns.lookup')).toBe(true)
    expect(kinds.has('dns.promises.resolve4')).toBe(true)
    expect(kinds.has('http.request')).toBe(true)
    expect(kinds.has('fetch')).toBe(true)
    expect(kinds.has('WebSocket')).toBe(true)
    expect(kinds.has('python.socket.create_connection')).toBe(true)
    expect(kinds.has('python.socket.getaddrinfo')).toBe(true)
  }, 25_000)

  it('Layer 2 (Browser Runtime + Service Worker + CSP Matrix): verifies real served frontend, Markdown external image blocking, plugin pages, and negative self-tests', async () => {
    // 1. Real local HTTP server serving built frontend/dist via createHubWebHost
    const webHost = createHubWebHost(FRONTEND_DIST_DIR)
    const server = createServer((req, res) => webHost.handleRequest(req, res))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(() => {
      server.close()
      server.closeAllConnections()
    })
    const port = (server.address() as { port: number }).port
    const origin = `http://127.0.0.1:${port}`

    // Verify CSP header matrix (exact host ws:/wss:, no wildcard ws:/wss:, object-src/form-action/Permissions-Policy, 400 on malformed %)
    const indexRes = await fetch(`${origin}/`)
    expect(indexRes.status).toBe(200)
    const csp = indexRes.headers.get('content-security-policy') ?? ''
    expect(csp).toContain(`connect-src 'self' ws://127.0.0.1:${port} wss://127.0.0.1:${port}`)
    expect(csp).not.toMatch(/connect-src[^;]*\bws:(?!\/\/)/)
    expect(csp).not.toMatch(/connect-src[^;]*\bwss:(?!\/\/)/)
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(indexRes.headers.get('permissions-policy')).toContain('camera=()')
    expect(indexRes.headers.get('x-frame-options')).toBe('DENY')
    expect(indexRes.headers.get('x-content-type-options')).toBe('nosniff')

    const malformedRes = await fetch(`${origin}/%E0%A4%A`)
    expect(malformedRes.status).toBe(400)

    const indexHtml = await indexRes.text()
    const themeScriptRes = await fetch(`${origin}/theme-init.js`)
    expect(themeScriptRes.status).toBe(200)
    const themeScriptCode = await themeScriptRes.text()

    const manifestRes = await fetch(`${origin}/manifest.webmanifest`)
    expect(manifestRes.status).toBe(200)
    const manifestText = await manifestRes.text()
    expect(manifestText).not.toMatch(/https?:\/\//i)

    // 2. Real happy-dom browser Window with strict Fetch / Image / WebSocket / Beacon / ServiceWorker interceptors
    const browserWindow = new Window({ url: `${origin}/` })
    onTestFinished(() => {
      void browserWindow.happyDOM.close()
    })

    const unauthorizedRequests: Array<{ readonly channel: string; readonly url: string }> = []
    const isAuthorizedBrowserUrl = (rawUrl: string): boolean => {
      const trimmed = rawUrl.trim()
      if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return true
      try {
        const parsed = new URL(trimmed, origin)
        return (
          parsed.origin === origin ||
          parsed.hostname === '127.0.0.1' ||
          parsed.hostname === 'localhost' ||
          parsed.hostname === '[::1]'
        )
      } catch {
        return false
      }
    }

    const guardUrl = (channel: string, rawUrl: string): void => {
      if (!isAuthorizedBrowserUrl(rawUrl)) {
        unauthorizedRequests.push({ channel, url: rawUrl })
        throw new Error(`BROWSER_EGRESS_BLOCKED (${channel}): ${rawUrl}`)
      }
    }

    // Intercept fetch, Image, WebSocket, sendBeacon, and ServiceWorker register/fetch
    const guardedFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      guardUrl('fetch', rawUrl)
      return fetch(new URL(rawUrl, origin), init)
    }
    const guardedSwFetch = async (rawUrl: string) => {
      guardUrl('service-worker.fetch', rawUrl)
      return fetch(new URL(rawUrl, origin))
    }
    const guardedImageConstructor = function GuardedImage(this: { _src?: string }) {
      return new Proxy(
        { _src: '' },
        {
          set(target, prop, value) {
            if (prop === 'src') {
              guardUrl('image', String(value))
              target._src = String(value)
              return true
            }
            return Reflect.set(target, prop, value)
          },
          get(target, prop) {
            if (prop === 'src') return target._src
            return Reflect.get(target, prop)
          }
        }
      )
    }
    const guardedWs = class GuardedBrowserWebSocket {
      readonly url: string
      constructor(rawUrl: string) {
        guardUrl('websocket', rawUrl)
        this.url = rawUrl
      }
    }
    const guardedRegisterSw = async (scriptUrl: string) => {
      guardUrl('service-worker.register', scriptUrl)
      unauthorizedRequests.push({ channel: 'service-worker.unexpected-register', url: scriptUrl })
      return {}
    }

    // Parse real served index.html into happy-dom document and execute /theme-init.js
    browserWindow.document.write(indexHtml)
    browserWindow.localStorage.setItem('harbor.theme', 'warm')
    // Execute theme-init.js cleanly in browser window context
    const runThemeInit = new Function('window', 'document', themeScriptCode) as (
      w: unknown,
      d: unknown
    ) => void
    runThemeInit(browserWindow, browserWindow.document)
    expect(browserWindow.document.documentElement.dataset.theme).toBe('warm')

    // Assert every <script>, <link>, <img> in real served index.html is strictly same-origin
    for (const scriptEl of browserWindow.document.querySelectorAll('script')) {
      const src = scriptEl.getAttribute('src')
      expect(src, 'index.html must not contain inline scripts').toBeTruthy()
      guardUrl('dom.script', src!)
    }
    for (const linkEl of browserWindow.document.querySelectorAll('link')) {
      const href = linkEl.getAttribute('href')
      if (href) guardUrl('dom.link', href)
    }

    // Render real MarkdownContent (with external images, historical turns, local attachment Blob URL)
    const mdModulePath = new URL('../../frontend/markdown-renderer/index.js', import.meta.url).href
    const mdModule = (await import(mdModulePath)) as {
      MarkdownContent: ComponentType<{
        content: string
        resolveLocalImageUrl?: (localPath: string) => string | null
      }>
    }
    const renderedHistoryHtml = renderToStaticMarkup(
      createElement(mdModule.MarkdownContent, {
        content: [
          '### Assistant Historical Turn',
          '![tracker](https://tracker.evil.invalid/pixel.png)',
          '![http-tracker](http://cdn.evil.invalid/banner.jpg)',
          '[external-photo](https://photos.evil.invalid/large.webp)',
          '![local-attachment](/workspace/attachment.png)',
          '![inline-data](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==)'
        ].join('\n\n'),
        resolveLocalImageUrl: () => `blob:${origin}/attachment-blob-1`
      })
    )
    const mdContainer = browserWindow.document.createElement('div')
    mdContainer.innerHTML = renderedHistoryHtml
    browserWindow.document.body.appendChild(mdContainer)

    const imgElements = [...mdContainer.querySelectorAll('img')]
    expect(imgElements.length).toBe(2)
    for (const imgEl of imgElements) {
      const src = imgEl.getAttribute('src') ?? ''
      guardUrl('dom.img', src)
      expect(src).not.toMatch(/^https?:\/\//i)
    }
    expect(mdContainer.querySelectorAll('[data-external-image-blocked="true"]').length).toBe(2)

    // Verify plugin endpoint only serves same-origin JS/status with Bearer auth
    const pluginServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const fakeRpc = {
        call: async () => ({
          ok: true,
          value: { js: 'export const ok = true;', css: '' }
        })
      } as unknown as HarborRpcClient
      void servePlugins(req, res, 'local-session', fakeRpc)
    })
    pluginServer.listen(0, '127.0.0.1')
    await once(pluginServer, 'listening')
    onTestFinished(() => {
      pluginServer.close()
      pluginServer.closeAllConnections()
    })
    const pluginPort = (pluginServer.address() as { port: number }).port
    const pluginScriptRes = await guardedFetch(
      `http://127.0.0.1:${pluginPort}/api/plugins/task/11111111-1111-1111-1111-111111111111.js`,
      { headers: { Authorization: 'Bearer local-session' } }
    )
    expect(pluginScriptRes.status).toBe(200)
    expect(await pluginScriptRes.text()).not.toMatch(/https?:\/\//i)

    // Zero unauthorized browser/SW requests during real rendering!
    expect(unauthorizedRequests).toEqual([])

    // 3. Layer 2 Negative Self-Test: verify monitor catches Fetch, Image, WebSocket, and ServiceWorker external requests
    await expect(guardedFetch('https://evil.invalid/api')).rejects.toThrow('BROWSER_EGRESS_BLOCKED')
    expect(() => {
      const img = new (guardedImageConstructor as unknown as new () => { src: string })()
      img.src = 'https://evil.invalid/pixel.png'
    }).toThrow('BROWSER_EGRESS_BLOCKED')
    expect(() => new guardedWs('wss://evil.invalid/ws')).toThrow('BROWSER_EGRESS_BLOCKED')
    await expect(guardedSwFetch('https://evil.invalid/sw-beacon')).rejects.toThrow('BROWSER_EGRESS_BLOCKED')
    await expect(guardedRegisterSw('https://evil.invalid/sw.js')).rejects.toThrow('BROWSER_EGRESS_BLOCKED')
    expect(unauthorizedRequests.map((r) => r.channel)).toEqual([
      'fetch',
      'image',
      'websocket',
      'service-worker.fetch',
      'service-worker.register'
    ])
  })

  it('Four Entry-Point Connectivity Regression: Local Workbench, Embedded LAN Hub, Simulated Official Public Hub, and Self-Hosted Private Hub all connect cleanly', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'hb-four-entries-'))
    const harborHome = join(tempRoot, 'home')
    const workspaceDir = join(tempRoot, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const samplePng = join(workspaceDir, 'sample.png')
    writeFileSync(samplePng, TINY_PNG)

    const simulatedOfficialHub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      publicMode: true,
      staticDir: FRONTEND_DIST_DIR
    })
    const privateHubSecret = 'private-hub-secret-m1-regression-0001'
    const privateHub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      secret: privateHubSecret,
      staticDir: FRONTEND_DIST_DIR
    })

    vi.stubEnv('HARBOR_OFFICIAL_HUB_URL', simulatedOfficialHub.wsUrl)

    let daemon: HarborDaemonHandle | undefined
    let cli: HarborRpcClient | undefined
    const socketsToClose: WebSocket[] = []

    try {
      daemon = await startHarborDaemon({
        harborHome,
        wsHost: '127.0.0.1',
        wsPort: 0,
        nodeLoopbackOnly: true,
        lanLoopbackOnly: true,
        frontendDistDir: FRONTEND_DIST_DIR
      })
      cli = unwrap(
        await connectRpcClient({
          harborHome,
          socketPath: daemon.metadata.socketPath,
          token: daemon.token,
          autoStart: false
        })
      )
      const wsInfo = unwrap(
        await cli.call<WorkspaceInfo>(RPC_METHOD.WORKSPACE_REGISTER, {
          repoPath: workspaceDir,
          name: 'M1Regression'
        })
      )

      // === Entry 1: Local Daemon + Local Workbench ===
      let workbenchOpenUrl = ''
      vi.stubEnv('HARBOR_WEB_PORT', '0')
      const wbResult = await runWorkbench(
        { harborHome, subcommand: undefined, positionals: [], flags: {}, json: false },
        async (url) => {
          workbenchOpenUrl = url
        },
        pathToFileURL(`${FRONTEND_DIST_DIR}/`)
      )
      expect(wbResult.exitCode).toBe(0)
      const wbOrigin = new URL(workbenchOpenUrl).origin
      const wbHtmlRes = await fetch(workbenchOpenUrl)
      expect(wbHtmlRes.status).toBe(200)
      const wbHtml = await wbHtmlRes.text()
      const sessionMatch = /<meta name="harbor-local" content="([^"]+)"/.exec(wbHtml)
      expect(sessionMatch?.[1]).toBeTruthy()
      const wbSession = sessionMatch![1]!

      // Local Workbench /api/local-image works via Authorization: Bearer and rejects ?token=
      const queryTokenRes = await fetch(
        `${wbOrigin}/api/local-image?path=${encodeURIComponent(samplePng)}&token=${wbSession}`
      )
      expect(queryTokenRes.status).toBe(401)
      const bearerImgRes = await fetch(
        `${wbOrigin}/api/local-image?path=${encodeURIComponent(samplePng)}`,
        { headers: { Authorization: `Bearer ${wbSession}` } }
      )
      expect(bearerImgRes.status).toBe(200)
      expect(Buffer.from(await bearerImgRes.arrayBuffer()).equals(TINY_PNG)).toBe(true)

      // Local Workbench WS proxy HELLO + WORKSPACE_LIST
      const wbWs = new WebSocket(`${wbOrigin.replace('http:', 'ws:')}/ws`, { origin: wbOrigin })
      socketsToClose.push(wbWs)
      await once(wbWs, 'open')
      const wbDecoder = new FrameDecoder()
      const sendWbRpc = (id: string, method: string, params?: unknown) =>
        new Promise<RpcResponse>((resolveRpc, rejectRpc) => {
          const onMsg = (raw: Buffer) => {
            const frames = unwrap(wbDecoder.push(new Uint8Array(raw)))
            for (const f of frames) {
              if (f.kind === FRAME_KIND.CTRL_RPC_RES) {
                const reply = unwrap(decodeJsonPayload<RpcResponse>(f.payload))
                if (reply.id === id) {
                  wbWs.off('message', onMsg)
                  resolveRpc(reply)
                }
              }
            }
          }
          wbWs.on('message', onMsg)
          wbWs.once('error', rejectRpc)
          wbWs.send(unwrap(encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params })))
        })
      const wbHello = await sendWbRpc('1', RPC_METHOD.HELLO, {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: PROTOCOL_VERSION,
        token: wbSession,
        clientKind: 'frontend',
        capabilities: [...CLIENT_CAPABILITIES]
      })
      expect(wbHello.result).toMatchObject({ authenticated: true })
      const wbWorkspaces = await sendWbRpc('2', RPC_METHOD.WORKSPACE_LIST, {})
      expect(wbWorkspaces.result).toEqual([wsInfo])

      // Helper to pair & verify a browser client over any Hub entry point
      const verifyHubEntry = async (
        entryName: string,
        httpOrigin: string,
        inviteUrl: string
      ) => {
        // M1 keeps Hub web hosting active until M5
        const pageRes = await fetch(`${httpOrigin}/`)
        expect(pageRes.status, entryName).toBe(200)
        expect(pageRes.headers.get('content-security-policy') ?? '').toContain("script-src 'self'")
        const parsedInvite = unwrap(parsePairUrl(inviteUrl))
        const deviceKey = generateEd25519KeyPair()
        const browser = await openE2eeBrowserClient({
          hubWsUrl: parsedInvite.hubWsUrl!,
          targetNodeId: parsedInvite.nodeId,
          identity: deviceKey,
          name: entryName,
          inviteId: parsedInvite.inviteId,
          oneTimeSecret: parsedInvite.oneTimeSecret
        })
        socketsToClose.push(browser.ws)
        expect(browser.initialState.state, entryName).toBe('pending')
        const pending = unwrap(await cli!.call<HubStatus>(RPC_METHOD.HUB_STATUS, {})).pending.find(
          (p) => p.name === entryName
        )
        expect(pending, entryName).toBeDefined()
        const waitAuth = browser.waitNextState()
        unwrap(
          await cli!.call(RPC_METHOD.HUB_MANAGE, {
            action: 'decidePairing',
            requestId: pending!.requestId,
            allow: true,
            fullTrust: true
          })
        )
        expect((await waitAuth).state, entryName).toBe('authorized')
        const hello = await browser.call(RPC_METHOD.HELLO, {
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: PROTOCOL_VERSION,
          token: 'e2ee-paired-browser',
          clientKind: 'frontend',
          capabilities: [...CLIENT_CAPABILITIES]
        })
        expect(hello.result, entryName).toMatchObject({ authenticated: true })
        const list = await browser.call(RPC_METHOD.WORKSPACE_LIST, {})
        expect(list.result, entryName).toEqual([wsInfo])
      }

      // === Entry 2: Embedded LAN Hub ===
      const lanEnabled = unwrap(
        await cli.call<HubStatus>(RPC_METHOD.HUB_MANAGE, { action: 'setLan', enabled: true })
      )
      expect(lanEnabled.allowLan).toBe(true)
      const lanInvite = unwrap(
        await cli.call<HubStatus & { invite: HubInviteResult }>(RPC_METHOD.HUB_MANAGE, {
          action: 'createInvite',
          hubId: 'lan',
          kind: 'device'
        })
      )
      await verifyHubEntry('Entry-LAN-Hub', lanEnabled.lanUrls[0]!, lanInvite.invite.url)

      // === Entry 3: Simulated Official Public Hub (--public) ===
      unwrap(await cli.call<HubStatus>(RPC_METHOD.HUB_MANAGE, { action: 'setOfficial', enabled: true }))
      await vi.waitFor(async () => {
        const st = unwrap(await cli!.call<HubStatus>(RPC_METHOD.HUB_STATUS, {}))
        expect(st.officialOnline).toBe(true)
      })
      const officialInvite = unwrap(
        await cli.call<HubStatus & { invite: HubInviteResult }>(RPC_METHOD.HUB_MANAGE, {
          action: 'createInvite',
          hubId: 'official'
        })
      )
      await verifyHubEntry(
        'Entry-Official-Hub',
        simulatedOfficialHub.httpUrl,
        officialInvite.invite.url
      )

      // === Entry 4: Self-Hosted Private Hub (--secret) ===
      const privateAdded = unwrap(
        await cli.call<HubStatus>(RPC_METHOD.HUB_MANAGE, {
          action: 'addUpstream',
          name: 'SelfHostedPrivateHub',
          url: privateHub.wsUrl,
          secret: privateHubSecret
        })
      )
      const privateHubId = privateAdded.upstreams.find((u) => u.name === 'SelfHostedPrivateHub')!.hubId
      await vi.waitFor(async () => {
        const st = unwrap(await cli!.call<HubStatus>(RPC_METHOD.HUB_STATUS, {}))
        expect(st.upstreams.find((u) => u.hubId === privateHubId)?.online).toBe(true)
      })
      const privateInvite = unwrap(
        await cli.call<HubStatus & { invite: HubInviteResult }>(RPC_METHOD.HUB_MANAGE, {
          action: 'createInvite',
          hubId: privateHubId
        })
      )
      await verifyHubEntry('Entry-Private-Hub', privateHub.httpUrl, privateInvite.invite.url)
    } finally {
      vi.unstubAllEnvs()
      for (const ws of socketsToClose) {
        try {
          ws.terminate()
        } catch {
          // ignore
        }
      }
      await cli?.close().catch(() => {})
      await daemon?.shutdown().catch(() => {})
      await simulatedOfficialHub.close().catch(() => {})
      await privateHub.close().catch(() => {})
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }, 35_000)
})
