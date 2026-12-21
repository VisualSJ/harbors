import { describe, expect, it, vi } from 'vitest'
import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  CompatHelloSchema,
  HUB_CAPABILITIES,
  HelloResultSchema,
  NODE_CAPABILITIES,
  PROTOCOL_VERSION,
  ProtocolCompatErrorSchema,
  SERVER_CAPABILITIES,
  assertCompatChainCovers,
  checkCompatChainRange,
  computePathEffectiveCapabilities,
  negotiateProtocol,
  normalizeBuildId,
  parseCompatHello,
  runCompatDown,
  runCompatUp,
  validateCompatChain,
  type CompatStep
} from '../../../contracts/index.js'

interface PayloadV1 {
  readonly kind: 'item'
  readonly name: string
}

interface PayloadV2 {
  readonly kind: 'item'
  readonly title: string
  readonly tag: string
}

interface PayloadV3 {
  readonly kind: 'item'
  readonly title: string
  readonly tag: string
  readonly priority: 'normal' | 'high'
  readonly summary?: string
}

const v1ToV2: CompatStep<PayloadV1, PayloadV2> = {
  fromVersion: 1,
  toVersion: 2,
  up: (p) => ({ kind: 'item', title: p.name, tag: 'default' }),
  down: (p) => ({ kind: 'item', name: p.title })
}

const v2ToV3: CompatStep<PayloadV2, PayloadV3> = {
  fromVersion: 2,
  toVersion: 3,
  up: (p) => ({ kind: 'item', title: p.title, tag: p.tag, priority: 'normal' }),
  down: (p) => ({ kind: 'item', title: p.title, tag: p.tag })
}

