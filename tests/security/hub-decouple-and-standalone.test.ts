import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  buildPairUrl,
  computeHubAuthHmac,
  computeInviteProof,
  createE2eeChannel,
  DEFAULT_DEVICE_CAPABILITIES,
  deriveCanonicalHubKey,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FrameDecoder,
  FRAME_KIND,
  decodeJsonPayload,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HUB_CAPABILITIES,
  nodeIdFromPublicKey,
  parsePairUrl,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  signEd25519,
  signHubChallenge,
  verifyE2eeTranscript,
  type DeviceCapabilities,
  type DeviceCapability,
  type HubAuthorizedDevice,
  type HubServerMessage,
  type RpcRequest,
  type RpcResponse
} from '@harbor/contracts'
import {
  createHubWebHost,
  runHubCli,
  type HubServerHandle
} from '../../hub/index.js'
import { createDefaultAuthzPort } from '../../server/auth/index.js'
import { createNodes } from '../../server/nodes/internal/nodes.js'
import type {
  BrowserVirtualConnection,
  HubDeviceStorePort,
  RemoteBrowserDispatcherBridge
} from '../../server/nodes/internal/browser-e2ee.js'
import { startWsTransport } from '../../server/transport-ws/index.js'
import {
  addAuthorizedRelay,
  assertRelayAuthorized,
  normalizeRelayWsUrl,
  resetRelayAllowlistForTests,
  setStandaloneRelayModeOverride
} from '../../frontend/protocol-client/internal/relay-allowlist.js'
import {
  hubBrowserAccess,
  resetHubClientMemoryForTests
} from '../../frontend/protocol-client/internal/hub-e2ee.js'
import {
  buildStandaloneCspHeader,
  createStandaloneFrontendServer
} from '../../scripts/serve-standalone-frontend.mjs'

const tempDirs: string[] = []
const closeables: Array<() => Promise<unknown> | unknown> = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMinimalFrontendDist(baseDir: string): string {
  const distDir = join(baseDir, 'dist')
  mkdirSync(join(distDir, 'assets'), { recursive: true })
  writeFileSync(
    join(distDir, 'index.html'),
    '<!doctype html><html><head><title>Harbors</title></head><body><div id="root"></div><script type="module" src="./assets/app.js"></script></body></html>',
    'utf8'
  )
  writeFileSync(join(distDir, 'assets', 'app.js'), 'export const ok = true;\n', 'utf8')
  writeFileSync(join(distDir, 'theme-init.js'), '/* theme */\n', 'utf8')
  return distDir
}

function generateSelfSignedCert(dir: string): { certPath: string; keyPath: string; certPem: Buffer } {
  const certPath = join(dir, 'lan-cert.pem')
  const keyPath = join(dir, 'lan-key.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost'
    ],
    { stdio: 'pipe' }
  )
  chmodSync(keyPath, 0o600)
  return { certPath, keyPath, certPem: Buffer.from(execFileSync('cat', [certPath])) }
}

function httpsFetchPinned(
  url: string,
  ca: Buffer
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsGet(url, { ca }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        })
      })
    })
    req.on('error', reject)
  })
}

