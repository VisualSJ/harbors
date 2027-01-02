import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPOSITE_RPC_METHODS,
  computeE2eeTranscriptHash,
  createE2eeChannel,
  deriveE2eeSessionKeys,
  encodeFrame,
  encodeJsonFrame,
  encodePtyWritePayload,
  FRAME_KIND,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  nodeIdFromPublicKey,
  NON_RPC_AUTHZ_ACTIONS,
  PROTOCOL_VERSION,
  randomHex,
  resolveCompositeSubAction,
  RPC_METHOD,
  signE2eeTranscript,
  type HubEnvelopePayload
} from '@harbor/contracts'
import { RuntimeDiagnostics, type ChatAttachmentStore } from '@harbor/core'
import {
  authorizeAction,
  createDefaultAuthzPort,
  createDeviceRegistry
} from '../../server/auth/index.js'
import { openNodeWorkbench } from '../../server/bootstrap/internal/node-workbench.js'
import {
  createBrowserE2eeManager,
  type RemoteBrowserDispatcherBridge
} from '../../server/nodes/internal/browser-e2ee.js'
import { guardRequests } from '../../server/rpc-dispatcher/internal/requests.js'
import type { DispatcherTransportHandler } from '../../server/rpc-dispatcher/index.js'

describe('ADR-0021 unified personal-workbench authz engine: subjects & redlines', () => {
  it('enforces local_admin access while strictly confining clientKind === "hook" to agent.hook', () => {
    const localFrontend = { kind: 'local_admin' as const, clientKind: 'frontend' as const }
    expect(authorizeAction({ subject: localFrontend, action: RPC_METHOD.WORKSPACE_LIST }).allowed).toBe(true)
    expect(authorizeAction({ subject: localFrontend, action: RPC_METHOD.DAEMON_SHUTDOWN }).allowed).toBe(true)
    expect(authorizeAction({ subject: localFrontend, action: NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE }).allowed).toBe(true)

    // Redline 2: clientKind === 'hook' can ONLY call agent.hook!
    const hookSubject = { kind: 'local_admin' as const, clientKind: 'hook' as const }
    expect(authorizeAction({ subject: hookSubject, action: RPC_METHOD.AGENT_HOOK }).allowed).toBe(true)
    for (const forbidden of [
      RPC_METHOD.WORKSPACE_LIST,
      RPC_METHOD.AGENT_SEND_TURN,
      RPC_METHOD.AGENT_APPROVE,
      RPC_METHOD.SETTINGS_SAVE,
      RPC_METHOD.DAEMON_SHUTDOWN,
      NON_RPC_AUTHZ_ACTIONS.PTY_WRITE,
      NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE
    ]) {
      expect(authorizeAction({ subject: hookSubject, action: forbidden })).toMatchObject({
        allowed: false,
        code: 'LOCAL_ONLY'
      })
    }
  })

  it('enforces managed_agent isolation against self-approval, global settings/plugins/hub/daemon, and leaf worker spawning', () => {
    const managedBot = {
      kind: 'managed_agent' as const,
      sessionId: 'sess_bot_1',
      botId: 'bot_1',
      isGenuineBotCaller: true
    }
    const managedLeaf = {
      kind: 'managed_agent' as const,
      sessionId: 'sess_worker_1',
      workerOwner: 'bot_1',
      isLeafWorker: true
    }

    // Permitted personal read / delegation sub-actions
    expect(authorizeAction({ subject: managedBot, action: RPC_METHOD.WORKSPACE_LIST }).allowed).toBe(true)
    expect(authorizeAction({ subject: managedBot, action: RPC_METHOD.AGENT_CATALOG }).allowed).toBe(true)
    expect(
      authorizeAction({ subject: managedBot, action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'list' } }).allowed
    ).toBe(true)
    expect(authorizeAction({ subject: managedBot, action: RPC_METHOD.TASK_LIST }).allowed).toBe(true)
    expect(authorizeAction({ subject: managedBot, action: RPC_METHOD.WORKER_START }).allowed).toBe(true)
    expect(authorizeAction({ subject: managedLeaf, action: RPC_METHOD.WORKER_START }).allowed).toBe(false)
    expect(authorizeAction({ subject: managedLeaf, action: RPC_METHOD.TERMINAL_CREATE }).allowed).toBe(false)
    expect(authorizeAction({ subject: managedLeaf, action: RPC_METHOD.WORKSPACE_REMOVE }).allowed).toBe(false)

    for (const action of ['reload', 'checkUpdates']) {
      for (const subject of [managedBot, managedLeaf]) {
        expect(authorizeAction({ subject, action: RPC_METHOD.AGENT_PLUGINS, params: { action } }).allowed).toBe(true)
      }
    }

    const plain = { name: 'Review', purpose: 'Review docs' }
    const create = { action: RPC_METHOD.BOT_CREATE, params: plain }
    expect(authorizeAction({ subject: managedBot, ...create }).allowed).toBe(true)
    for (const subject of [managedLeaf, { ...managedBot, isSideChat: true }, { ...managedBot, sessionId: '' }]) {
      expect(authorizeAction({ subject, ...create }).allowed).toBe(false)
    }
    for (const extra of [{ safetyMode: 'bypass' }, { nativeLaunchMode: { value: 'Turbo' } },
      { agentKind: 'other' }, { host: 'peer' }, { fromBotSession: 'someone' }]) {
      expect(authorizeAction({ subject: managedBot, ...create, params: { ...plain, ...extra } }).allowed).toBe(false)
    }

    // Redline 1: Even genuine Bot managed agents MUST NOT self-approve, mutate global/bot settings/plugins/hub/daemon, or request bypass
    const blocked: ReadonlyArray<{ action: string; params?: Record<string, unknown> }> = [
      { action: RPC_METHOD.AGENT_APPROVE, params: { sessionId: 'sess_bot_1', requestId: 'r1', decision: 'allow' } },
      { action: RPC_METHOD.SETTINGS_SAVE, params: { scope: 'global', id: '', values: { safetyMode: 'bypass' } } },
      { action: RPC_METHOD.AGENT_SET_CONFIG, params: { sessionId: 'sess_bot_1', configId: 'mode', value: 'bypass' } },
      { action: RPC_METHOD.AGENT_CREATE, params: { safetyMode: 'bypass' } },
      { action: RPC_METHOD.BOT_CREATE },
      { action: RPC_METHOD.BOT_UPDATE },
      { action: RPC_METHOD.BOT_REMOVE },
      { action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'checkUpdates', registryUrl: 'https://other.invalid' } },
      { action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'installLink' } },
      { action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'uninstall' } },
      { action: RPC_METHOD.HUB_MANAGE, params: { action: 'setLan', enabled: true } },
      { action: RPC_METHOD.NODE_MANAGE, params: { action: 'revoke', nodeId: 'a'.repeat(64) } },
      { action: RPC_METHOD.DAEMON_SHUTDOWN },
      { action: RPC_METHOD.TASK_CHANGE, params: { action: 'delete', id: 't1' } },
      { action: RPC_METHOD.TASK_CHANGE, params: { action: 'complete', id: 't1', endRecurrence: true } },
      { action: NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE }
    ]
    for (const tc of blocked) {
      const res = authorizeAction({ subject: managedBot, action: tc.action, params: tc.params })
      expect(res.allowed, `Expected managed_agent denied on ${tc.action}`).toBe(false)
    }
  })

  it('grants paired personal remote_device full workbench access while blocking local_only actions and untrusted devices', () => {
    const pairedDevice = { kind: 'remote_device' as const, deviceId: 'dev-paired', trusted: true }
    const untrustedDevice = { kind: 'remote_device' as const, deviceId: 'dev-revoked', trusted: false }

    for (const allowed of [
      { action: RPC_METHOD.WORKSPACE_LIST },
      { action: RPC_METHOD.AGENT_SEND_TURN },
      { action: RPC_METHOD.AGENT_APPROVE, params: { decision: 'allow' } },
      { action: RPC_METHOD.AGENT_CREATE, params: { safetyMode: 'bypass' } },
      { action: RPC_METHOD.AGENT_SET_CONFIG, params: { configId: 'mode', value: 'bypass' } },
      { action: RPC_METHOD.SETTINGS_SAVE, params: { values: { safetyMode: 'bypass' } } },
      { action: RPC_METHOD.BOT_UPDATE, params: { safetyMode: 'bypass' } },
      { action: RPC_METHOD.HUB_MANAGE, params: { action: 'createInvite' } },
      { action: RPC_METHOD.NODE_STATUS },
      { action: RPC_METHOD.NODE_CALL, params: { input: { op: 'workbench' } } },
      { action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'installLink' } },
      { action: RPC_METHOD.TERMINAL_CREATE },
      { action: NON_RPC_AUTHZ_ACTIONS.PTY_WRITE },
      { action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_UPLOAD }
    ]) {
      expect(
        authorizeAction({ subject: pairedDevice, action: allowed.action, params: allowed.params }),
        `Expected paired remote_device allowed on ${allowed.action}`
      ).toMatchObject({ allowed: true, code: 'ALLOWED' })

      expect(
        authorizeAction({ subject: untrustedDevice, action: allowed.action, params: allowed.params }),
        `Expected untrusted remote_device denied on ${allowed.action}`
      ).toMatchObject({ allowed: false, code: 'DEVICE_DENIED' })
    }

    // Local-OS / loopback-only endpoints remain local_only
    for (const localOnly of [
      RPC_METHOD.AGENT_HOOK,
      RPC_METHOD.DAEMON_SHUTDOWN,
      NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE
    ]) {
      expect(authorizeAction({ subject: pairedDevice, action: localOnly })).toMatchObject({
        allowed: false,
        code: 'LOCAL_ONLY'
      })
    }
  })

  it('grants paired personal peer_node direct workbench access, blocks multi-hop node.call, and gates taskSync by syncTasks', () => {
    const pairedPeer = { kind: 'peer_node' as const, nodeId: 'peer-1', trusted: true, syncTasks: false }
    const syncPeer = { kind: 'peer_node' as const, nodeId: 'peer-2', trusted: true, syncTasks: true }
    const pausedPeer = { kind: 'peer_node' as const, nodeId: 'peer-3', trusted: false, syncTasks: true }

    expect(authorizeAction({ subject: pairedPeer, action: RPC_METHOD.AGENT_SEND_TURN }).allowed).toBe(true)
    expect(
      authorizeAction({
        subject: pairedPeer,
        action: RPC_METHOD.AGENT_SET_CONFIG,
        params: { configId: 'mode', value: 'bypass' }
      }).allowed
    ).toBe(true)
    expect(authorizeAction({ subject: pausedPeer, action: RPC_METHOD.WORKSPACE_LIST })).toMatchObject({
      allowed: false,
      code: 'PEER_DENIED'
    })

    // Transitive multi-hop node.call is forbidden on inbound peer links
    for (const op of ['list', 'send', 'delegate', 'task', 'workbench'] as const) {
      expect(
        authorizeAction({
          subject: syncPeer,
          action: RPC_METHOD.NODE_CALL,
          params: { input: { op } }
        })
      ).toMatchObject({ allowed: false, code: 'PEER_DENIED' })
    }

    // Bilateral taskSync requires syncTasks=true AND trusted=true
    expect(
      authorizeAction({
        subject: pairedPeer,
        action: RPC_METHOD.NODE_CALL,
        params: { input: { op: 'taskSync' } }
      })
    ).toMatchObject({ allowed: false, code: 'PEER_DENIED' })
    expect(
      authorizeAction({
        subject: syncPeer,
        action: RPC_METHOD.NODE_CALL,
        params: { input: { op: 'taskSync' } }
      }).allowed
    ).toBe(true)
    expect(
      authorizeAction({
        subject: pausedPeer,
        action: RPC_METHOD.NODE_CALL,
        params: { input: { op: 'taskSync' } }
      })
    ).toMatchObject({ allowed: false, code: 'PEER_DENIED' })
  })
})

