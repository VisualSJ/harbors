import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPOSITE_RPC_METHODS,
  computeE2eeTranscriptHash,
  computeEffectiveCapabilities,
  createE2eeChannel,
  DEFAULT_DEVICE_CAPABILITIES,
  DENY_ALL_DEVICE_CAPABILITIES,
  deriveE2eeSessionKeys,
  DEVICE_CAPABILITIES,
  DeviceCapabilitiesSchema,
  encodeFrame,
  encodeJsonFrame,
  encodePtyWritePayload,
  FRAME_KIND,
  FULL_DEVICE_CAPABILITIES,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  intersectDeviceCapabilities,
  nodeIdFromPublicKey,
  NON_RPC_AUTHZ_ACTIONS,
  PROTOCOL_VERSION,
  randomHex,
  READ_ONLY_DEVICE_CAPABILITIES,
  resolveCompositeSubAction,
  RPC_METHOD,
  signE2eeTranscript,
  type DeviceCapabilities,
  type DeviceCapability,
  type HubEnvelopePayload,
  type PeerEffectiveGrant
} from '@harbor/contracts'
import { RuntimeDiagnostics, type ChatAttachmentStore } from '@harbor/core'
import {
  authorizeAction,
  checkDangerousBypassSwitch,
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

function onlyCap(cap: DeviceCapability): DeviceCapabilities {
  return { ...DENY_ALL_DEVICE_CAPABILITIES, [cap]: true }
}

function remoteWith(caps: Partial<DeviceCapabilities> | null) {
  return {
    kind: 'remote_device' as const,
    deviceId: 'dev-test-1',
    capabilities: caps
  }
}

describe('M2.1 unified authz contracts and presets', () => {
  it('defines exactly 11 atomic capabilities and validates strict presets', () => {
    expect(DEVICE_CAPABILITIES).toEqual([
      'workspaceRead',
      'agentChat',
      'taskRead',
      'taskWrite',
      'taskExecute',
      'approvalStandard',
      'approvalHighRisk',
      'terminalRead',
      'terminalControl',
      'adminSettings',
      'multiHost'
    ])
    expect(DeviceCapabilitiesSchema.parse(DEFAULT_DEVICE_CAPABILITIES)).toEqual({
      workspaceRead: true,
      agentChat: true,
      taskRead: true,
      taskWrite: true,
      taskExecute: false,
      approvalStandard: true,
      approvalHighRisk: false,
      terminalRead: false,
      terminalControl: false,
      adminSettings: false,
      multiHost: false
    })
    expect(DeviceCapabilitiesSchema.parse(READ_ONLY_DEVICE_CAPABILITIES)).toEqual({
      ...DENY_ALL_DEVICE_CAPABILITIES,
      workspaceRead: true,
      taskRead: true
    })
  })

  it('intersects capabilities monotonically and treats missing/undefined as false', () => {
    const partialA: Partial<DeviceCapabilities> = { workspaceRead: true, taskWrite: true, multiHost: true }
    const partialB: Partial<DeviceCapabilities> = { workspaceRead: true, agentChat: true }
    expect(intersectDeviceCapabilities(partialA, partialB)).toEqual({
      ...DENY_ALL_DEVICE_CAPABILITIES,
      workspaceRead: true
    })
    expect(intersectDeviceCapabilities(FULL_DEVICE_CAPABILITIES, undefined)).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
    expect(intersectDeviceCapabilities(null, FULL_DEVICE_CAPABILITIES)).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
  })

  it('computes 4-layer intersection strictly fail-closed when any layer is missing', () => {
    const allLayers = {
      deviceGrant: FULL_DEVICE_CAPABILITIES,
      sourceForwardPolicy: { ...DEFAULT_DEVICE_CAPABILITIES, taskExecute: true },
      targetPeerGrant: { ...DEFAULT_DEVICE_CAPABILITIES, taskWrite: false, taskExecute: true },
      targetResourcePolicy: FULL_DEVICE_CAPABILITIES
    }
    const eff = computeEffectiveCapabilities(allLayers)
    expect(eff.workspaceRead).toBe(true)
    expect(eff.agentChat).toBe(true)
    expect(eff.taskExecute).toBe(true)
    expect(eff.taskWrite).toBe(false)
    expect(eff.adminSettings).toBe(false)
    expect(eff.terminalControl).toBe(false)

    // Missing ANY single layer => all false (fail-closed, denies all writes)
    expect(computeEffectiveCapabilities({ ...allLayers, deviceGrant: undefined })).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
    expect(computeEffectiveCapabilities({ ...allLayers, sourceForwardPolicy: undefined })).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
    expect(computeEffectiveCapabilities({ ...allLayers, targetPeerGrant: undefined })).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
    expect(computeEffectiveCapabilities({ ...allLayers, targetResourcePolicy: undefined })).toEqual(
      DENY_ALL_DEVICE_CAPABILITIES
    )
  })
})

describe('M2.1 authorizeAction: all 11 atomic device capabilities', () => {
  const cases: ReadonlyArray<{
    cap: DeviceCapability
    action: string
    params?: Record<string, unknown>
    resource?: { kind: 'session'; approvalRisk?: 'standard' | 'high' }
    alsoClear?: readonly DeviceCapability[]
  }> = [
    { cap: 'workspaceRead', action: RPC_METHOD.WORKSPACE_LIST },
    { cap: 'agentChat', action: RPC_METHOD.AGENT_SEND_TURN },
    { cap: 'taskRead', action: RPC_METHOD.TASK_LIST },
    { cap: 'taskWrite', action: RPC_METHOD.TASK_CHANGE, params: { action: 'edit' } },
    { cap: 'taskExecute', action: RPC_METHOD.TASK_CHANGE, params: { action: 'runNow' } },
    {
      cap: 'approvalStandard',
      action: RPC_METHOD.AGENT_APPROVE,
      params: { decision: 'allow' },
      resource: { kind: 'session', approvalRisk: 'standard' }
    },
    {
      cap: 'approvalHighRisk',
      action: RPC_METHOD.AGENT_APPROVE,
      params: { decision: 'allow' },
      resource: { kind: 'session', approvalRisk: 'high' }
    },
    { cap: 'terminalRead', action: RPC_METHOD.TERMINAL_ATTACH, alsoClear: ['terminalControl'] },
    { cap: 'terminalControl', action: RPC_METHOD.TERMINAL_CREATE },
    { cap: 'adminSettings', action: RPC_METHOD.SETTINGS_SAVE, params: { values: { safetyMode: 'default' } } },
    { cap: 'multiHost', action: RPC_METHOD.NODE_STATUS }
  ]

  for (const tc of cases) {
    it(`allows ${tc.action} with ${tc.cap}=true and denies with ${tc.cap}=false`, () => {
      const allowed = authorizeAction({
        subject: remoteWith(onlyCap(tc.cap)),
        action: tc.action,
        params: tc.params,
        resource: tc.resource
      })
      expect(allowed.allowed).toBe(true)
      expect(allowed.code).toBe('ALLOWED')

      const deniedCaps: DeviceCapabilities = { ...FULL_DEVICE_CAPABILITIES, [tc.cap]: false }
      for (const extra of tc.alsoClear ?? []) {
        (deniedCaps as Record<DeviceCapability, boolean>)[extra] = false
      }
      const denied = authorizeAction({
        subject: remoteWith(deniedCaps),
        action: tc.action,
        params: tc.params,
        resource: tc.resource
      })
      expect(denied.allowed).toBe(false)
      expect(denied.requiredCapability).toBe(tc.cap)
    })
  }
})

describe('M2.1 composite RPC sub-action resolution and authorization', () => {
  it('covers all 6 composite RPC methods and returns null on unknown sub-actions', () => {
    expect(COMPOSITE_RPC_METHODS).toHaveLength(6)

    // 1. task.change
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'comment' })?.rule.capability).toBe('taskWrite')
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'runNow' })?.rule.capability).toBe('taskExecute')
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'confirmMissedRun' })?.rule.capability).toBe('taskExecute')
    expect(resolveCompositeSubAction(RPC_METHOD.TASK_CHANGE, { action: 'unknownOp' })).toBeNull()

    // 2. memory.manage
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'read' })?.rule.capability).toBe('workspaceRead')
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'search' })?.rule.capability).toBe('workspaceRead')
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'save' })?.rule.capability).toBe('adminSettings')
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'delete' })?.rule.capability).toBe('adminSettings')
    expect(resolveCompositeSubAction(RPC_METHOD.MEMORY, { action: 'purge' })).toBeNull()

    // 3. agent.create
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, {})?.subAction).toBe('standard')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { sideOfSessionId: 's1' })?.subAction).toBe('side')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { createdByBotId: 'b1' })?.rule.capability).toBe('taskExecute')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { safetyMode: 'bypass' })?.rule.requestsBypass).toBe(true)
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_CREATE, { safetyMode: 'godmode' })).toBeNull()

    // 4. agent.setConfig
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'model', value: 'gpt-5' })?.subAction).toBe('option')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'plan' })?.subAction).toBe('mode')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'bypass' })?.rule.requestsBypass).toBe(true)
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'mode', value: 'invalid' })).toBeNull()
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_SET_CONFIG, { configId: 'shell_escape', value: '1' })).toBeNull()

    // 5. node.call
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'list' } })?.rule.allOfCapabilities).toEqual(['multiHost', 'workspaceRead'])
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'send' } })?.rule.allOfCapabilities).toEqual(['multiHost', 'agentChat'])
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'delegate' } })?.rule.allOfCapabilities).toEqual(['multiHost', 'taskExecute'])
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'taskSync' } })?.rule.access).toBe('sync_tasks')
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'task' } })?.rule.allOfCapabilities).toEqual(['multiHost', 'taskWrite'])
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'workbench' } })?.rule.allOfCapabilities).toEqual(['multiHost'])
    expect(resolveCompositeSubAction(RPC_METHOD.NODE_CALL, { input: { op: 'execShell' } })).toBeNull()

    // 6. agent.plugins
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, {})?.subAction).toBe('list')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'reload' })?.rule.capability).toBe('adminSettings')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'installLink' })?.rule.access).toBe('local_only')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'uninstall' })?.rule.access).toBe('local_only')
    expect(resolveCompositeSubAction(RPC_METHOD.AGENT_PLUGINS, { action: 'arbitrary' })).toBeNull()
  })

  it('denies unknown method and unknown sub-action with POLICY_MISSING', () => {
    const unknownMethod = authorizeAction({
      subject: remoteWith(FULL_DEVICE_CAPABILITIES),
      action: 'evil.unregisteredMethod'
    })
    expect(unknownMethod).toMatchObject({ allowed: false, code: 'POLICY_MISSING' })

    const unknownSubAction = authorizeAction({
      subject: remoteWith(FULL_DEVICE_CAPABILITIES),
      action: RPC_METHOD.TASK_CHANGE,
      params: { action: 'sudoRun' }
    })
    expect(unknownSubAction).toMatchObject({ allowed: false, code: 'POLICY_MISSING' })

    const missingSubAction = authorizeAction({
      subject: remoteWith(FULL_DEVICE_CAPABILITIES),
      action: RPC_METHOD.MEMORY,
      params: {}
    })
    expect(missingSubAction).toMatchObject({ allowed: false, code: 'POLICY_MISSING' })
  })

  it('grants confirmed personal devices management while keeping unknown and peer-only actions closed', () => {
    const subject = { ...remoteWith(FULL_DEVICE_CAPABILITIES), fullTrust: true }
    expect(authorizeAction({ subject, action: RPC_METHOD.HUB_MANAGE, params: { action: 'createInvite' } }).allowed).toBe(true)
    expect(authorizeAction({ subject, action: RPC_METHOD.AGENT_PLUGINS, params: { action: 'uninstall' } }).allowed).toBe(true)
    expect(authorizeAction({ subject, action: RPC_METHOD.AGENT_SET_CONFIG, params: { configId: 'mode', value: 'bypass' } }).allowed).toBe(true)
    expect(authorizeAction({ subject, action: 'unknown.unregistered' }).allowed).toBe(false)
    expect(authorizeAction({ subject: remoteWith(FULL_DEVICE_CAPABILITIES), action: RPC_METHOD.HUB_MANAGE, params: { action: 'createInvite' } }).allowed).toBe(false)
  })

  it('enforces local_only for agent.plugins installLink/uninstall even with FULL capabilities', () => {
    expect(
      authorizeAction({
        subject: remoteWith(FULL_DEVICE_CAPABILITIES),
        action: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'installLink' }
      })
    ).toMatchObject({ allowed: false, code: 'LOCAL_ONLY' })

    expect(
      authorizeAction({
        subject: remoteWith(FULL_DEVICE_CAPABILITIES),
        action: RPC_METHOD.AGENT_PLUGINS,
        params: { action: 'uninstall' }
      })
    ).toMatchObject({ allowed: false, code: 'LOCAL_ONLY' })
  })
})

