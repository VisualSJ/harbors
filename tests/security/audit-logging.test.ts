import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, type Stats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeE2eeTranscriptHash,
  createE2eeChannel,
  DEFAULT_DEVICE_CAPABILITIES,
  deriveE2eeSessionKeys,
  encodeJsonFrame,
  FRAME_KIND,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  nodeIdFromPublicKey,
  PROTOCOL_VERSION,
  randomHex,
  RPC_METHOD,
  sanitizeLogArg,
  sanitizeLogLine,
  signE2eeTranscript,
  type BotId,
  type HubEnvelopePayload,
  type SecurityAuditEvent,
  type SessionId,
  type WorkspaceId
} from '@harbor/contracts'
import { buildEvidencePacket } from '../../core/evolution/internal/evidence.js'
import {
  createDefaultAuthzPort,
  createDeviceRegistry,
  createSecurityAuditLogger,
  SECURITY_AUDIT_FILENAME,
  type SecurityAuditFs
} from '../../server/auth/index.js'
import {
  createBrowserE2eeManager,
  type RemoteBrowserDispatcherBridge
} from '../../server/nodes/internal/browser-e2ee.js'
import { createNodes } from '../../server/nodes/index.js'
import { createAgentHandlers } from '../../server/rpc-dispatcher/internal/handlers-agent.js'
import { createBotHandlers } from '../../server/rpc-dispatcher/internal/handlers-bot.js'
import { createSettingsHandlers } from '../../server/rpc-dispatcher/internal/handlers-settings.js'
import type { DispatcherContext } from '../../server/rpc-dispatcher/internal/rpc-helpers.js'
import { openRotatingLogFile } from '../../cli/daemon-launcher/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'hb-sec-audit-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function failingFs(errorCode: 'ENOSPC' | 'EACCES' | 'EROFS'): SecurityAuditFs {
  const makeErr = (op: string) => {
    const e = new Error(`${errorCode}: ${op} failed`) as NodeJS.ErrnoException
    e.code = errorCode
    return e
  }
  return {
    mkdir: async () => undefined,
    lstat: async () => {
      throw makeErr('lstat')
    },
    realpath: async (p) => p,
    chmod: async () => {
      throw makeErr('chmod')
    },
    open: async () => {
      throw makeErr('open')
    },
    readdir: async () => [],
    rename: async () => {
      throw makeErr('rename')
    },
    unlink: async () => {
      throw makeErr('unlink')
    }
  }
}

function readAllAuditLines(logsDir: string): { files: string[]; lines: string[]; events: SecurityAuditEvent[] } {
  const files = readdirSync(logsDir)
    .filter((f) => f === SECURITY_AUDIT_FILENAME || f.startsWith(`${SECURITY_AUDIT_FILENAME}.`))
    .sort()
  const lines: string[] = []
  const events: SecurityAuditEvent[] = []
  for (const file of files) {
    const content = readFileSync(join(logsDir, file), 'utf8')
    for (const raw of content.split('\n')) {
      if (!raw.trim()) continue
      lines.push(raw)
      events.push(JSON.parse(raw) as SecurityAuditEvent)
    }
  }
  return { files, lines, events }
}