function createInMemoryDeviceStore(): HubDeviceStorePort {
  const map = new Map<string, HubAuthorizedDevice & { publicKey: string; caps: DeviceCapabilities }>()
  return {
    listHubDevices: () => [...map.values()].map(({ caps: _caps, publicKey: _pk, ...rec }) => rec),
    allowedDeviceIds: () => [...map.keys()],
    approvePublicKey(input) {
      const deviceId = nodeIdFromPublicKey(input.publicKey)
      const now = Date.now()
      const caps: DeviceCapabilities = {
        ...DEFAULT_DEVICE_CAPABILITIES,
        ...input.capabilities,
        ...(input.multiHost !== undefined ? { multiHost: input.multiHost } : {})
      }
      const rec: HubAuthorizedDevice & { publicKey: string; caps: DeviceCapabilities } = {
        deviceId,
        publicKey: input.publicKey,
        name: input.name,
        hubId: input.hubId,
        ...(input.canonicalHubKey ? { canonicalHubKey: input.canonicalHubKey } : {}),
        hubName: input.hubName,
        approvedAtMs: now,
        expiresAtMs: now + 30 * 86_400_000,
        fullTrust: input.fullTrust === true,
        multiHost: Boolean(caps.multiHost),
        capabilities: caps,
        caps
      }
      map.set(deviceId, rec)
      const { caps: _c, publicKey: _pk, ...pub } = rec
      return pub
    },
    authorizePublicKey(publicKey) {
      const deviceId = nodeIdFromPublicKey(publicKey)
      const cur = map.get(deviceId)
      if (!cur) return undefined
      return {
        deviceId: cur.deviceId,
        publicKey: cur.publicKey,
        name: cur.name,
        ...(cur.hubId ? { hubId: cur.hubId } : {}),
        hubName: cur.hubName,
        fullTrust: cur.fullTrust,
        multiHost: Boolean(cur.caps.multiHost),
        capabilities: cur.caps
      }
    },
    capabilities: (id) => map.get(id)?.caps ?? { ...DEFAULT_DEVICE_CAPABILITIES },
    setDeviceCapabilities(deviceId, patch: Partial<Record<DeviceCapability, boolean>>) {
      const cur = map.get(deviceId)
      if (!cur) return false
      const next: DeviceCapabilities = { ...cur.caps, ...patch }
      map.set(deviceId, { ...cur, multiHost: Boolean(next.multiHost), capabilities: next, caps: next })
      return true
    },
    multiHost: (id) => Boolean(map.get(id)?.caps.multiHost),
    setMultiHost(deviceId, enabled) {
      const cur = map.get(deviceId)
      if (!cur) return false
      const next: DeviceCapabilities = { ...cur.caps, multiHost: enabled }
      map.set(deviceId, { ...cur, multiHost: enabled, capabilities: next, caps: next })
      return true
    },
    revoke: (deviceId) => map.delete(deviceId),
    sweep: () => {}
  }
}

function createFakeBrowserBridge(
  onRpc: (req: RpcRequest, conn: BrowserVirtualConnection) => Promise<unknown>
): RemoteBrowserDispatcherBridge {
  return {
    bootId: 'boot-m5-e2e',
    onConnect() {},
    onDisconnect() {},
    async onRpcRequest(conn, request) {
      try {
        const result = await onRpc(request, conn)
        return { id: request.id, result }
      } catch (error) {
        return {
          id: request.id,
          error: {
            code: 'INTERNAL',
            message: error instanceof Error ? error.message : String(error)
          }
        }
      }
    },
    onPtyWrite() {},
    onPtyFencedWrite() {},
    onPtyFlow() {}
  }
}