describe('M2.1 non-RPC actions authorization', () => {
  it('covers all 10 NON_RPC_AUTHZ_ACTIONS', () => {
    expect(Object.values(NON_RPC_AUTHZ_ACTIONS).sort()).toEqual([
      'attachment.read',
      'attachment.upload',
      'event.subscribe',
      'http.localImage',
      'http.pluginAsset',
      'pty.data',
      'pty.fencedWrite',
      'pty.flow',
      'pty.read',
      'pty.write'
    ])

    expect(authorizeAction({ subject: remoteWith(onlyCap('agentChat')), action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_UPLOAD }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(READ_ONLY_DEVICE_CAPABILITIES), action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_UPLOAD }).allowed).toBe(false)

    expect(authorizeAction({ subject: remoteWith(onlyCap('workspaceRead')), action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_READ }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(onlyCap('agentChat')), action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_READ }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(DENY_ALL_DEVICE_CAPABILITIES), action: NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_READ }).allowed).toBe(false)

    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalRead')), action: NON_RPC_AUTHZ_ACTIONS.PTY_READ }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalRead')), action: NON_RPC_AUTHZ_ACTIONS.PTY_FLOW }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalRead')), action: NON_RPC_AUTHZ_ACTIONS.PTY_DATA }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalRead')), action: NON_RPC_AUTHZ_ACTIONS.PTY_WRITE }).allowed).toBe(false)
    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalRead')), action: NON_RPC_AUTHZ_ACTIONS.PTY_FENCED_WRITE }).allowed).toBe(false)

    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalControl')), action: NON_RPC_AUTHZ_ACTIONS.PTY_WRITE }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(onlyCap('terminalControl')), action: NON_RPC_AUTHZ_ACTIONS.PTY_FENCED_WRITE }).allowed).toBe(true)

    expect(authorizeAction({ subject: remoteWith(onlyCap('workspaceRead')), action: NON_RPC_AUTHZ_ACTIONS.EVENT_SUBSCRIBE }).allowed).toBe(true)
    expect(authorizeAction({ subject: remoteWith(DENY_ALL_DEVICE_CAPABILITIES), action: NON_RPC_AUTHZ_ACTIONS.EVENT_SUBSCRIBE }).allowed).toBe(false)

    // HTTP local resources are strictly local_only for remote devices
    expect(authorizeAction({ subject: remoteWith(FULL_DEVICE_CAPABILITIES), action: NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE })).toMatchObject({ allowed: false, code: 'LOCAL_ONLY' })
    expect(authorizeAction({ subject: remoteWith(FULL_DEVICE_CAPABILITIES), action: NON_RPC_AUTHZ_ACTIONS.HTTP_PLUGIN_ASSET })).toMatchObject({ allowed: false, code: 'LOCAL_ONLY' })

    // Local admin allowed for HTTP local resources
    expect(authorizeAction({ subject: { kind: 'local_admin' }, action: NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE }).allowed).toBe(true)
    expect(authorizeAction({ subject: { kind: 'local_admin' }, action: NON_RPC_AUTHZ_ACTIONS.HTTP_PLUGIN_ASSET }).allowed).toBe(true)
  })
})