describe('M2.2 / SEC-01 security audit logging, redaction, and failure triage', () => {
  it('writes complete structured JSONL audit records with private 0o700/0o600 permissions', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'data', 'logs')
    const audit = createSecurityAuditLogger({
      logsDir,
      clock: () => Date.parse('2026-12-20T06:00:00.000Z'),
      onWarning: () => {}
    })

    const res = await audit.record({
      actionClass: 'informational',
      category: 'auth',
      action: 'ws.hello',
      outcome: 'denied',
      subject: 'ws:frontend',
      target: 'ws',
      reason: 'initial handshake',
      denialReason: 'Invalid bearer token',
      meta: { connectionId: 'ws_test_1', attempt: 1 }
    })

    expect(res.ok).toBe(true)
    expect(res.auditDegraded).toBe(false)

    const logFile = join(logsDir, SECURITY_AUDIT_FILENAME)
    expect(existsSync(logFile)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(logsDir).mode & 0o777).toBe(0o700)
      expect(statSync(logFile).mode & 0o777).toBe(0o600)
    }

    const { events } = readAllAuditLines(logsDir)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      ts: '2026-12-20T06:00:00.000Z',
      actionClass: 'informational',
      category: 'auth',
      action: 'ws.hello',
      outcome: 'denied',
      subject: 'ws:frontend',
      target: 'ws',
      reason: 'initial handshake',
      denialReason: 'Invalid bearer token',
      meta: { connectionId: 'ws_test_1', attempt: 1 }
    })
    expect(events[0]!.eventId).toMatch(/^aud_/)
  })

  it('SEC-01: enforces fail-closed on privilege_increase and non-blocking degradation on privilege_reduction/informational under ENOSPC and EACCES', async () => {
    for (const code of ['ENOSPC', 'EACCES'] as const) {
      const root = makeTempDir()
      const warnings: string[] = []
      const audit = createSecurityAuditLogger({
        logsDir: join(root, 'logs'),
        fs: failingFs(code),
        onWarning: (msg) => warnings.push(msg)
      })

      const inc = await audit.record({
        actionClass: 'privilege_increase',
        category: 'pairing',
        action: 'device.approve',
        outcome: 'allowed',
        subject: 'local:admin',
        target: 'device:dev-1'
      })
      expect(inc.ok).toBe(false)
      expect(inc.auditDegraded).toBe(true)
      expect(inc.error).toContain(code)

      const red = await audit.record({
        actionClass: 'privilege_reduction',
        category: 'device',
        action: 'device.revoke',
        outcome: 'allowed',
        subject: 'local:admin',
        target: 'device:dev-1'
      })
      expect(red.ok).toBe(true)
      expect(red.auditDegraded).toBe(true)
      expect(red.warning).toContain(code)

      const info = await audit.record({
        actionClass: 'informational',
        category: 'auth',
        action: 'unix.hello',
        outcome: 'denied',
        subject: 'unix:cli',
        target: 'daemon.sock',
        denialReason: 'bad token'
      })
      expect(info.ok).toBe(true)
      expect(info.auditDegraded).toBe(true)

      const status = audit.getStatus()
      expect(status.securityPersistenceDegraded).toBe(true)
      expect(status.failedWriteCount).toBe(3)
      expect(status.lastError).toContain(code)
      expect(warnings).toHaveLength(3)
    }
  })

  it('SEC-01: nodes.manageHub immediately revokes device, stops LAN, and blocks reconnect even when audit fails (ENOSPC)', async () => {
    const root = makeTempDir()
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const audit = createSecurityAuditLogger({
      logsDir: join(dataDir, 'logs'),
      fs: failingFs('ENOSPC'),
      onWarning: () => {}
    })

    let disconnectedIds: string[] = []
    const devices = createDeviceRegistry(
      join(dataDir, 'devices.db'),
      () => {},
      (id) => disconnectedIds.push(id)
    )
    const devKeys = generateEd25519KeyPair()
    const approved = devices.approvePublicKey({
      publicKey: devKeys.publicKey,
      name: 'Phone',
      hubId: 'lan',
      hubName: 'LAN',
      multiHost: true
    })

    const nodes = createNodes({
      dataDir,
      loopbackOnly: true,
      lanLoopbackOnly: true,
      devices,
      securityAudit: audit,
      execute: async () => ({}),
      changed: () => {},
      openWorkbench: () => ({ call: async () => ({}), close: () => {} })
    })

    try {
      // Privilege increases MUST fail closed with zero side effects
      const lanEnableRes = await nodes.manageHub({ action: 'setLan', enabled: true })
      expect(lanEnableRes.ok).toBe(false)
      expect(nodes.hubStatus().allowLan).toBe(false)

      const officialEnableRes = await nodes.manageHub({ action: 'setOfficial', enabled: true })
      expect(officialEnableRes.ok).toBe(false)
      expect(nodes.hubStatus().allowOfficial).toBe(false)

      const addUpstreamRes = await nodes.manageHub({
        action: 'addUpstream',
        name: 'TestHub',
        url: 'ws://127.0.0.1:9999/ws'
      })
      expect(addUpstreamRes.ok).toBe(false)
      expect(nodes.hubStatus().upstreams).toHaveLength(0)

      const mhEnableRes = await nodes.manageHub({
        action: 'setDeviceMultiHost',
        deviceId: approved.deviceId,
        enabled: true
      })
      expect(mhEnableRes.ok).toBe(false)

      // Privilege reductions MUST succeed immediately and mark degraded
      const mhDisableRes = await nodes.manageHub({
        action: 'setDeviceMultiHost',
        deviceId: approved.deviceId,
        enabled: false
      })
      expect(mhDisableRes.ok).toBe(true)
      if (mhDisableRes.ok) expect(mhDisableRes.value.auditDegraded).toBe(true)

      const revokeRes = await nodes.manageHub({
        action: 'revokeDevice',
        deviceId: approved.deviceId
      })
      expect(revokeRes.ok).toBe(true)
      if (revokeRes.ok) {
        expect(revokeRes.value.auditDegraded).toBe(true)
        expect(revokeRes.value.warning).toContain('ENOSPC')
      }
      expect(audit.getStatus().securityPersistenceDegraded).toBe(true)
      expect(audit.isDeviceRevoked(approved.deviceId)).toBe(true)

      const lanDisableRes = await nodes.manageHub({ action: 'setLan', enabled: false })
      expect(lanDisableRes.ok).toBe(true)
      if (lanDisableRes.ok) expect(lanDisableRes.value.auditDegraded).toBe(true)
      expect(audit.isSwitchDisabled('allowLan')).toBe(true)

      const officialDisableRes = await nodes.manageHub({ action: 'setOfficial', enabled: false })
      expect(officialDisableRes.ok).toBe(true)
      if (officialDisableRes.ok) expect(officialDisableRes.value.auditDegraded).toBe(true)
      expect(audit.isSwitchDisabled('allowOfficial')).toBe(true)

      // Verify in-memory revocation guard blocks reconnect in browser-e2ee even if DB still has device
      const hostKeys = generateEd25519KeyPair()
      const hostNodeId = nodeIdFromPublicKey(hostKeys.publicKey)
      const reApproved = devices.approvePublicKey({
        publicKey: devKeys.publicKey,
        name: 'Phone',
        hubId: 'lan',
        hubName: 'LAN',
        multiHost: true
      })
      const relays: HubEnvelopePayload[] = []
      const bridge: RemoteBrowserDispatcherBridge = {
        bootId: 'boot-1',
        onConnect: () => {},
        onDisconnect: () => {},
        onRpcRequest: async (_c, r) => ({ id: r.id, result: {} }),
        onPtyWrite: () => {},
        onPtyFencedWrite: () => {},
        onPtyFlow: () => {}
      }
      const bMgr = createBrowserE2eeManager({
        identity: { nodeId: hostNodeId, publicKey: hostKeys.publicKey, secretKey: hostKeys.secretKey },
        devices,
        bridge,
        authz: createDefaultAuthzPort(),
        securityAudit: audit,
        getLocalName: () => 'Host',
        getHubName: () => 'LAN',
        verifyAndBindInvite: () => false,
        consumeInvite: () => {},
        sendRelay: (_h, _t, _c, payload) => {
          relays.push(payload)
          return true
        },
        onQueueSasApproval: () => {},
        onAuthPolicyChanged: () => {}
      })
      const initEph = generateX25519KeyPair()
      const initNonce = randomHex(32)
      bMgr.handleRelay('lan', reApproved.deviceId, 'ch1', {
        kind: 'e2ee.init',
        initiatorKind: 'device',
        initiatorName: 'Phone',
        initiatorPublicKey: devKeys.publicKey,
        ephPublicKey: initEph.publicKey,
        nonce: initNonce,
        transcriptVersion: 2,
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: COMPAT_PROTOCOL_VERSION,
        capabilities: [...CLIENT_CAPABILITIES],
        action: 'status'
      })
      const resp = relays.find((r) => r.kind === 'e2ee.resp')
      expect(resp && resp.kind === 'e2ee.resp').toBe(true)
      if (resp && resp.kind === 'e2ee.resp') {
        const transcriptHash = computeE2eeTranscriptHash({
          version: 2,
          initiatorId: reApproved.deviceId,
          initiatorPublicKey: devKeys.publicKey,
          initiatorEphPublicKey: initEph.publicKey,
          initiatorNonce: initNonce,
          responderNodeId: hostNodeId,
          responderPublicKey: hostKeys.publicKey,
          responderEphPublicKey: resp.ephPublicKey,
          responderNonce: resp.nonce,
          initiatorKind: 'device',
          channelId: 'ch1',
          canonicalHubKey: resp.canonicalHubKey,
          compatTag: resp.compatTag,
          wireVersion: resp.wireVersion,
          effectiveCapabilities: resp.capabilities
        })
        const sig = signE2eeTranscript('initiator', transcriptHash, devKeys.secretKey)
        bMgr.handleRelay('lan', reApproved.deviceId, 'ch1', {
          kind: 'e2ee.auth',
          signature: sig
        })
        expect(relays.some((r) => r.kind === 'e2ee.state' && r.state === 'revoked')).toBe(true)
        expect(relays.some((r) => r.kind === 'e2ee.close' && r.code === 4003)).toBe(true)
        // Confirm frame derivation sanity
        const derived = deriveE2eeSessionKeys('initiator', initEph.secretKey, resp.ephPublicKey, transcriptHash)
        expect(derived.ok).toBe(true)
        if (derived.ok) {
          const ch = createE2eeChannel({
            channelId: 'ch1',
            role: 'initiator',
            sendKey: derived.value.sendKey,
            recvKey: derived.value.recvKey
          })
          const helloFrame = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
            id: '1',
            method: RPC_METHOD.HELLO,
            params: {
              protocolVersion: PROTOCOL_VERSION,
              token: 'x',
              clientKind: 'frontend',
              capabilities: []
            }
          })
          expect(helloFrame.ok).toBe(true)
          if (helloFrame.ok) {
            const sealed = ch.seal(helloFrame.value)
            expect(
              bMgr.handleRelay('lan', reApproved.deviceId, 'ch1', {
                kind: 'e2ee.frame',
                seq: sealed.seq,
                data: sealed.data
              })
            ).toBe(false)
          }
        }
      }
      expect(disconnectedIds).toBeDefined()
    } finally {
      await nodes.close()
      devices.close()
    }
  })

  it.each(['EACCES', 'ENOSPC'] as const)('SEC-10: keeps native approvals and mode changes effective during %s', async code => {
    const warnings: string[] = []
    const audit = createSecurityAuditLogger({
      logsDir: join(makeTempDir(), 'logs'),
      fs: {
        ...failingFs(code),
        lstat: async () => { throw Object.assign(new Error(code + ': /private/audit-canary/logs'), { code }) }
      },
      onWarning: message => warnings.push(message)
    })

    const createSpy = vi.fn(async () => ({ ok: true as const, value: { sessionId: 'new' } }))
    const approveSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const setConfigSpy = vi.fn(async () => ({ ok: true as const, value: [] }))
    const defaultsSaveSpy = vi.fn(() => true)
    const botUpdateSpy = vi.fn(async () => ({ ok: true as const, value: {} as never }))

    const ctx = {
      deps: {
        securityAudit: audit,
        workspaceService: { get: () => ({ path: '/project' }), list: () => [] },
        sessionService: {
          getSession: () => ({
            sessionId: 'sess_1' as SessionId,
            agentKind: 'codex',
            capabilities: ['approve', 'configure']
          }),
          listSessions: () => []
        },
        agentSupervisor: {
          createStructuredAgent: createSpy,
          approve: approveSpy,
          setConfigOption: setConfigSpy,
          catalog: async () => []
        },
        defaults: {
          list: () => [{ scope: 'global', id: '', version: 1, values: { safetyMode: 'bypass' } }],
          save: defaultsSaveSpy
        },
        botService: {
          get: () => ({
            botId: 'bot_1',
            name: 'Bot',
            purpose: 'Test',
            safetyMode: 'bypass'
          }),
          update: botUpdateSpy
        },
        eventBus: { publish: vi.fn(), subscribe: () => () => {} }
      },
      connections: new Map(),
      control: {},
      withApprovals: (s: unknown) => s,
      denied: () => undefined,
      releaseFlow: () => {},
      detach: () => ({ ok: true, value: undefined })
    } as unknown as DispatcherContext

    const conn = {
      id: 'ws_1',
      transport: 'ws' as const,
      clientKind: 'frontend' as const,
      capabilities: [],
      deviceCapabilities: DEFAULT_DEVICE_CAPABILITIES,
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }

    const agentHandlers = createAgentHandlers(ctx).methods
    const settingsHandlers = createSettingsHandlers(ctx)
    const botHandlers = createBotHandlers(ctx)

    const allowRes = await agentHandlers[RPC_METHOD.AGENT_APPROVE]!({
      id: '1',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: 'sess_1', requestId: 'req_1', decision: 'allow' },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect(allowRes).toMatchObject({ result: { decision: 'allow' } })
    expect(approveSpy).toHaveBeenCalledWith('sess_1', 'req_1', 'allow', undefined)

    const bypassConfigRes = await agentHandlers[RPC_METHOD.AGENT_SET_CONFIG]!({
      id: '2',
      method: RPC_METHOD.AGENT_SET_CONFIG,
      params: { sessionId: 'sess_1', configId: 'mode', value: 'bypass', confirmDangerousBypass: true },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect(bypassConfigRes).toMatchObject({ result: { sessionId: 'sess_1' } })
    expect(setConfigSpy).toHaveBeenCalledWith('sess_1', 'mode', 'bypass')

    const settingsBypassRes = await settingsHandlers[RPC_METHOD.SETTINGS_SAVE]!({
      id: '3',
      method: RPC_METHOD.SETTINGS_SAVE,
      params: { scope: 'global', id: '', version: 1, confirmDangerousBypass: true, values: { safetyMode: 'bypass' } },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect(settingsBypassRes).toMatchObject({ result: { version: 2, values: { safetyMode: 'bypass' } } })
    expect(defaultsSaveSpy).toHaveBeenCalledWith(expect.objectContaining({ values: { safetyMode: 'bypass' } }))

    const botBypassRes = await botHandlers[RPC_METHOD.BOT_UPDATE]!({
      id: '4',
      method: RPC_METHOD.BOT_UPDATE,
      params: { botId: 'bot_1', name: 'Bot', purpose: 'Test', safetyMode: 'bypass', confirmDangerousBypass: true },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect('result' in botBypassRes).toBe(true)
    expect(botUpdateSpy).toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot_1', safetyMode: 'bypass' }))

    const created = await agentHandlers[RPC_METHOD.AGENT_CREATE]!({
      id: 'create', method: RPC_METHOD.AGENT_CREATE,
      params: { workspaceId: 'project', agentKind: 'codex', defaultSafetyMode: 'bypass' },
      conn, state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never }, remote: false
    })
    expect(created).toMatchObject({ result: { sessionId: 'new' } })
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ defaultSafetyMode: 'bypass' }))

    // Privilege reductions MUST still proceed
    const denyRes = await agentHandlers[RPC_METHOD.AGENT_APPROVE]!({
      id: '5',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: 'sess_1', requestId: 'req_1', decision: 'deny' },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect('result' in denyRes).toBe(true)
    expect(approveSpy).toHaveBeenCalledWith('sess_1', 'req_1', 'deny', undefined)

    const downgradeRes = await agentHandlers[RPC_METHOD.AGENT_SET_CONFIG]!({
      id: '6',
      method: RPC_METHOD.AGENT_SET_CONFIG,
      params: { sessionId: 'sess_1', configId: 'mode', value: 'plan' },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: false
    })
    expect('result' in downgradeRes).toBe(true)
    expect(setConfigSpy).toHaveBeenCalledWith('sess_1', 'mode', 'plan')

    expect(audit.getStatus()).toMatchObject({ securityPersistenceDegraded: true, failedWriteCount: 7 })
    expect(warnings).toHaveLength(7)
    expect(warnings[0]).toContain('agent.approve.allow')
    expect(warnings[0]).toContain(code)
    expect(JSON.stringify([warnings, audit.getStatus()])).not.toContain('audit-canary')

    // Revoke after the request has entered the asynchronous audit write.
    const device = { ...conn, deviceId: 'phone', fullTrust: true }
    const pending = settingsHandlers[RPC_METHOD.SETTINGS_SAVE]!({
      id: 'revoked', method: RPC_METHOD.SETTINGS_SAVE,
      params: { scope: 'global', id: '', version: 2, values: { safetyMode: 'bypass' } },
      conn: device, state: { conn: device, attachedPtySessions: new Set(), agentSubscriptions: {} as never }, remote: true
    })
    audit.markDeviceRevoked('phone')
    expect(await pending).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(warnings).toHaveLength(8)
    expect(defaultsSaveSpy).toHaveBeenCalledOnce()
  })

  it('redacts all sensitive canaries across audit main file, rotated backups, log helpers, and evidence.ts (0 leaks)', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs')
    const audit = createSecurityAuditLogger({
      logsDir,
      maxBytes: 700,
      maxBackups: 5,
      onWarning: () => {}
    })

    const canaries = {
      bearer: 'CANARY_BEARER_TOKEN_987654321',
      jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJjYW5hcnlfand0X3BheWxvYWQifQ.CANARY_JWT_SIG_XYZ',
      hexPriv: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
      pair: 'CANARY_PAIR_SECRET_PAYLOAD_9999',
      lanSecret: 'CANARY_LAN_SECRET_VALUE_11111',
      oneTimeSecret: 'CANARY_ONETIME_SECRET_22222',
      password: 'CANARY_PASSWORD_SECRET_33333',
      prompt: 'CANARY_BUSINESS_PROMPT_BODY_44444',
      pubKey: '1234567890abcdef111122223333444455556666777788889999aaaabbbbcccc'
    }

    for (let i = 0; i < 12; i += 1) {
      await audit.record({
        actionClass: 'informational',
        category: 'canary',
        action: `canary.event.${i}`,
        outcome: 'allowed',
        subject: `Bearer ${canaries.bearer}`,
        target: `https://relay.itharbors.com/#pair=${canaries.pair}`,
        reason: `Authorization: Bearer ${canaries.bearer} jwt=${canaries.jwt} priv=${canaries.hexPriv}`,
        denialReason: `lanSecret=${canaries.lanSecret} oneTimeSecret=${canaries.oneTimeSecret} password=${canaries.password}`,
        meta: {
          token: canaries.bearer,
          secret: canaries.lanSecret,
          privateKey: canaries.hexPriv,
          secretKey: canaries.hexPriv,
          password: canaries.password,
          lanSecret: canaries.lanSecret,
          oneTimeSecret: canaries.oneTimeSecret,
          prompt: canaries.prompt,
          publicKey: canaries.pubKey,
          pairUrl: `http://127.0.0.1:8787/#pair=${canaries.pair}`,
          nested: { note: `token=${canaries.bearer} jwt=${canaries.jwt} ${canaries.hexPriv}` }
        }
      })
    }

    const { files, lines } = readAllAuditLines(logsDir)
    expect(files.length).toBeGreaterThan(1)
    const combinedAudit = lines.join('\n')

    for (const [name, value] of Object.entries(canaries)) {
      if (name === 'pubKey') {
        expect(combinedAudit).not.toContain(value)
        expect(combinedAudit).toContain(value.slice(0, 12))
      } else {
        expect(combinedAudit, `Audit log leaked canary: ${name}`).not.toContain(value)
      }
    }

    // Also verify evidence.ts redaction including JWT, unprefixed hex, #pair=..., MEMORY.md, and dismissed
    const packet = buildEvidencePacket({
      botId: 'bot_test' as BotId,
      botName: 'TestBot',
      sourceSessionId: 'sess_test' as SessionId,
      events: [
        {
          sessionId: 'sess_test' as SessionId,
          workspaceId: 'ws_test' as WorkspaceId,
          seq: 1,
          timestampMs: Date.now(),
          event: {
            type: 'turn.started',
            turnId: 'turn_1',
            userPrompt: `Call with Bearer ${canaries.bearer} jwt=${canaries.jwt} ${canaries.hexPriv} https://relay.itharbors.com/#pair=${canaries.pair}`
          }
        },
        {
          sessionId: 'sess_test' as SessionId,
          workspaceId: 'ws_test' as WorkspaceId,
          seq: 2,
          timestampMs: Date.now(),
          event: {
            type: 'tool.started',
            turnId: 'turn_1',
            toolCallId: 'tc_1',
            toolName: 'bash',
            input: {
              lanSecret: canaries.lanSecret,
              password: canaries.password,
              prompt: canaries.prompt
            }
          }
        }
      ],
      signal: {
        kind: 'repeated_tool_failure',
        signature: 'sig_1',
        toolName: 'bash',
        failureCount: 2,
        sampleError: 'boom',
        evidenceRefs: ['sess_test#1', 'sess_test#2'],
        isRecurrenceOfTracked: false
      },
      memoryMarkdown: `# Memory\n- Rule with jwt ${canaries.jwt}\n- Pair https://host/#pair=${canaries.pair}\n- Hex ${canaries.hexPriv}`,
      noteSummaries: [],
      dismissed: [
        {
          hash: 'h1',
          summary: `Dismissed note password=${canaries.password} Bearer ${canaries.bearer}`,
          signature: 'd1',
          dismissedAtMs: Date.now()
        }
      ]
    })

    for (const [name, value] of Object.entries(canaries)) {
      if (name === 'pubKey') continue
      expect(packet.prompt, `evidence.ts leaked canary: ${name}`).not.toContain(value)
    }

    // Verify sanitizeLogLine & sanitizeLogArg for console.error hygiene
    const errText = sanitizeLogArg(
      new Error(`boom Bearer ${canaries.bearer} #pair=${canaries.pair}\r\n\x1b[31mred\x1b[0m`)
    )
    expect(errText).not.toContain(canaries.bearer)
    expect(errText).not.toContain(canaries.pair)
    expect(errText).not.toContain('\n')
    expect(errText).not.toContain('\x1b')
    expect(sanitizeLogLine(canaries.jwt)).not.toContain(canaries.jwt)
  })

  it('handles concurrent writes, enforces maxBackups, prunes backups > 90 days, and keeps 0o600 permissions', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs')
    const nowMs = Date.parse('2026-12-20T06:00:00.000Z')
    const audit = createSecurityAuditLogger({
      logsDir,
      maxBytes: 600,
      maxBackups: 3,
      clock: () => nowMs,
      onWarning: () => {}
    })

    // Seed an expired backup (> 90 days old) and an excess backup index (.9)
    await audit.record({
      actionClass: 'informational',
      category: 'seed',
      action: 'seed',
      outcome: 'allowed',
      subject: 'sys',
      target: 'sys'
    })
    const expiredPath = join(logsDir, `${SECURITY_AUDIT_FILENAME}.3`)
    const excessPath = join(logsDir, `${SECURITY_AUDIT_FILENAME}.9`)
    writeFileSync(expiredPath, '{"expired":true}\n', { mode: 0o600 })
    writeFileSync(excessPath, '{"excess":true}\n', { mode: 0o600 })
    const oldDate = new Date(nowMs - 91 * 24 * 60 * 60 * 1000)
    utimesSync(expiredPath, oldDate, oldDate)

    const tasks = Array.from({ length: 60 }, (_, idx) =>
      audit.record({
        actionClass: 'informational',
        category: 'concurrency',
        action: `concurrent.write.${idx}`,
        outcome: 'allowed',
        subject: `client:${idx}`,
        target: `resource:${idx}`,
        meta: { padding: 'x'.repeat(80), idx }
      })
    )
    const results = await Promise.all(tasks)
    expect(results.every((r) => r.ok && !r.auditDegraded)).toBe(true)

    const { files, events } = readAllAuditLines(logsDir)
    const backupFiles = files.filter((f) => f !== SECURITY_AUDIT_FILENAME)
    expect(backupFiles.length).toBeLessThanOrEqual(3)
    expect(existsSync(excessPath)).toBe(false)
    expect(events.every((e) => typeof e.eventId === 'string' && typeof e.ts === 'string')).toBe(true)

    if (process.platform !== 'win32') {
      for (const file of files) {
        expect(statSync(join(logsDir, file)).mode & 0o777).toBe(0o600)
      }
    }
  })

  it('rejects symlinked audit log file/directory and neutralizes log injection attempts', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'logs')
    const victimFile = join(root, 'victim.txt')
    writeFileSync(victimFile, 'DO_NOT_TOUCH\n', { mode: 0o600 })

    // 1. Symlinked log file
    const realLogs = join(root, 'real-logs')
    const setupAudit = createSecurityAuditLogger({ logsDir: realLogs, onWarning: () => {} })
    await setupAudit.record({
      actionClass: 'informational',
      category: 'setup',
      action: 'init',
      outcome: 'allowed',
      subject: 'sys',
      target: 'sys'
    })
    rmSync(join(realLogs, SECURITY_AUDIT_FILENAME))
    symlinkSync(victimFile, join(realLogs, SECURITY_AUDIT_FILENAME))

    const symlinkFileAudit = createSecurityAuditLogger({ logsDir: realLogs, onWarning: () => {} })
    const blocked = await symlinkFileAudit.record({
      actionClass: 'privilege_increase',
      category: 'pairing',
      action: 'device.approve',
      outcome: 'allowed',
      subject: 'local:admin',
      target: 'device:dev-x'
    })
    expect(blocked.ok).toBe(false)
    expect(readFileSync(victimFile, 'utf8')).toBe('DO_NOT_TOUCH\n')

    // 2. Symlinked logs directory
    const targetDir = join(root, 'target-dir')
    symlinkSync(targetDir, logsDir)
    const symlinkDirAudit = createSecurityAuditLogger({ logsDir, onWarning: () => {} })
    const dirBlocked = await symlinkDirAudit.record({
      actionClass: 'privilege_increase',
      category: 'pairing',
      action: 'device.approve',
      outcome: 'allowed',
      subject: 'local:admin',
      target: 'device:dev-y'
    })
    expect(dirBlocked.ok).toBe(false)

    // 3. Log injection neutralization (\r\n, \0, ANSI escapes, forged JSON line)
    const cleanLogs = join(root, 'clean-logs')
    const injectionAudit = createSecurityAuditLogger({ logsDir: cleanLogs, onWarning: () => {} })
    await injectionAudit.record({
      actionClass: 'informational',
      category: 'auth',
      action: 'ws.hello',
      outcome: 'denied',
      subject: 'user\r\n{"forged":true}\n\0\x1b[31mRED\x1b[0m',
      target: 'target\x1b]0;title\x07',
      reason: 'line1\r\nline2',
      denialReason: 'bad\0reason',
      meta: {
        ['evil\nkey\x1b[32m']: 'val\r\n{"injected":1}\0'
      }
    })
    const rawContent = readFileSync(join(cleanLogs, SECURITY_AUDIT_FILENAME), 'utf8')
    const nonEmptyLines = rawContent.split('\n').filter((l) => l.length > 0)
    expect(nonEmptyLines).toHaveLength(1)
    expect(rawContent).not.toContain('\r')
    expect(rawContent).not.toContain('\0')
    expect(rawContent).not.toContain('\x1b')
    const parsed = JSON.parse(nonEmptyLines[0]!) as SecurityAuditEvent
    expect(parsed.subject).not.toContain('\n')
    expect(parsed.subject).not.toContain('\x1b')
    expect(Object.keys(parsed.meta ?? {})).toEqual(['evil\\nkey[ESC]'])
  })

  it('rotates daemon.log with maxBackups=5, enforces 0o600 mode, and refuses symlinked log file', () => {
    const root = makeTempDir()
    const logPath = join(root, 'daemon.log')
    const payload = Buffer.from('x'.repeat(600) + '\n', 'utf8')

    for (let i = 0; i < 8; i += 1) {
      const fd = openRotatingLogFile(logPath, { maxBytes: 512, maxBackups: 5 })
      expect(fd).toBeDefined()
      closeSync(fd!)
      writeFileSync(logPath, payload, { mode: 0o644 })
    }
    const finalFd = openRotatingLogFile(logPath, { maxBytes: 512, maxBackups: 5 })
    expect(finalFd).toBeDefined()
    closeSync(finalFd!)

    const files = readdirSync(root).filter((f) => f === 'daemon.log' || f.startsWith('daemon.log.'))
    const backups = files.filter((f) => f !== 'daemon.log')
    expect(backups).toHaveLength(5)
    if (process.platform !== 'win32') {
      for (const f of files) {
        expect(statSync(join(root, f)).mode & 0o777).toBe(0o600)
      }
    }

    // Symlinked daemon.log must be refused
    const symlinkPath = join(root, 'symlink-daemon.log')
    const victim = join(root, 'victim-daemon.log')
    writeFileSync(victim, 'KEEP\n', { mode: 0o600 })
    symlinkSync(victim, symlinkPath)
    expect(openRotatingLogFile(symlinkPath, { maxBytes: 512, maxBackups: 5 })).toBeUndefined()
    if (process.platform !== 'win32') {
      chmodSync(victim, 0o600)
    }
    expect(readFileSync(victim, 'utf8')).toBe('KEEP\n')
  })

  it('audits unix/ws authentication failures and /api/local-image denials without leaking tokens', async () => {
    const { startWsTransport } = await import('../../server/transport-ws/index.js')
    const { startUnixTransport } = await import('../../server/transport-unix/index.js')
    const { connect } = await import('node:net')
    const root = makeTempDir()
    const logsDir = join(root, 'logs')
    const audit = createSecurityAuditLogger({ logsDir, onWarning: () => {} })
    const token = 'secret_daemon_token_value_canary_999'

    const dummyHandler = {
      onConnect: () => {},
      onDisconnect: () => {},
      onRpcRequest: async (_c: unknown, r: { id: string }) => ({ id: r.id, result: {} }),
      onPtyWrite: () => {},
      onPtyFencedWrite: () => {},
      onPtyFlow: () => {}
    }

    const wsRes = await startWsTransport({
      host: '127.0.0.1',
      port: 0,
      token,
      handler: dummyHandler,
      securityAudit: audit
    })
    expect(wsRes.ok).toBe(true)

    const sockPath = join(root, 'daemon.sock')
    const unixRes = await startUnixTransport({
      socketPath: sockPath,
      token,
      handler: dummyHandler,
      securityAudit: audit
    })
    expect(unixRes.ok).toBe(true)

    try {
      if (wsRes.ok) {
        const res = await fetch(`http://127.0.0.1:${wsRes.value.port}/api/local-image?path=/etc/passwd&token=${token}`)
        expect(res.status).toBe(401)
      }
      if (unixRes.ok) {
        const badHello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
          id: 'u1',
          method: RPC_METHOD.HELLO,
          params: {
            compatTag: 'harbor.compat.v1',
            protocolVersion: PROTOCOL_VERSION,
            token: 'wrong_token_value',
            clientKind: 'cli',
            capabilities: []
          }
        })
        expect(badHello.ok).toBe(true)
        if (badHello.ok) {
          await new Promise<void>((resolve) => {
            const client = connect({ path: unixRes.value.socketPath }, () => {
              client.write(badHello.value)
            })
            client.once('data', () => {
              client.end()
            })
            client.once('close', () => resolve())
            client.once('error', () => resolve())
          })
        }
      }
      // Flush async fire-and-forget audit records
      await new Promise((r) => setTimeout(r, 80))
      const { lines, events } = readAllAuditLines(logsDir)
      expect(lines.join('\n')).not.toContain(token)
      expect(events.some((e) => e.action === 'local-image.denied' && e.outcome === 'denied')).toBe(true)
      expect(events.some((e) => e.action === 'unix.hello' && e.outcome === 'denied')).toBe(true)
    } finally {
      if (wsRes.ok) await wsRes.value.close()
      if (unixRes.ok) await unixRes.value.close()
    }
  })

  it('hardens errorMessage against non-string/prototype codes and emits path-free internal guard codes', async () => {
    const warnings: string[] = []
    const root = makeTempDir()
    const canaryDir = join(root, 'secret-canary-path')
    mkdirSync(canaryDir, { recursive: true, mode: 0o700 })

    // 1) Non-string codes and prototype keys fall back to generic message.
    const causes: unknown[] = [
      Object.assign(new Error('leak /Users/secret-canary'), { code: 12345 }),
      Object.assign(new Error('leak /Users/secret-canary'), { code: '__proto__' }),
      Object.assign(new Error('leak /Users/secret-canary'), { code: 'constructor' }),
      Object.assign(new Error('leak /Users/secret-canary'), { code: { toString: () => 'ENOSPC' } })
    ]
    let idx = 0
    const customAudit = createSecurityAuditLogger({
      logsDir: canaryDir,
      writer: async () => {
        throw causes[idx++]
      },
      onWarning: (msg) => warnings.push(msg)
    })
    for (let i = 0; i < causes.length; i += 1) {
      const res = await customAudit.record({
        actionClass: 'privilege_increase',
        category: 'test',
        action: `bad.code.${i}`,
        outcome: 'allowed',
        subject: 'local:admin',
        target: 'test'
      })
      expect(res.ok).toBe(false)
      expect(res.error).toBe('Audit log write failed')
    }
    expect(JSON.stringify(warnings)).not.toContain('secret-canary')

    // 2) Forbidden shared dir -> AUDIT_FORBIDDEN_DIR without leaking path.
    const forbiddenWarnings: string[] = []
    const forbiddenAudit = createSecurityAuditLogger({
      logsDir: '/tmp',
      onWarning: (msg) => forbiddenWarnings.push(msg)
    })
    const forbiddenRes = await forbiddenAudit.record({
      actionClass: 'privilege_increase',
      category: 'test',
      action: 'forbidden.dir',
      outcome: 'allowed',
      subject: 'local:admin',
      target: 'test'
    })
    expect(forbiddenRes.ok).toBe(false)
    expect(forbiddenRes.error).toBe('AUDIT_FORBIDDEN_DIR')
    expect(forbiddenWarnings[0]).toContain('AUDIT_FORBIDDEN_DIR')
    expect(forbiddenWarnings[0]).not.toContain('/tmp')

    // 3) Symlinked audit target -> AUDIT_SYMLINK_REJECTED without leaking canary path.
    const victim = join(root, 'victim-secret-canary.txt')
    writeFileSync(victim, 'KEEP\n', { mode: 0o600 })
    const symlinkTarget = join(canaryDir, SECURITY_AUDIT_FILENAME)
    symlinkSync(victim, symlinkTarget)
    const symlinkWarnings: string[] = []
    const symlinkAudit = createSecurityAuditLogger({
      logsDir: canaryDir,
      onWarning: (msg) => symlinkWarnings.push(msg)
    })
    const symlinkRes = await symlinkAudit.record({
      actionClass: 'privilege_increase',
      category: 'test',
      action: 'symlink.target',
      outcome: 'allowed',
      subject: 'local:admin',
      target: 'test'
    })
    expect(symlinkRes.ok).toBe(false)
    expect(symlinkRes.error).toBe('AUDIT_SYMLINK_REJECTED')
    expect(symlinkWarnings[0]).toContain('AUDIT_SYMLINK_REJECTED')
    expect(symlinkWarnings[0]).not.toContain('secret-canary')

    // 4) Short write (0 bytes) -> AUDIT_SHORT_WRITE.
    const shortDir = join(root, 'short-logs')
    mkdirSync(shortDir, { recursive: true, mode: 0o700 })
    const fakeStat = statSync(shortDir)
    const fakeFileStat = {
      ...fakeStat,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      size: 0,
      uid: fakeStat.uid,
      mode: 0o100600
    } as unknown as Stats
    const shortFs: SecurityAuditFs = {
      mkdir: async () => undefined,
      lstat: async (p) =>
        p === shortDir
          ? ({ ...fakeStat, isSymbolicLink: () => false, isDirectory: () => true, uid: fakeStat.uid, mode: 0o40700 } as unknown as Stats)
          : (() => {
              const e = new Error('ENOENT') as NodeJS.ErrnoException
              e.code = 'ENOENT'
              throw e
            })(),
      realpath: async (p) => p,
      chmod: async () => undefined,
      open: async () => ({
        write: async () => ({ bytesWritten: 0 }),
        stat: async () => fakeFileStat,
        chmod: async () => undefined,
        close: async () => undefined
      }),
      readdir: async () => [],
      rename: async () => undefined,
      unlink: async () => undefined
    }
    const shortAudit = createSecurityAuditLogger({
      logsDir: shortDir,
      fs: shortFs,
      onWarning: () => {}
    })
    const shortRes = await shortAudit.record({
      actionClass: 'privilege_increase',
      category: 'test',
      action: 'short.write',
      outcome: 'allowed',
      subject: 'local:admin',
      target: 'test'
    })
    expect(shortRes.ok).toBe(false)
    expect(shortRes.error).toBe('AUDIT_SHORT_WRITE')
  })

  it('recomputes approveResource.safetyMode right before commit recheckAuthorization in agent.approve', async () => {
    const root = makeTempDir()
    let releaseAudit!: () => void
    const auditStarted = new Promise<void>((resolve) => {
      releaseAudit = resolve
    })
    let finishAudit!: () => void
    const auditGate = new Promise<void>((resolve) => {
      finishAudit = resolve
    })
    const audit = createSecurityAuditLogger({
      logsDir: join(root, 'logs'),
      writer: async () => {
        releaseAudit()
        await auditGate
      },
      onWarning: () => {}
    })

    let currentSafetyMode: 'default' | 'bypass' = 'default'
    const approveSpy = vi.fn().mockResolvedValue({ ok: true, value: undefined })
    const conn = {
      id: 'remote-dev-1',
      transport: 'ws' as const,
      clientKind: 'remote' as const,
      deviceId: 'dev_restricted',
      fullTrust: false,
      deviceCapabilities: { ...DEFAULT_DEVICE_CAPABILITIES, approvalStandard: true, approvalHighRisk: true },
      capabilities: CLIENT_CAPABILITIES,
      sendFrame: () => true,
      sendEvent: () => true,
      sendPtyData: () => true,
      close: () => {}
    }
    const ctx = {
      deps: {
        securityAudit: audit,
        sessionService: {
          getSession: () => ({
            sessionId: 'sess_1' as SessionId,
            workspaceId: 'ws_1' as WorkspaceId,
            cwd: '/tmp/ws',
            agentMode: 'structured',
            agentKind: 'codex',
            management: 'active',
            status: 'waiting_approval',
            capabilities: ['approve'],
            launch: { safetyMode: currentSafetyMode }
          })
        },
        agentSupervisor: {
          approve: approveSpy,
          getPendingApproval: () => ({
            event: {
              type: 'approval.requested',
              requestId: 'req_1',
              action: 'read',
              title: 'Read file'
            }
          }),
          hasLiveSession: () => false
        },
        eventBus: { publish: vi.fn(), subscribe: () => () => {} }
      },
      connections: new Map(),
      control: {},
      withApprovals: (s: unknown) => s,
      denied: () => undefined,
      releaseFlow: () => {},
      detach: () => ({ ok: true, value: undefined })
    } as unknown as DispatcherContext

    const agentHandlers = createAgentHandlers(ctx).methods
    const pending = agentHandlers[RPC_METHOD.AGENT_APPROVE]!({
      id: 'approve_toctou',
      method: RPC_METHOD.AGENT_APPROVE,
      params: { sessionId: 'sess_1', requestId: 'req_1', decision: 'allow' },
      conn,
      state: { conn, attachedPtySessions: new Set(), agentSubscriptions: {} as never },
      remote: true
    })

    await auditStarted
    // Session switches to bypass while the async audit write is in flight.
    currentSafetyMode = 'bypass'
    finishAudit()

    const res = await pending
    expect(res).toMatchObject({ error: { code: 'UNAUTHORIZED' } })
    expect(approveSpy).not.toHaveBeenCalled()
  })

  it('pushes hub.changed and node.changed when daemon audit persistence first degrades', async () => {
    const { startHarborDaemon } = await import('../../server/bootstrap/index.js')
    const { WebSocket } = await import('ws')
    const { decodeJsonPayload, FrameDecoder } = await import('@harbor/contracts')
    const harborHome = makeTempDir()
    const logsDir = join(harborHome, 'data', 'logs')
    mkdirSync(logsDir, { recursive: true, mode: 0o700 })
    const victim = join(harborHome, 'victim.log')
    writeFileSync(victim, 'KEEP\n', { mode: 0o600 })

    const daemon = await startHarborDaemon({
      harborHome,
      wsHost: '127.0.0.1',
      wsPort: 0,
      processHost: 'inline',
      nodeLoopbackOnly: true,
      lanLoopbackOnly: true
    })
    const events: Array<{ kind?: string; payload?: { type?: string } }> = []
    let ws: InstanceType<typeof WebSocket> | undefined
    try {
      const token = readFileSync(join(harborHome, 'run', 'daemon.token'), 'utf8').trim()
      ws = new WebSocket(daemon.metadata.wsUrl)
      const decoder = new FrameDecoder()
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => {
          const hello = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
            id: 'h1',
            method: RPC_METHOD.HELLO,
            params: {
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: PROTOCOL_VERSION,
              token,
              clientKind: 'frontend',
              capabilities: [...CLIENT_CAPABILITIES]
            }
          })
          if (!hello.ok) return reject(new Error('encode hello failed'))
          ws!.send(hello.value)
        })
        ws!.on('message', (raw) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
          const decoded = decoder.push(new Uint8Array(buf))
          if (!decoded.ok) return
          for (const frame of decoded.value) {
            if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
              const res = decodeJsonPayload<{ id?: string }>(frame.payload)
              if (res.ok && res.value.id === 'h1') resolve()
            } else if (frame.kind === FRAME_KIND.CTRL_EVENT) {
              const ev = decodeJsonPayload<{ kind?: string; payload?: { type?: string } }>(frame.payload)
              if (ev.ok) events.push(ev.value)
            }
          }
        })
        ws!.once('error', reject)
      })
      // Now make data/logs/security-audit.jsonl a symlink after the WS client is subscribed,
      // and trigger an audited RPC so degradation happens live.
      const auditPath = join(logsDir, SECURITY_AUDIT_FILENAME)
      await vi.waitFor(() => expect(existsSync(auditPath)).toBe(true), { timeout: 2000 })
      rmSync(auditPath, { force: true })
      symlinkSync(victim, auditPath)
      const saveReq = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, {
        id: 'save_1',
        method: RPC_METHOD.SETTINGS_SAVE,
        params: { scope: 'global', id: '', version: 0, values: { safetyMode: 'bypass' } }
      })
      expect(saveReq.ok).toBe(true)
      if (saveReq.ok) ws.send(saveReq.value)
      await vi.waitFor(() => {
        expect(events.some((e) => e.kind === 'hub' && e.payload?.type === 'hub.changed')).toBe(true)
        expect(events.some((e) => e.kind === 'node' && e.payload?.type === 'node.changed')).toBe(true)
      }, { timeout: 3000 })
    } finally {
      ws?.close()
      await daemon.shutdown()
    }
  })

  it('drains in-flight audit writes on close() and ignores late records after close() to prevent shutdown ENOTEMPTY races', async () => {
    const root = makeTempDir()
    const logsDir = join(root, 'data', 'logs')
    let writesFinished = 0
    const audit = createSecurityAuditLogger({
      logsDir,
      onWarning: () => {},
      writer: async (line, filePath) => {
        await new Promise((r) => setTimeout(r, 35))
        const { mkdir: mkdirAsync, appendFile } = await import('node:fs/promises')
        await mkdirAsync(logsDir, { recursive: true, mode: 0o700 })
        await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 })
        writesFinished += 1
      }
    })

    // Fire-and-forget audit records simulating transport/dispatcher shutdown boundary
    void audit.record({
      actionClass: 'informational',
      category: 'transport_auth',
      action: 'unix.hello.authenticated',
      outcome: 'allowed',
      subject: 'local_admin',
      target: 'daemon.sock'
    })
    void audit.record({
      actionClass: 'informational',
      category: 'transport_auth',
      action: 'unix.hello.authenticated',
      outcome: 'allowed',
      subject: 'local_admin',
      target: 'daemon.sock'
    })

    expect(writesFinished).toBe(0)
    await audit.close()
    expect(writesFinished).toBe(2)

    // Remove the entire directory immediately after close()
    rmSync(join(root, 'data'), { recursive: true, force: true })
    expect(existsSync(join(root, 'data'))).toBe(false)

    // Late records after close() must NOT recreate data/logs or touch disk
    const lateOp = await audit.record({
      actionClass: 'informational',
      category: 'transport_auth',
      action: 'unix.hello.authenticated',
      outcome: 'allowed',
      subject: 'local_admin',
      target: 'daemon.sock'
    })
    expect(lateOp.ok).toBe(true)
    const latePriv = await audit.record({
      actionClass: 'privilege_increase',
      category: 'settings',
      action: 'settings.save',
      outcome: 'allowed',
      subject: 'local_admin',
      target: 'global'
    })
    expect(latePriv.ok).toBe(false)
    expect(latePriv.auditDegraded).toBe(true)
    expect(writesFinished).toBe(2)
    expect(existsSync(join(root, 'data'))).toBe(false)
  })
})