afterEach(async () => {
  while (closeables.length > 0) {
    const fn = closeables.pop()!
    try {
      await fn()
    } catch {
      // Ignore cleanup errors
    }
  }
  resetRelayAllowlistForTests()
  resetHubClientMemoryForTests()
  vi.unstubAllGlobals()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('M5: Hub default single-service web & explicit --no-web blind relay', () => {
  it('defaults to hosting bundled frontend/dist (200 on /, 200 on /healthz, /ws works)', async () => {
    const out: string[] = []
    const err: string[] = []
    const secret = randomHex(32)
    let hub: HubServerHandle | undefined

    const code = await runHubCli(['start', '--host', '127.0.0.1', '--port', '0', '--secret', secret], {
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      env: {},
      onServerStarted: (s) => {
        hub = s
      }
    })

    expect(code).toBe(0)
    expect(err).toEqual([])
    expect(out.join('\n')).toContain('(web:')
    expect(hub).toBeDefined()
    closeables.push(() => hub!.close())

    const indexRes = await fetch(`${hub!.httpUrl}/`)
    expect(indexRes.status).toBe(200)
    expect(await indexRes.text()).toContain('meta name="harbor-access" content="hub"')
    const health = await fetch(`${hub!.httpUrl}/healthz`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: COMPAT_PROTOCOL_VERSION })

    // Verify /ws relay still accepts challenge/auth normally
    const nodeKey = generateEd25519KeyPair()
    const nodeId = nodeIdFromPublicKey(nodeKey.publicKey)
    const ws = new WebSocket(hub!.wsUrl)
    closeables.push(() => ws.close())
    const [rawCh] = await once(ws, 'message')
    const ch = JSON.parse(String(rawCh)) as Extract<HubServerMessage, { type: 'hub.challenge' }>
    ws.send(
      JSON.stringify({
        type: 'hub.auth',
        role: 'node',
        nodeId,
        publicKey: nodeKey.publicKey,
        signature: signHubChallenge('node', ch.nonce, nodeId, nodeId, nodeKey.secretKey),
        secretHmac: computeHubAuthHmac(secret, ch.nonce, nodeId),
        visibility: 'paired_only',
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...HUB_CAPABILITIES]
      })
    )
    const [rawWelcome] = await once(ws, 'message')
    expect(JSON.parse(String(rawWelcome))).toMatchObject({ type: 'hub.welcome', role: 'node', actorId: nodeId })
  })

  it('supports --static-dir, and lets --no-web / HARBOR_HUB_NO_WEB=1 override --web and --static-dir', async () => {
    const dir = makeTempDir('hb-m5-cli-')
    const distDir = createMinimalFrontendDist(dir)
    const secret = randomHex(32)

    // 1. --static-dir overrides default dist
    let staticHub: HubServerHandle | undefined
    expect(
      await runHubCli(
        ['start', '--host', '127.0.0.1', '--port', '0', '--secret', secret, '--static-dir', distDir],
        { stdout: () => {}, env: {}, onServerStarted: (s) => { staticHub = s } }
      )
    ).toBe(0)
    closeables.push(() => staticHub!.close())
    const staticRes = await fetch(`${staticHub!.httpUrl}/`)
    expect(staticRes.status).toBe(200)
    expect(await staticRes.text()).toContain('meta name="harbor-access" content="hub"')

    // 2. --no-web overrides --static-dir AND --web AND HARBOR_HUB_WEB=1
    const overrideOut: string[] = []
    let overrideHub: HubServerHandle | undefined
    expect(
      await runHubCli(
        ['start', '--host', '127.0.0.1', '--port', '0', '--secret', secret, '--web', '--static-dir', distDir, '--no-web'],
        { stdout: (l) => overrideOut.push(l), env: { HARBOR_HUB_WEB: '1' }, onServerStarted: (s) => { overrideHub = s } }
      )
    ).toBe(0)
    closeables.push(() => overrideHub!.close())
    expect(overrideOut.join('\n')).toContain('(ws-only)')
    expect((await fetch(`${overrideHub!.httpUrl}/`)).status).toBe(404)
    expect((await fetch(`${overrideHub!.httpUrl}/index.html`)).status).toBe(404)
    expect((await fetch(`${overrideHub!.httpUrl}/assets/app.js`)).status).toBe(404)
    expect((await fetch(`${overrideHub!.httpUrl}/healthz`)).status).toBe(200)

    // 3. HARBOR_HUB_NO_WEB=1 overrides --web AND --static-dir AND HARBOR_HUB_WEB=1
    let envNoWebHub: HubServerHandle | undefined
    expect(
      await runHubCli(
        ['start', '--host', '127.0.0.1', '--port', '0', '--secret', secret, '--web', '--static-dir', distDir],
        {
          stdout: () => {},
          env: { HARBOR_HUB_WEB: '1', HARBOR_HUB_NO_WEB: '1' },
          onServerStarted: (s) => { envNoWebHub = s }
        }
      )
    ).toBe(0)
    closeables.push(() => envNoWebHub!.close())
    expect((await fetch(`${envNoWebHub!.httpUrl}/`)).status).toBe(404)
    expect((await fetch(`${envNoWebHub!.httpUrl}/healthz`)).status).toBe(200)

    // 4. --help documents default single-service web UI, trust boundary, and --no-web / HARBOR_HUB_NO_WEB=1
    const helpLines: string[] = []
    expect(await runHubCli(['--help'], { stdout: (l) => helpLines.push(l) })).toBe(0)
    const helpText = helpLines.join('\n')
    expect(helpText).toContain('--web')
    expect(helpText).toContain('--no-web')
    expect(helpText).toContain('HARBOR_HUB_NO_WEB=1')
    expect(helpText).toContain('frontend/dist')
    expect(helpText).toContain('Trust Boundary')
  })
})