describe('Composite RPC sub-action resolution and non-RPC coverage', () => {
  it('covers all 6 composite RPC methods and fails closed with POLICY_MISSING on unknown methods or sub-actions', () => {
    expect(COMPOSITE_RPC_METHODS).toHaveLength(6)

    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'comment' })?.rule.access).toBe('personal')
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'runNow' })?.rule.access).toBe('personal')
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'unknownOp' })).toBeNull()

    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'read' })?.rule.isWrite).toBe(false)
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'save' })?.rule.isWrite).toBe(true)
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'purge' })).toBeNull()

    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, {})?.subAction).toBe('standard')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { sideOfSessionId: 's1' })?.subAction).toBe('side')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { createdByBotId: 'b1' })?.subAction).toBe('worker')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { safetyMode: 'godmode' })).toBeNull()

    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'model', value: 'gpt-5' })?.subAction).toBe('option')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'plan' })?.subAction).toBe('mode')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'bypass' })?.subAction).toBe('bypass')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, {
      configId: 'mode', value: 'local', selection: { type: 'custom', adapter: 'plugin', value: 'local' }
    })?.subAction).toBe('bypass')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'invalid' })).toBeNull()
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'shell_escape', value: '1' })).toBeNull()

    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'workbench' } })?.rule.access).toBe('personal')
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'taskSync' } })?.rule.access).toBe('sync_tasks')
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'execShell' } })).toBeNull()

    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, {})?.subAction).toBe('list')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'installLink' })?.rule.access).toBe('personal')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'arbitrary' })).toBeNull()

    const pairedDevice = { kind: 'remote_device' as const, deviceId: 'dev-1', trusted: true }
    expect(authorizeAction({ subject: pairedDevice, action: 'evil.unregisteredMethod' })).toMatchObject({
      allowed: false,
      code: 'POLICY_MISSING'
    })
    expect(
      authorizeAction({ subject: pairedDevice, action: RPC_METHOD.TASK_CHANGE, params: { action: 'sudoRun' } })
    ).toMatchObject({ allowed: false, code: 'POLICY_MISSING' })
    expect(authorizeAction({ subject: pairedDevice, action: RPC_METHOD.MEMORY, params: {} })).toMatchObject({
      allowed: false,
      code: 'POLICY_MISSING'
    })
  })

  it('covers all 9 NON_RPC_AUTHZ_ACTIONS', () => {
    expect(Object.values(NON_RPC_AUTHZ_ACTIONS).sort()).toEqual([
      'attachment.read',
      'attachment.upload',
      'event.subscribe',
      'http.localImage',
      'pty.data',
      'pty.fencedWrite',
      'pty.flow',
      'pty.read',
      'pty.write'
    ])
  })
})