describe('M2.1 bypass safety mode boundaries', () => {
  it('blocks remote_device from creating, switching, or messaging bypass sessions while allowing view and interrupt', () => {
    const remote = remoteWith(FULL_DEVICE_CAPABILITIES)

    // Forbidden: create bypass, switch to bypass, sendTurn/queue/worker.send on bypass session
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_CREATE, params: { safetyMode: 'bypass' } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_SET_CONFIG, params: { configId: 'mode', value: 'bypass' } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.SETTINGS_SAVE, params: { values: { safetyMode: 'bypass' } } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.BOT_UPDATE, params: { safetyMode: 'bypass' } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_SEND_TURN, resource: { kind: 'session', safetyMode: 'bypass' } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_QUEUE, resource: { kind: 'session', safetyMode: 'bypass' } })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })

    // Allowed: view and interrupt bypass session
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_HISTORY, resource: { kind: 'session', safetyMode: 'bypass' } }).allowed).toBe(true)
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.SESSION_GET, resource: { kind: 'session', safetyMode: 'bypass' } }).allowed).toBe(true)
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.SESSION_STOP, resource: { kind: 'session', safetyMode: 'bypass' } }).allowed).toBe(true)
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.AGENT_HIBERNATE, resource: { kind: 'session', safetyMode: 'bypass' } }).allowed).toBe(true)
    expect(authorizeAction({ subject: remote, action: RPC_METHOD.WORKER_STOP, resource: { kind: 'session', safetyMode: 'bypass' } }).allowed).toBe(true)
  })

  it('requires confirmDangerousBypass for local_admin bypass switch helper', () => {
    expect(checkDangerousBypassSwitch({ subject: { kind: 'local_admin' }, targetSafetyMode: 'bypass' })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
    expect(checkDangerousBypassSwitch({ subject: { kind: 'local_admin' }, targetSafetyMode: 'bypass', confirmDangerousBypass: true }).allowed).toBe(true)
    expect(checkDangerousBypassSwitch({ subject: remoteWith(FULL_DEVICE_CAPABILITIES), targetSafetyMode: 'bypass', confirmDangerousBypass: true })).toMatchObject({ allowed: false, code: 'BYPASS_DENIED' })
  })
})