describe('M5: Three deployment modes regression & LAN TLS fail-closed', () => {
  it('Mode A (local workbench): serves local HTML cleanly and rejects foreign WS origins', async () => {
    const dir = makeTempDir('hb-m5-mode-a-')
    const distDir = createMinimalFrontendDist(dir)
    const webHost = createHubWebHost(distDir)
    expect(webHost).toBeDefined()

    const local = await startWsTransport({
      token: 'local-mode-a-token',
      handler: { onRpcRequest: async (_conn, req) => ({ id: req.id, result: { mode: 'local' } }) }
    })
    if (!local.ok) throw new Error(local.error.message)
    closeables.push(() => local.value.close())

    const foreign = new WebSocket(local.value.wsUrl, { origin: 'https://evil.example.invalid' })
    await expect(once(foreign, 'open')).rejects.toThrow('401')

    const trusted = new WebSocket(local.value.wsUrl, { origin: 'http://127.0.0.1:4231' })
    await once(trusted, 'open')
    trusted.close()
  })

  it('Mode B (embedded LAN Hub): keeps hosting frontend, fails closed on bad/insecure TLS, and binds https/wss with valid cert', async () => {
    const baseDir = makeTempDir('hb-m5-mode-b-')
    const distDir = createMinimalFrontendDist(baseDir)
    const certDir = join(baseDir, 'certs')
    mkdirSync(certDir, { recursive: true })
    const { certPath, keyPath, certPem } = generateSelfSignedCert(certDir)

    const makeLanNodes = (dataDir: string, tlsOpts?: { lanTlsCertPath?: string; lanTlsKeyPath?: string }) =>
      createNodes({
        dataDir,
        loopbackOnly: true,
        lanLoopbackOnly: true,
        frontendDistDir: distDir,
        devices: createInMemoryDeviceStore(),
        execute: async () => ({}),
        changed: () => {},
        openWorkbench: () => ({ call: async () => ({}), close: () => {} }),
        ...tlsOpts
      })

    // 1. Plain LAN Hub continues hosting static frontend
    const plainNodes = makeLanNodes(join(baseDir, 'plain-data'))
    closeables.push(() => plainNodes.close())
    const plainRes = await plainNodes.manageHub({ action: 'setLan', enabled: true })
    expect(plainRes.ok).toBe(true)
    if (!plainRes.ok) throw new Error('expected ok')
    expect(plainRes.value.lanUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const plainHtml = await fetch(`${plainRes.value.lanUrls[0]}/`)
    expect(plainHtml.status).toBe(200)
    expect(await plainHtml.text()).toContain('meta name="harbor-access" content="hub"')
    await plainNodes.close()

    // 2. Fail-closed TLS cases (NONE may silently downgrade to HTTP!)
    const failCases: Array<{ name: string; cert?: string; key?: string }> = [
      { name: 'cert-only-missing-key', cert: certPath },
      { name: 'missing-cert-file', cert: join(certDir, 'does-not-exist.pem'), key: keyPath }
    ]

    // Insecure permissions (0o644)
    const badPermKey = join(certDir, 'insecure-key.pem')
    writeFileSync(badPermKey, execFileSync('cat', [keyPath]))
    chmodSync(badPermKey, 0o644)
    failCases.push({ name: 'insecure-0644-key', cert: certPath, key: badPermKey })

    // Symlink key
    const symlinkKey = join(certDir, 'symlink-key.pem')
    symlinkSync(keyPath, symlinkKey)
    failCases.push({ name: 'symlink-key', cert: certPath, key: symlinkKey })

    // Invalid PEM content
    const badPemKey = join(certDir, 'invalid-key.pem')
    writeFileSync(badPemKey, 'NOT A VALID PEM PRIVATE KEY\n', 'utf8')
    chmodSync(badPemKey, 0o600)
    failCases.push({ name: 'invalid-pem', cert: certPath, key: badPemKey })

    for (const fc of failCases) {
      const n = makeLanNodes(join(baseDir, `fail-${fc.name}`), {
        ...(fc.cert ? { lanTlsCertPath: fc.cert } : {}),
        ...(fc.key ? { lanTlsKeyPath: fc.key } : {})
      })
      closeables.push(() => n.close())
      const res = await n.manageHub({ action: 'setLan', enabled: true })
      expect(res.ok, `${fc.name} must fail closed`).toBe(false)
      expect(n.listeningPorts(), `${fc.name} must NOT bind HTTP listener`).toEqual([])
      expect(n.hubStatus().allowLan, `${fc.name} must keep allowLan=false`).toBe(false)
    }

    // 3. Valid self-signed TLS cert binds https/wss, serves frontend with HSTS + exact wss CSP, and self-connects via pinned ca
    const tlsNodes = makeLanNodes(join(baseDir, 'tls-data'), {
      lanTlsCertPath: certPath,
      lanTlsKeyPath: keyPath
    })
    closeables.push(() => tlsNodes.close())
    const tlsRes = await tlsNodes.manageHub({ action: 'setLan', enabled: true })
    expect(tlsRes.ok).toBe(true)
    if (!tlsRes.ok) throw new Error('expected ok')
    expect(tlsRes.value.lanUrls[0]).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
    expect(tlsRes.value.lanWsUrl).toMatch(/^wss:\/\/127\.0\.0\.1:\d+\/ws$/)

    const httpsResp = await httpsFetchPinned(`${tlsRes.value.lanUrls[0]}/`, certPem)
    expect(httpsResp.status).toBe(200)
    expect(httpsResp.body).toContain('meta name="harbor-access" content="hub"')
    expect(String(httpsResp.headers['strict-transport-security'])).toContain('max-age=31536000')
    expect(String(httpsResp.headers['content-security-policy'])).toContain("connect-src 'self' wss://127.0.0.1:")
  })

  it('Mode C (standalone frontend + pure-relay Hub): full E2E pairing (mutual SAS), approval, reconnect, message send, and tool approval', async () => {
    const baseDir = makeTempDir('hb-m5-mode-c-')
    const distDir = createMinimalFrontendDist(baseDir)

    // 1. Start pure-relay Hub explicitly with --no-web (404 on HTTP /)
    let relayHub: HubServerHandle | undefined
    expect(
      await runHubCli(['start', '--public', '--no-web', '--host', '127.0.0.1', '--port', '0'], {
        stdout: () => {},
        env: {},
        onServerStarted: (s) => { relayHub = s }
      })
    ).toBe(0)
    closeables.push(() => relayHub!.close())
    expect((await fetch(`${relayHub!.httpUrl}/`)).status).toBe(404)

    // 2. Start standalone frontend server with exact CSP pointing to the relay
    const standalone = await createStandaloneFrontendServer({
      staticDir: distDir,
      host: '127.0.0.1',
      port: 0,
      allowedRelays: [relayHub!.wsUrl],
      allowLoopbackWs: true
    })
    closeables.push(() => standalone.close())
    const feRes = await fetch(`${standalone.httpUrl}/`)
    expect(feRes.status).toBe(200)
    expect(await feRes.text()).toContain('meta name="harbor-mode" content="standalone-relay"')
    expect(feRes.headers.get('content-security-policy')).toContain(
      `connect-src 'self' ws://127.0.0.1:${relayHub!.port}`
    )

    // 3. Start daemon host connected to the blind relay Hub as upstream
    const devices = createInMemoryDeviceStore()
    const recordedRpcs: Array<{ method: string; params: unknown; deviceId?: string }> = []
    const bridge = createFakeBrowserBridge(async (req, conn) => {
      recordedRpcs.push({ method: req.method, params: req.params, deviceId: conn.deviceId })
      if (req.method === RPC_METHOD.AGENT_SEND_TURN) {
        return { accepted: true, messageId: 'msg-m5-1' }
      }
      if (req.method === RPC_METHOD.AGENT_APPROVE) {
        return { approved: true, requestId: (req.params as { requestId?: string })?.requestId }
      }
      return { ok: true }
    })

    const nodes = createNodes({
      dataDir: join(baseDir, 'host-data'),
      loopbackOnly: true,
      lanLoopbackOnly: true,
      devices,
      authz: createDefaultAuthzPort(),
      getBrowserBridge: () => bridge,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })
    closeables.push(() => nodes.close())

    const addRes = await nodes.manageHub({
      action: 'addUpstream',
      name: 'Public Blind Relay',
      url: relayHub!.wsUrl,
      visibility: 'paired_only'
    })
    expect(addRes.ok).toBe(true)
    if (!addRes.ok) throw new Error('failed to add upstream')
    const hubId = addRes.value.upstreams[0]!.hubId

    // Wait until host connects to relay
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (nodes.hubStatus().upstreams.find((u) => u.hubId === hubId)?.online) break
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(nodes.hubStatus().upstreams.find((u) => u.hubId === hubId)?.online).toBe(true)

    // 4. Generate one-time #pair invite from host
    const inviteRes = await nodes.manageHub({ action: 'createInvite', hubId })
    expect(inviteRes.ok).toBe(true)
    if (!inviteRes.ok || !inviteRes.value.invite) throw new Error('failed to create invite')
    const parsedInvite = parsePairUrl(inviteRes.value.invite.url)
    expect(parsedInvite.ok).toBe(true)
    if (!parsedInvite.ok) throw new Error('failed to parse pair url')
    const { nodeId: targetNodeId, inviteId, oneTimeSecret } = parsedInvite.value

    // Helper: run full E2EE handshake from mobile client over pure-relay Hub
    const mobileKey = generateEd25519KeyPair()
    const mobileId = nodeIdFromPublicKey(mobileKey.publicKey)
    const canonicalHubKey = deriveCanonicalHubKey({ url: relayHub!.wsUrl })

    async function connectMobile(opts: { action: 'request' | 'status'; useInvite: boolean }) {
      const ws = new WebSocket(relayHub!.wsUrl)
      closeables.push(() => ws.close())
      const channelId = `mc_${randomHex(8)}`
      const eph = generateX25519KeyPair()
      const initNonce = randomHex(32)
      let e2ee: ReturnType<typeof createE2eeChannel> | undefined
      let localSas = ''
      let sawPlaintextSas = false

      const stateResult = await new Promise<{ state: string; sasCode: string }>((resolve, reject) => {
        ws.on('error', reject)
        ws.on('close', (code, reason) => reject(new Error(`closed ${code} ${String(reason)}`)))
        ws.on('message', (raw) => {
          const msg = JSON.parse(String(raw)) as HubServerMessage
          if (msg.type === 'hub.challenge') {
            ws.send(
              JSON.stringify({
                type: 'hub.auth_client',
                clientId: mobileId,
                publicKey: mobileKey.publicKey,
                signature: signHubChallenge('client', msg.nonce, mobileId, targetNodeId, mobileKey.secretKey),
                targetNodeId,
                ...(opts.useInvite ? { inviteId } : {}),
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
                toId: targetNodeId,
                channelId,
                payload: {
                  kind: 'e2ee.init',
                  initiatorKind: 'device',
                  initiatorName: 'Mobile Phone',
                  initiatorPublicKey: mobileKey.publicKey,
                  ephPublicKey: eph.publicKey,
                  nonce: initNonce,
                  transcriptVersion: 2,
                  compatTag: COMPAT_PROTOCOL_TAG,
                  protocolVersion: COMPAT_PROTOCOL_VERSION,
                  capabilities: [...CLIENT_CAPABILITIES],
                  ...(opts.useInvite ? { inviteId } : {}),
                  action: opts.action
                }
              })
            )
            return
          }
          if (msg.type === 'hub.relay' && msg.fromId === targetNodeId && msg.channelId === channelId) {
            const p = msg.payload
            if (p.kind === 'e2ee.resp') {
              expect(p.transcriptVersion).toBe(2)
              const th = computeE2eeTranscriptHash({
                version: 2,
                initiatorId: mobileId,
                initiatorPublicKey: mobileKey.publicKey,
                initiatorEphPublicKey: eph.publicKey,
                initiatorNonce: initNonce,
                responderNodeId: targetNodeId,
                responderPublicKey: p.responderPublicKey,
                responderEphPublicKey: p.ephPublicKey,
                responderNonce: p.nonce,
                initiatorKind: 'device',
                channelId,
                inviteId: opts.useInvite ? inviteId : undefined,
                canonicalHubKey,
                compatTag: p.compatTag,
                wireVersion: p.wireVersion,
                effectiveCapabilities: p.capabilities
              })
              expect(verifyE2eeTranscript('responder', th, p.signature, p.responderPublicKey)).toBe(true)
              const keys = deriveE2eeSessionKeys('initiator', eph.secretKey, p.ephPublicKey, th)
              if (!keys.ok) throw new Error(keys.error.message)
              localSas = keys.value.sasCode
              e2ee = createE2eeChannel({
                channelId,
                role: 'initiator',
                sendKey: keys.value.sendKey,
                recvKey: keys.value.recvKey
              })
              const sig = signEd25519(
                Buffer.concat([Buffer.from('harbor-e2ee-init:'), Buffer.from(th, 'hex')]),
                mobileKey.secretKey
              )
              ws.send(
                JSON.stringify({
                  type: 'hub.relay',
                  toId: targetNodeId,
                  channelId,
                  payload: {
                    kind: 'e2ee.auth',
                    signature: sig,
                    ...(opts.useInvite ? { inviteProof: computeInviteProof(oneTimeSecret, th) } : {})
                  }
                })
              )
              return
            }
            if (p.kind === 'e2ee.state') {
              if ('code' in p && p.code) sawPlaintextSas = true
              resolve({ state: p.state, sasCode: localSas })
            }
          }
        })
      })

      return { ws, channelId, e2ee: e2ee!, stateResult, sawPlaintextSas }
    }

    // 5. Initial pairing request -> pending with matching mutual 6-digit SAS (no plaintext SAS over Hub!)
    const pairSession = await connectMobile({ action: 'request', useInvite: true })
    expect(pairSession.stateResult.state).toBe('pending')
    expect(pairSession.sawPlaintextSas).toBe(false)
    const pendingList = nodes.hubStatus().pending
    expect(pendingList).toHaveLength(1)
    expect(pendingList[0]!.code).toBe(pairSession.stateResult.sasCode)

    // 6. Host approves pairing
    const approveRes = await nodes.manageHub({
      action: 'decidePairing',
      requestId: pendingList[0]!.requestId,
      allow: true,
      fullTrust: true
    })
    expect(approveRes.ok).toBe(true)
    pairSession.ws.close()

    // 7. Reconnect cleanly over a brand-new WebSocket without re-pairing
    const reconnected = await connectMobile({ action: 'status', useInvite: false })
    expect(reconnected.stateResult.state).toBe('authorized')

    // 8. Hello + chat message (agent.sendTurn) & tool approval (agent.approve) over encrypted e2ee.frame
    const decoder = new FrameDecoder()
    async function sendEncryptedRpc(id: string, method: string, params: Record<string, unknown>) {
      const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params })
      if (!encoded.ok) throw new Error(encoded.error.message)
      const sealed = reconnected.e2ee.seal(encoded.value)
      const replyPromise = new Promise<RpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5_000)
        const onMsg = (raw: Buffer) => {
          const msg = JSON.parse(String(raw)) as HubServerMessage
          if (msg.type === 'hub.relay' && msg.channelId === reconnected.channelId && msg.payload.kind === 'e2ee.frame') {
            const opened = reconnected.e2ee.open(msg.payload.seq, msg.payload.data)
            if (!opened.ok) {
              clearTimeout(timer)
              reconnected.ws.off('message', onMsg)
              reject(new Error(opened.error.message))
              return
            }
            const frames = decoder.push(opened.value)
            if (!frames.ok) {
              clearTimeout(timer)
              reconnected.ws.off('message', onMsg)
              reject(new Error(frames.error.message))
              return
            }
            for (const f of frames.value) {
              if (f.kind !== FRAME_KIND.CTRL_RPC_RES) continue
              const decoded = decodeJsonPayload(f.payload)
              if (!decoded.ok) continue
              const res = decoded.value as RpcResponse
              if (res.id === id) {
                clearTimeout(timer)
                reconnected.ws.off('message', onMsg)
                resolve(res)
              }
            }
          }
        }
        reconnected.ws.on('message', onMsg)
      })
      reconnected.ws.send(
        JSON.stringify({
          type: 'hub.relay',
          toId: targetNodeId,
          channelId: reconnected.channelId,
          payload: { kind: 'e2ee.frame', seq: sealed.seq, data: sealed.data }
        })
      )
      return replyPromise
    }

    const helloRes = await sendEncryptedRpc('rpc-hello-1', RPC_METHOD.HELLO, {
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: PROTOCOL_VERSION,
      token: 'e2ee-paired-browser',
      clientKind: 'remote',
      capabilities: []
    })
    expect(helloRes.error).toBeUndefined()

    const sendRes = await sendEncryptedRpc('rpc-send-1', RPC_METHOD.AGENT_SEND_TURN, {
      sessionId: 'sess-e2e-m5',
      text: 'secret-e2ee-message-from-phone'
    })
    expect(sendRes.error).toBeUndefined()

    const approveToolRes = await sendEncryptedRpc('rpc-approve-1', RPC_METHOD.AGENT_APPROVE, {
      sessionId: 'sess-e2e-m5',
      requestId: 'tool-req-1',
      decision: 'allow'
    })
    expect(approveToolRes.error).toBeUndefined()

    expect(recordedRpcs).toHaveLength(2)
    expect(recordedRpcs[0]).toMatchObject({ method: RPC_METHOD.AGENT_SEND_TURN, deviceId: mobileId })
    expect(recordedRpcs[1]).toMatchObject({ method: RPC_METHOD.AGENT_APPROVE, deviceId: mobileId })
  })
})