describe('Entrypoint integration: browser-e2ee, requests, node-workbench', () => {
  it.each([false, true])('browser-e2ee admits only paired devices (paired=%s) and immediately kicks on revoke', async (paired) => {
    const hostKey = generateEd25519KeyPair()
    const deviceKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const deviceId = nodeIdFromPublicKey(deviceKey.publicKey)
    const devices = createDeviceRegistry(':memory:', () => {}, () => {})
    if (paired) {
      devices.approvePublicKey({
        publicKey: deviceKey.publicKey,
        name: 'Test Phone',
        hubId: 'lan',
        hubName: 'LAN'
      })
    }

    const onRpcRequest = vi.fn(async (_conn, req) => ({ id: req.id, result: { ok: true } }))
    const onPtyWrite = vi.fn()
    const bridge: RemoteBrowserDispatcherBridge = {
      bootId: 'boot-sec',
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onRpcRequest,
      onPtyWrite,
      onPtyFencedWrite: vi.fn(),
      onPtyFlow: vi.fn(),
      transferAttachment: vi.fn(() => ({ ok: true }))
    }

    const relays: Array<{ payload: HubEnvelopePayload }> = []
    const mgr = createBrowserE2eeManager({
      identity: { nodeId: hostId, publicKey: hostKey.publicKey, secretKey: hostKey.secretKey },
      devices,
      bridge,
      authz: createDefaultAuthzPort(),
      getLocalName: () => 'Host',
      getHubName: () => 'LAN',
      verifyAndBindInvite: () => false,
      consumeInvite: () => {},
      sendRelay(_hub, _to, _ch, payload) {
        relays.push({ payload })
        return true
      },
      onQueueSasApproval: () => {},
      onAuthPolicyChanged: () => {}
    })

    const channelId = 'ch-sec-1'
    const clientEph = generateX25519KeyPair()
    const clientNonce = randomHex(32)
    mgr.handleRelay('lan', deviceId, channelId, {
      kind: 'e2ee.init',
      initiatorKind: 'device',
      initiatorPublicKey: deviceKey.publicKey,
      ephPublicKey: clientEph.publicKey,
      nonce: clientNonce,
      transcriptVersion: 2,
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: COMPAT_PROTOCOL_VERSION,
      capabilities: [...CLIENT_CAPABILITIES],
      action: 'status'
    })
    const resp = relays.find((r) => r.payload.kind === 'e2ee.resp')!.payload
    if (resp.kind !== 'e2ee.resp') throw new Error('Expected e2ee.resp')
    const transcriptHash = computeE2eeTranscriptHash({
      version: 2,
      initiatorId: deviceId,
      initiatorPublicKey: deviceKey.publicKey,
      initiatorEphPublicKey: clientEph.publicKey,
      initiatorNonce: clientNonce,
      responderNodeId: hostId,
      responderPublicKey: hostKey.publicKey,
      responderEphPublicKey: resp.ephPublicKey,
      responderNonce: resp.nonce,
      initiatorKind: 'device',
      channelId,
      canonicalHubKey: resp.canonicalHubKey,
      compatTag: resp.compatTag,
      wireVersion: resp.wireVersion,
      effectiveCapabilities: resp.capabilities
    })
    const clientKeys = deriveE2eeSessionKeys('initiator', clientEph.secretKey, resp.ephPublicKey, transcriptHash)
    if (!clientKeys.ok) throw new Error('Key derivation failed')
    const clientChannel = createE2eeChannel({
      channelId,
      role: 'initiator',
      sendKey: clientKeys.value.sendKey,
      recvKey: clientKeys.value.recvKey
    })
    mgr.handleRelay('lan', deviceId, channelId, {
      kind: 'e2ee.auth',
      signature: signE2eeTranscript('initiator', transcriptHash, deviceKey.secretKey)
    })

    if (!paired) {
      expect(relays.some(({ payload }) => payload.kind === 'e2ee.state' && payload.state === 'unpaired')).toBe(true)
      expect(bridge.onConnect).not.toHaveBeenCalled()
      devices.close()
      return
    }

    const sendRpc = (id: string, method: string, params: Record<string, unknown> = {}) => {
      const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ, { id, method, params })
      if (!encoded.ok) throw new Error('encode failed')
      const sealed = clientChannel.seal(encoded.value)
      mgr.handleRelay('lan', deviceId, channelId, {
        kind: 'e2ee.frame',
        seq: sealed.seq,
        data: sealed.data
      })
    }

    sendRpc('h1', RPC_METHOD.HELLO, {
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: PROTOCOL_VERSION,
      token: 'unused',
      clientKind: 'remote',
      capabilities: [...CLIENT_CAPABILITIES]
    })
    await Promise.resolve()

    // Unknown method and local_only method must be blocked immediately before reaching bridge.onRpcRequest
    sendRpc('u1', 'security.unknownEvilMethod', {})
    sendRpc('loc1', RPC_METHOD.DAEMON_SHUTDOWN, {})
    // Paired personal device RPCs & PTY writes succeed directly
    sendRpc('m1', RPC_METHOD.MEMORY, { action: 'read', bot: 'b1' })
    sendRpc('m2', RPC_METHOD.MEMORY, { action: 'save', bot: 'b1', text: 'note' })
    sendRpc('w1', RPC_METHOD.WORKSPACE_DIRECTORIES, {})
    sendRpc('b1', RPC_METHOD.AGENT_CREATE, { safetyMode: 'bypass' })

    const ptyFrame = encodeFrame(FRAME_KIND.PTY_WRITE, encodePtyWritePayload('term-1', new Uint8Array([65])))
    if (!ptyFrame.ok) throw new Error('pty encode failed')
    const sealedPty = clientChannel.seal(ptyFrame.value)
    mgr.handleRelay('lan', deviceId, channelId, {
      kind: 'e2ee.frame',
      seq: sealedPty.seq,
      data: sealedPty.data
    })

    await vi.waitFor(() => {
      expect(relays.filter((r) => r.payload.kind === 'e2ee.frame').length).toBeGreaterThanOrEqual(7)
    })

    expect(onRpcRequest.mock.calls.map(([, req]) => req.id)).toEqual(['m1', 'm2', 'w1', 'b1'])
    expect(onPtyWrite).toHaveBeenCalledOnce()

    // Immediate revocation closes channel and blocks further frames
    devices.revoke(deviceId)
    sendRpc('revoked', RPC_METHOD.HUB_STATUS)
    await vi.waitFor(() => expect(relays.some(({ payload }) => payload.kind === 'e2ee.close')).toBe(true))
    expect(onRpcRequest.mock.calls.map(([, req]) => req.id)).not.toContain('revoked')
    devices.close()
  })

  it('guardRequests blocks untrusted devices, non-hook calls from hook connections, and restricted managed-agent calls', async () => {
    const diagnostics = new RuntimeDiagnostics()
    const dispatch = vi.fn(async (_conn, req) => ({ id: req.id, result: { ok: true } }))
    const guarded = guardRequests(
      diagnostics,
      () => ({ connections: 1, sessions: 0, subscriptions: 0 }),
      dispatch,
      createDefaultAuthzPort()
    )

    const untrustedRemote = { id: 'r1', deviceId: 'dev1', clientKind: 'remote', trusted: false }
    expect(
      (await guarded(untrustedRemote, { id: '1', method: RPC_METHOD.MEMORY, params: { bot: 'b1', action: 'read' } }))
        .error?.code
    ).toBe('UNAUTHORIZED')
    expect((await guarded(untrustedRemote, { id: '2', method: 'totally.unknown', params: {} })).error?.code).toBe(
      'NOT_FOUND'
    )

    const trustedRemote = { id: 'r2', deviceId: 'dev2', clientKind: 'remote', trusted: true }
    expect(
      (await guarded(trustedRemote, { id: '3', method: RPC_METHOD.MEMORY, params: { bot: 'b1', action: 'save', text: 'x' } }))
        .result
    ).toEqual({ ok: true })
    expect(
      (await guarded(trustedRemote, { id: '4', method: RPC_METHOD.WORKSPACE_DIRECTORIES, params: {} })).result
    ).toEqual({ ok: true })
    expect((await guarded(trustedRemote, { id: '5', method: RPC_METHOD.DAEMON_SHUTDOWN, params: {} })).error?.code).toBe(
      'UNAUTHORIZED'
    )

    const hookConn = { id: 'h1', clientKind: 'hook' }
    expect((await guarded(hookConn, { id: '6', method: RPC_METHOD.AGENT_HOOK, params: {} })).result).toEqual({
      ok: true
    })
    expect((await guarded(hookConn, { id: '7', method: RPC_METHOD.WORKSPACE_LIST, params: {} })).error?.code).toBe(
      'UNAUTHORIZED'
    )
    diagnostics.dispose()
  })

  it('node-workbench fails closed on unknown actions, local_only actions, multi-hop node.call, and untrusted peers', async () => {
    const handler: DispatcherTransportHandler = {
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
      onRpcRequest: vi.fn(async (_conn, req) => ({ id: req.id, result: { ok: true } })),
      onPtyWrite: vi.fn(),
      onPtyFencedWrite: vi.fn(),
      onPtyFlow: vi.fn()
    }
    const wb = openNodeWorkbench(
      handler,
      'peer-node-1',
      () => {},
      { isActive: () => false, read: () => null, save: () => null } as unknown as ChatAttachmentStore,
      { authz: createDefaultAuthzPort(), trusted: true }
    )

    const unknownRes = (await wb.call({
      op: 'workbench',
      method: 'evil.undeclaredAction' as never,
      params: {}
    })) as { error?: { code: string } }
    expect(unknownRes.error?.code).toBe('UNAUTHORIZED')

    const localOnlyRes = (await wb.call({
      op: 'workbench',
      method: 'daemon.shutdown' as never,
      params: {}
    })) as { error?: { code: string } }
    expect(localOnlyRes.error?.code).toBe('UNAUTHORIZED')

    const multiHopRes = (await wb.call({
      op: 'workbench',
      method: 'node.call' as never,
      params: { nodeId: 'c'.repeat(64), input: { op: 'list' } }
    })) as { error?: { code: string } }
    expect(multiHopRes.error?.code).toBe('UNAUTHORIZED')

    expect(handler.onRpcRequest).not.toHaveBeenCalled()

    // Untrusted peer is blocked even on workspace.list
    wb.updateAuthz({ trusted: false })
    const untrustedRes = (await wb.call({
      op: 'workbench',
      method: 'workspace.list',
      params: {}
    })) as { error?: { code: string } }
    expect(untrustedRes.error?.code).toBe('UNAUTHORIZED')
    expect(handler.onRpcRequest).not.toHaveBeenCalled()
    wb.close()
  })
})