describe('M2.1 peer_node trusted proxy mode and legacy no-escalation', () => {
  const fullPeerGrant: PeerEffectiveGrant = {
    grant: 'write',
    taskRead: true,
    taskWrite: true,
    taskExecute: true,
    syncTasks: true,
    workbench: true,
    delegatedCapCeiling: FULL_DEVICE_CAPABILITIES
  }

  it('conservatively denies peer_node when delegatedCapabilities is missing (legacy pairingVersion 2)', () => {
    const decision = authorizeAction({
      subject: {
        kind: 'peer_node',
        nodeId: 'peer-legacy-v2',
        pairingVersion: 2,
        peerGrant: fullPeerGrant,
        delegatedCapabilities: undefined,
        sourceForwardPolicy: FULL_DEVICE_CAPABILITIES,
        targetResourcePolicy: FULL_DEVICE_CAPABILITIES
      },
      action: RPC_METHOD.AGENT_SEND_TURN
    })
    expect(decision).toMatchObject({ allowed: false, code: 'PEER_DENIED' })
  })

  it('enforces targetPeerGrant and targetResourcePolicy as hard upper bounds', () => {
    const decision = authorizeAction({
      subject: {
        kind: 'peer_node',
        nodeId: 'peer-1',
        peerGrant: {
          ...fullPeerGrant,
          grant: 'read'
        },
        delegatedCapabilities: FULL_DEVICE_CAPABILITIES,
        sourceForwardPolicy: FULL_DEVICE_CAPABILITIES,
        targetResourcePolicy: FULL_DEVICE_CAPABILITIES
      },
      action: RPC_METHOD.AGENT_SEND_TURN
    })
    expect(decision.allowed).toBe(false)

    // Transitive multiHost forwarding is always forbidden on inbound peer links
    const multiHop = authorizeAction({
      subject: {
        kind: 'peer_node',
        nodeId: 'peer-1',
        peerGrant: fullPeerGrant,
        delegatedCapabilities: FULL_DEVICE_CAPABILITIES,
        sourceForwardPolicy: FULL_DEVICE_CAPABILITIES,
        targetResourcePolicy: FULL_DEVICE_CAPABILITIES
      },
      action: RPC_METHOD.NODE_CALL,
      params: { input: { op: 'send' } }
    })
    expect(multiHop).toMatchObject({ allowed: false, code: 'MULTI_HOST_DENIED' })
  })

  it('allows valid taskSync only when peerGrant.syncTasks is true', () => {
    expect(
      authorizeAction({
        subject: { kind: 'peer_node', nodeId: 'p1', peerGrant: { ...fullPeerGrant, syncTasks: true } },
        action: RPC_METHOD.NODE_CALL,
        params: { input: { op: 'taskSync' } }
      }).allowed
    ).toBe(true)
    expect(
      authorizeAction({
        subject: { kind: 'peer_node', nodeId: 'p1', peerGrant: { ...fullPeerGrant, syncTasks: false } },
        action: RPC_METHOD.NODE_CALL,
        params: { input: { op: 'taskSync' } }
      })
    ).toMatchObject({ allowed: false, code: 'PEER_DENIED' })
  })
})