describe('M5: Custom Relay allowlist & dynamic CSP enforcement', () => {
  it('blocks unauthorized Relays before WebSocket creation and rejects public plaintext ws://', async () => {
    setStandaloneRelayModeOverride(true)

    // Public plaintext ws:// rejected by all validators
    expect(normalizeRelayWsUrl('ws://relay.public.example/ws').ok).toBe(false)
    expect(addAuthorizedRelay('ws://relay.public.example/ws').ok).toBe(false)
    expect(assertRelayAuthorized('ws://relay.public.example/ws')).toMatchObject({
      ok: false,
      code: 'PLAINTEXT_WS_FORBIDDEN'
    })

    // Wildcard rejected
    expect(addAuthorizedRelay('wss://*.example.com/ws').ok).toBe(false)
    expect(addAuthorizedRelay('wss://').ok).toBe(false)

    // Unauthorized wss:// Relay blocked before constructing WebSocket
    const targetNodeId = nodeIdFromPublicKey(generateEd25519KeyPair().publicKey)
    const pairUrl = buildPairUrl({
      baseUrl: 'https://app.itharbors.com',
      nodeId: targetNodeId,
      inviteId: 'inv_block_test',
      oneTimeSecret: randomHex(32),
      hubWsUrl: 'wss://untrusted.relay.example/ws'
    })
    const parsedUrl = new URL(pairUrl)
    const wsSpy = vi.fn()
    vi.stubGlobal('WebSocket', wsSpy)
    vi.stubGlobal('location', {
      origin: parsedUrl.origin,
      host: parsedUrl.host,
      hostname: parsedUrl.hostname,
      protocol: parsedUrl.protocol,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      hash: parsedUrl.hash,
      href: pairUrl
    })

    await expect(hubBrowserAccess('status')).rejects.toMatchObject({
      code: 'RELAY_NOT_AUTHORIZED'
    })
    expect(wsSpy).not.toHaveBeenCalled()

    // Authorizing the exact Relay passes the allowlist check
    expect(addAuthorizedRelay('wss://untrusted.relay.example/ws').ok).toBe(true)
    expect(assertRelayAuthorized('wss://untrusted.relay.example/ws').ok).toBe(true)
  })

  it('buildStandaloneCspHeader outputs exact connect-src without wildcards and updates on controlled reload', async () => {
    const csp = buildStandaloneCspHeader([
      'wss://relay-b.example.com:8443/ws',
      'wss://relay-a.example.com:443/ws',
      'wss://relay-a.example.com/ws'
    ])
    expect(csp).toContain("connect-src 'self' wss://relay-a.example.com wss://relay-b.example.com:8443")
    expect(csp).not.toContain('*')
    expect(csp).not.toMatch(/connect-src[^;]*\bws:/)
    expect(csp).not.toMatch(/connect-src[^;]*\bwss:\s*(?:;|$)/)

    expect(() => buildStandaloneCspHeader(['wss://*'])).toThrow()
    expect(() => buildStandaloneCspHeader(['wss:'])).toThrow()
    expect(() => buildStandaloneCspHeader(['ws://relay.public.example'])).toThrow()

    const dir = makeTempDir('hb-m5-csp-')
    const distDir = createMinimalFrontendDist(dir)
    const configPath = join(dir, 'relays.json')
    writeFileSync(configPath, JSON.stringify({ version: 1, relays: ['wss://relay-a.example.com'] }), 'utf8')
    const adminToken = randomHex(24)

    // 1. Controlled reload endpoint disabled (404) when no adminToken configured
    const noAdmin = await createStandaloneFrontendServer({
      staticDir: distDir,
      allowedRelays: ['wss://relay-a.example.com']
    })
    closeables.push(() => noAdmin.close())
    expect((await fetch(`${noAdmin.httpUrl}/__harbor/csp/reload`, { method: 'POST' })).status).toBe(404)

    // 2. With adminToken: wrong token -> 401; valid token -> 200 and updates CSP response header
    const srv = await createStandaloneFrontendServer({
      staticDir: distDir,
      relayConfigPath: configPath,
      adminToken,
      allowConfigWrite: true
    })
    closeables.push(() => srv.close())

    const before = await fetch(`${srv.httpUrl}/`)
    expect(before.headers.get('content-security-policy')).toContain("connect-src 'self' wss://relay-a.example.com")
    expect(before.headers.get('content-security-policy')).not.toContain('relay-custom.example.com')

    const unauth = await fetch(`${srv.httpUrl}/__harbor/csp/reload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' }
    })
    expect(unauth.status).toBe(401)

    const reloadRes = await fetch(`${srv.httpUrl}/__harbor/csp/reload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ relays: ['wss://relay-custom.example.com'] })
    })
    expect(reloadRes.status).toBe(200)
    const reloadBody = (await reloadRes.json()) as { ok: boolean; reloadRequired: boolean; cspHeader: string }
    expect(reloadBody.ok).toBe(true)
    expect(reloadBody.reloadRequired).toBe(true)
    expect(reloadBody.cspHeader).toContain("connect-src 'self' wss://relay-custom.example.com")
    expect(reloadBody.cspHeader).not.toContain('relay-a.example.com')

    const after = await fetch(`${srv.httpUrl}/`)
    expect(after.headers.get('content-security-policy')).toContain("connect-src 'self' wss://relay-custom.example.com")
    expect(after.headers.get('content-security-policy')).not.toContain('relay-a.example.com')

    // Rejects invalid/wildcard payload on reload with 400
    const badReload = await fetch(`${srv.httpUrl}/__harbor/csp/reload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ relays: ['ws://public.evil.example'] })
    })
    expect(badReload.status).toBe(400)
    // Active CSP stays untouched on rejected reload
    expect((await fetch(`${srv.httpUrl}/`)).headers.get('content-security-policy')).toContain(
      "connect-src 'self' wss://relay-custom.example.com"
    )
  })
})