describe('contracts/compat negotiation', () => {
  it('parses and negotiates protocolVersion higher than local positive safe integers', () => {
    const parsed = parseCompatHello(
      {
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: 99,
        capabilities: ['binary-frames', 'future-cap-x'],
        buildId: 'build-abc-123',
        extraFutureField: { nested: true }
      },
      { layer: 'rpc', localVersion: COMPAT_PROTOCOL_VERSION }
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.protocolVersion).toBe(99)
    expect(parsed.value.capabilities).toEqual(['binary-frames', 'future-cap-x'])

    const maxSafe = CompatHelloSchema.safeParse({
      compatTag: COMPAT_PROTOCOL_TAG,
      protocolVersion: Number.MAX_SAFE_INTEGER
    })
    expect(maxSafe.success).toBe(true)

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
      const res = CompatHelloSchema.safeParse({
        compatTag: COMPAT_PROTOCOL_TAG,
        protocolVersion: invalid
      })
      expect(res.success).toBe(false)
    }

    const outcome = negotiateProtocol({
      layer: 'rpc',
      localVersion: 2,
      remoteVersion: 99,
      localCapabilities: ['a', 'b'],
      remoteCapabilities: ['b', 'c', 'future-cap']
    })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.value).toMatchObject({
      wireVersion: 2,
      direction: 'remote-downgrades',
      needsTransform: false,
      transformFrom: 2,
      transformTo: 2,
      effectiveCapabilities: ['b'],
      buildIdMismatch: false
    })
  })

  it('rejects pre-baseline peers lacking compatTag even when protocolVersion is 1', () => {
    const res = parseCompatHello(
      { protocolVersion: 1, token: 'legacy', clientKind: 'frontend' },
      { layer: 'rpc', localVersion: COMPAT_PROTOCOL_VERSION }
    )
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(ProtocolCompatErrorSchema.parse(res.error)).toMatchObject({
      code: 'LEGACY_PRE_BASELINE',
      layer: 'rpc',
      localVersion: COMPAT_PROTOCOL_VERSION,
      remoteVersion: 1,
      upgradeTarget: 'remote'
    })

    const badTag = parseCompatHello(
      { compatTag: 'other.tag', protocolVersion: 1 },
      { layer: 'hub', localVersion: 1 }
    )
    expect(badTag.ok).toBe(false)
    if (!badTag.ok) {
      expect(badTag.error.code).toBe('INVALID_NEGOTIATION')
      expect(badTag.error.upgradeTarget).toBe('unknown')
    }
  })

  it('distinguishes same-origin buildId mismatch from cross-deployment negotiation', () => {
    expect(normalizeBuildId('  release-2026.12  ')).toBe('release-2026.12')
    expect(normalizeBuildId('bad id with spaces')).toBeUndefined()

    const sameOrigin = negotiateProtocol({
      layer: 'rpc',
      localVersion: 2,
      remoteVersion: 2,
      localBuildId: 'build-v3',
      remoteBuildId: 'build-v4',
      sameOriginDeployment: true
    })
    expect(sameOrigin.ok && sameOrigin.value.buildIdMismatch).toBe(true)

    const crossDeployment = negotiateProtocol({
      layer: 'rpc',
      localVersion: 2,
      remoteVersion: 2,
      localBuildId: 'build-v3',
      remoteBuildId: 'build-v4',
      sameOriginDeployment: false
    })
    expect(crossDeployment.ok && crossDeployment.value.buildIdMismatch).toBe(false)
  })

  it('enforces local securityFloor fail-closed with exact upgradeTarget', () => {
    const remoteOld = negotiateProtocol({
      layer: 'e2ee',
      localVersion: 4,
      remoteVersion: 2,
      securityFloor: { minAllowedVersion: 3 }
    })
    expect(remoteOld.ok).toBe(false)
    if (!remoteOld.ok) {
      expect(remoteOld.error).toMatchObject({
        code: 'SECURITY_FLOOR_REJECTED',
        layer: 'e2ee',
        localVersion: 4,
        remoteVersion: 2,
        upgradeTarget: 'remote'
      })
    }

    const localOld = negotiateProtocol({
      layer: 'peer',
      localVersion: 2,
      remoteVersion: 4,
      securityFloor: { minAllowedVersion: 3 }
    })
    expect(localOld.ok).toBe(false)
    if (!localOld.ok) expect(localOld.error.upgradeTarget).toBe('local')

    const bothBlocked = negotiateProtocol({
      layer: 'e2ee',
      localVersion: 2,
      remoteVersion: 2,
      securityFloor: { blockedVersions: { 2: 'deprecated handshake' } }
    })
    expect(bothBlocked.ok).toBe(false)
    if (!bothBlocked.ok) {
      expect(bothBlocked.error.code).toBe('SECURITY_FLOOR_REJECTED')
      expect(bothBlocked.error.upgradeTarget).toBe('both')
      expect(bothBlocked.error.reason).toBe('deprecated handshake')
    }
  })

  it('preserves pure E2EE capabilities across blind relays while enforcing explicit relay requirements and frame limits', () => {
    const blindRelayPath = computePathEffectiveCapabilities({
      layer: 'e2ee',
      localVersion: 3,
      remoteVersion: 2,
      localCapabilities: ['binary-frames', 'agent-events-v1', 'fenced-write', 'relay-presence'],
      remoteCapabilities: ['binary-frames', 'agent-events-v1', 'fenced-write', 'relay-presence'],
      relayCapabilities: ['e2ee-relay'],
      relayCapabilityRequirements: { 'relay-presence': ['directory-query'] },
      localMaxFrameBytes: 16 * 1024 * 1024,
      remoteMaxFrameBytes: 8 * 1024 * 1024,
      relayMaxFrameBytes: 4 * 1024 * 1024
    })
    expect(blindRelayPath.ok).toBe(true)
    if (blindRelayPath.ok) {
      // Pure E2EE capabilities MUST NOT be stripped by blind-relay hub capabilities!
      expect(blindRelayPath.value.effectiveCapabilities).toEqual([
        'agent-events-v1',
        'binary-frames',
        'fenced-write'
      ])
      expect(blindRelayPath.value.relayFilteredCapabilities).toEqual(['relay-presence'])
      expect(blindRelayPath.value.effectiveMaxFrameBytes).toBe(4 * 1024 * 1024)
    }

    const relayBlockedCap = computePathEffectiveCapabilities({
      layer: 'e2ee',
      localVersion: 3,
      remoteVersion: 3,
      localCapabilities: ['relay-presence'],
      remoteCapabilities: ['relay-presence'],
      relayCapabilities: ['e2ee-relay'],
      relayCapabilityRequirements: { 'relay-presence': ['directory-query'] },
      requiredCapabilities: ['relay-presence']
    })
    expect(relayBlockedCap.ok).toBe(false)
    if (!relayBlockedCap.ok) {
      expect(relayBlockedCap.error).toMatchObject({
        code: 'CAPABILITY_PATH_UNSUPPORTED',
        upgradeTarget: 'hub'
      })
    }

    const relayBlockedFrame = computePathEffectiveCapabilities({
      layer: 'e2ee',
      localVersion: 3,
      remoteVersion: 3,
      localCapabilities: [],
      remoteCapabilities: [],
      localMaxFrameBytes: 16 * 1024 * 1024,
      remoteMaxFrameBytes: 16 * 1024 * 1024,
      relayMaxFrameBytes: 4 * 1024 * 1024,
      requiredMinFrameBytes: 8 * 1024 * 1024
    })
    expect(relayBlockedFrame.ok).toBe(false)
    if (!relayBlockedFrame.ok) {
      expect(relayBlockedFrame.error).toMatchObject({
        code: 'FRAME_LIMIT_EXCEEDED',
        upgradeTarget: 'hub'
      })
    }
  })

  it('keeps official COMPAT_STEPS covering baseline..current and single source of truth for PROTOCOL_VERSION', () => {
    expect(PROTOCOL_VERSION).toBe(COMPAT_PROTOCOL_VERSION)
    expect(() => assertCompatChainCovers(1, COMPAT_PROTOCOL_VERSION, COMPAT_STEPS)).not.toThrow()

    const missing = checkCompatChainRange(1, 2, [])
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing).toMatchObject({ missingFrom: 1, missingTo: 2 })
    }
    expect(() => assertCompatChainCovers(1, 2, [])).toThrow(/1 -> 2/)
  })
})