describe('M2.1 entrypoint integration: browser-e2ee, requests, node-workbench', () => {
  it.each([false, true])('browser-e2ee enforces confirmed trust (confirmed=%s)', async (confirmed) => {
    const hostKey = generateEd25519KeyPair()
    const deviceKey = generateEd25519KeyPair()
    const hostId = nodeIdFromPublicKey(hostKey.publicKey)
    const deviceId = nodeIdFromPublicKey(deviceKey.publicKey)
    const devices = createDeviceRegistry(':memory:', () => {}, () => {})
    devices.approvePublicKey({
      publicKey: deviceKey.publicKey,
      name: 'Test Phone',
      hubId: 'lan',
      hubName: 'LAN',
      multiHost: false,
      ...(confirmed ? { fullTrust: true, capabilities: FULL_DEVICE_CAPABILITIES } : {})
    })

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

    if (!confirmed) {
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

    // Complete HELLO
    sendRpc('h1', RPC_METHOD.HELLO, {
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: PROTOCOL_VERSION,
      token: 'unused',
      clientKind: 'remote',
      capabilities: [...CLIENT_CAPABILITIES]
    })
    await Promise.resolve()

    // Unknown method must be blocked immediately with UNAUTHORIZED (never reaching bridge.onRpcRequest!)
    sendRpc('u1', 'security.unknownEvilMethod', {})
    // M2.3: default device has workspaceRead=true (read allowed) and adminSettings=false / terminalControl=false (write & PTY denied)
    sendRpc('m1', RPC_METHOD.MEMORY, { action: 'read', bot: 'b1' })
    sendRpc('m2', RPC_METHOD.MEMORY, { action: 'save', bot: 'b1', text: 'nope' })
    sendRpc('w1', RPC_METHOD.WORKSPACE_DIRECTORIES, {})
    // bypass create blocked immediately
    sendRpc('b1', RPC_METHOD.AGENT_CREATE, { safetyMode: 'bypass' })

    // PTY frame blocked because default device lacks terminalControl
    const ptyFrame = encodeFrame(FRAME_KIND.PTY_WRITE, encodePtyWritePayload('term-1', new Uint8Array([65])))
    if (!ptyFrame.ok) throw new Error('pty encode failed')
    const sealedPty = clientChannel.seal(ptyFrame.value)
    mgr.handleRelay('lan', deviceId, channelId, {
      kind: 'e2ee.frame',
      seq: sealedPty.seq,
      data: sealedPty.data
    })

    await vi.waitFor(() => {
      expect(relays.filter((r) => r.payload.kind === 'e2ee.frame').length).toBeGreaterThanOrEqual(6)
    })

    expect(onRpcRequest.mock.calls.map(([, req]) => req.id)).toEqual(['m1', 'm2', 'w1', 'b1'])
    expect(onPtyWrite).toHaveBeenCalledOnce()

    // A new explicit confirmation is persisted and picked up by an already connected channel.
    devices.approvePublicKey({
      publicKey: deviceKey.publicKey, name: 'Test Phone', hubId: 'lan', hubName: 'LAN',
      fullTrust: true, capabilities: FULL_DEVICE_CAPABILITIES
    })
    sendRpc('trusted', RPC_METHOD.HUB_STATUS)
    await vi.waitFor(() => expect(onRpcRequest.mock.calls.map(([, req]) => req.id)).toContain('trusted'))
    expect(onRpcRequest.mock.calls.find(([, req]) => req.id === 'trusted')?.[0].fullTrust).toBe(true)

    devices.revoke(deviceId)
    sendRpc('revoked', RPC_METHOD.HUB_STATUS)
    await vi.waitFor(() => expect(relays.some(({ payload }) => payload.kind === 'e2ee.close')).toBe(true))
    expect(onRpcRequest.mock.calls.map(([, req]) => req.id)).not.toContain('revoked')
    devices.close()
  })

  it('requests.ts eliminates split-brain with browser-e2ee for memory.manage and workspace.directories', async () => {
    const diagnostics = new RuntimeDiagnostics()
    const dispatch = vi.fn(async (_conn, req) => ({ id: req.id, result: { ok: true } }))
    const guarded = guardRequests(
      diagnostics,
      () => ({ connections: 1, sessions: 0, subscriptions: 0 }),
      dispatch,
      createDefaultAuthzPort()
    )

    const legacyRemote = { id: 'r1', deviceId: 'dev1', clientKind: 'remote' }
    expect((await guarded(legacyRemote, { id: '1', method: RPC_METHOD.MEMORY, params: { bot: 'b1', action: 'read' } })).error?.code).toBe('UNAUTHORIZED')
    expect((await guarded(legacyRemote, { id: '2', method: RPC_METHOD.WORKSPACE_DIRECTORIES, params: {} })).error?.code).toBe('UNAUTHORIZED')
    expect((await guarded(legacyRemote, { id: '3', method: 'totally.unknown', params: {} })).error?.code).toBe('NOT_FOUND')

    // With explicit capabilities, both honor the 11-cap matrix strictly
    const capRemote = { id: 'r2', deviceId: 'dev2', clientKind: 'remote', deviceCapabilities: onlyCap('workspaceRead') }
    expect((await guarded(capRemote, { id: '4', method: RPC_METHOD.MEMORY, params: { bot: 'b1', action: 'read' } })).result).toEqual({ ok: true })
    expect((await guarded(capRemote, { id: '5', method: RPC_METHOD.MEMORY, params: { bot: 'b1', action: 'save', text: 'x' } })).error?.code).toBe('UNAUTHORIZED')
    expect((await guarded(capRemote, { id: '6', method: RPC_METHOD.WORKSPACE_DIRECTORIES, params: {} })).result).toEqual({ ok: true })
    diagnostics.dispose()
  })

  it('node-workbench fails closed on unknown actions and plugin link install/uninstall', async () => {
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
      false,
      { authz: createDefaultAuthzPort() }
    )

    const unknownRes = (await wb.call({
      op: 'workbench',
      method: 'evil.undeclaredAction' as never,
      params: {}
    })) as { error?: { code: string } }
    expect(unknownRes.error?.code).toBe('UNAUTHORIZED')

    const installRes = (await wb.call({
      op: 'workbench',
      method: 'agent.plugins',
      params: { action: 'installLink', targetPath: '/tmp/x' }
    })) as { error?: { code: string } }
    expect(installRes.error?.code).toBe('UNAUTHORIZED')

    expect(handler.onRpcRequest).not.toHaveBeenCalled()
    wb.close()
  })
})