describe('contracts/compat adjacent chain', () => {
  it('passes through same-generation payloads without invoking any transform step', () => {
    const upSpy = vi.fn(v1ToV2.up)
    const downSpy = vi.fn(v1ToV2.down)
    const steps: CompatStep<any, any>[] = [{ ...v1ToV2, up: upSpy, down: downSpy }]
    const payload: PayloadV1 = { kind: 'item', name: 'zero-hop' }

    const upgraded = runCompatUp<PayloadV1>(payload, 1, 1, steps)
    const downgraded = runCompatDown<PayloadV1>(payload, 1, 1, steps)

    expect(upgraded).toBe(payload)
    expect(downgraded).toBe(payload)
    expect(upSpy).not.toHaveBeenCalled()
    expect(downSpy).not.toHaveBeenCalled()
  })

  it('chains adjacent V1 <-> V2 <-> V3 transforms and rejects non-adjacent shortcuts', () => {
    const steps: CompatStep<any, any>[] = [v1ToV2, v2ToV3]

    // Single hops
    expect(runCompatUp<PayloadV2>({ kind: 'item', name: 'alpha' }, 1, 2, steps)).toEqual({
      kind: 'item',
      title: 'alpha',
      tag: 'default'
    })
    expect(
      runCompatDown<PayloadV2>(
        { kind: 'item', title: 'alpha', tag: 'ops', priority: 'high' },
        3,
        2,
        steps
      )
    ).toEqual({ kind: 'item', title: 'alpha', tag: 'ops' })

    // Two-hop end-to-end: V1 -> V2 -> V3 and V3 -> V2 -> V1
    const v1Initial: PayloadV1 = { kind: 'item', name: 'beta' }
    const v3Up = runCompatUp<PayloadV3>(v1Initial, 1, 3, steps)
    expect(v3Up).toEqual({ kind: 'item', title: 'beta', tag: 'default', priority: 'normal' })

    const v1Roundtrip = runCompatDown<PayloadV1>(v3Up, 3, 1, steps)
    expect(v1Roundtrip).toEqual(v1Initial)

    // Default idempotency: V1 -> V2 -> V3 -> V2 -> V1 -> V2 -> V3
    expect(runCompatUp<PayloadV3>(v1Roundtrip, 1, 3, steps)).toEqual(v3Up)

    // Lossy fields: V3 fields absent in V1 are preserved when merged via explicit patch on V3
    const storedV3: PayloadV3 = {
      kind: 'item',
      title: 'gamma',
      tag: 'sec',
      priority: 'high',
      summary: 'kept by patch merge'
    }
    const downgradedForV1 = runCompatDown<PayloadV1>(storedV3, 3, 1, steps)
    expect(downgradedForV1).toEqual({ kind: 'item', name: 'gamma' })
    const v1Patch = { name: 'gamma-renamed' }
    const patchedV3: PayloadV3 = { ...storedV3, title: v1Patch.name }
    expect(patchedV3).toEqual({
      kind: 'item',
      title: 'gamma-renamed',
      tag: 'sec',
      priority: 'high',
      summary: 'kept by patch merge'
    })

    // Non-adjacent direct jump must fail
    const badShortcut: CompatStep<PayloadV1, PayloadV3> = {
      fromVersion: 1,
      toVersion: 3,
      up: (p) => ({ kind: 'item', title: p.name, tag: 'default', priority: 'normal' }),
      down: (p) => ({ kind: 'item', name: p.title })
    }
    expect(() => validateCompatChain([badShortcut])).toThrow(/Non-adjacent/)
    expect(() => runCompatUp(v1Initial, 1, 3, [badShortcut])).toThrow(/Non-adjacent/)

    // Gap in chain & invalid directions must fail
    expect(() =>
      validateCompatChain([
        v1ToV2,
        { fromVersion: 3, toVersion: 4, up: (x) => x, down: (x) => x }
      ])
    ).toThrow(/gap/i)
    expect(() => runCompatUp(v3Up, 3, 1, steps)).toThrow(/direction/i)
    expect(() => runCompatDown(v1Initial, 1, 3, steps)).toThrow(/direction/i)
  })
})

describe('contracts/wire HelloResultSchema and capability enums', () => {
  it('validates HelloResultSchema while allowing additive same-generation fields', () => {
    const parsed = HelloResultSchema.safeParse({
      compatTag: COMPAT_PROTOCOL_TAG, wireVersion: 1,
      protocolVersion: 1,
      capabilities: [...SERVER_CAPABILITIES],
      authenticated: true,
      clientKind: 'frontend',
      buildId: 'dev-build-1',
      bootId: '550e8400-e29b-41d4-a716-446655440000',
      chatAttachments: true,
      canManageLan: true,
      futureOptionalField: 'ignored-safely'
    })
    expect(parsed.success).toBe(true)
    expect(NODE_CAPABILITIES).toContain('workbench')
    expect(HUB_CAPABILITIES).toContain('e2ee-relay')
    expect(HelloResultSchema.safeParse({ protocolVersion: 1, authenticated: false, clientKind: 'cli' }).success).toBe(
      false
    )
  })
})
