import { z } from 'zod'

/**
 * Frozen baseline tag distinguishing the two-package protocol line from
 * pre-baseline peers that also reported numeric `PROTOCOL_VERSION = 1`.
 */
export const COMPAT_PROTOCOL_TAG = 'harbor.compat.v1' as const

/**
 * Unified wire protocol generation for independent A <-> B and B <-> B deployments.
 * Product releases may share the same generation; bump only when wire conversion
 * is required between generations.
 */
export const COMPAT_PROTOCOL_VERSION = 1 as const

export const ProtocolVersionSchema = z.number().int().positive().safe()
export type ProtocolVersion = number

export const BuildIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:@/-]+$/)
export type BuildId = string

export function normalizeBuildId(value: unknown): BuildId | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  const parsed = BuildIdSchema.safeParse(trimmed)
  return parsed.success ? parsed.data : undefined
}

export const CompatLayerSchema = z.enum(['hub', 'rpc', 'peer', 'e2ee'])
export type CompatLayer = z.infer<typeof CompatLayerSchema>

export const CompatUpgradeTargetSchema = z.enum([
  'local',
  'remote',
  'hub',
  'node',
  'frontend',
  'both',
  'unknown'
])
export type CompatUpgradeTarget = z.infer<typeof CompatUpgradeTargetSchema>

export const CompatErrorCodeSchema = z.enum([
  'LEGACY_PRE_BASELINE',
  'INVALID_NEGOTIATION',
  'SECURITY_FLOOR_REJECTED',
  'COMPAT_STEP_MISSING',
  'CAPABILITY_PATH_UNSUPPORTED',
  'FRAME_LIMIT_EXCEEDED'
])
export type CompatErrorCode = z.infer<typeof CompatErrorCodeSchema>

/**
 * Structured compatibility error payload.
 * Intentionally independent of WebSocket close code 4002 so callers never have
 * to infer version mismatches from generic close codes or error message regexes.
 */
export const ProtocolCompatErrorSchema = z.object({
  code: CompatErrorCodeSchema,
  layer: CompatLayerSchema,
  localVersion: z.number().int().nonnegative().safe(),
  remoteVersion: z.number().int().nonnegative().safe().optional(),
  upgradeTarget: CompatUpgradeTargetSchema,
  message: z.string().min(1).max(512),
  reason: z.string().min(1).max(256).optional()
})
export type ProtocolCompatError = z.infer<typeof ProtocolCompatErrorSchema>

export function createProtocolCompatError(
  error: ProtocolCompatError
): ProtocolCompatError {
  return {
    code: error.code,
    layer: error.layer,
    localVersion: error.localVersion,
    ...(error.remoteVersion !== undefined ? { remoteVersion: error.remoteVersion } : {}),
    upgradeTarget: error.upgradeTarget,
    message: error.message,
    ...(error.reason ? { reason: error.reason } : {})
  }
}

/**
 * Frozen first-frame negotiation envelope.
 * Deliberately non-strict so newer generations may attach additive metadata
 * without breaking older parsers that only inspect the baseline fields.
 * Does NOT carry a rolling `minSupported`: security floors are enforced locally
 * by the newer peer after computing `wireVersion = min(localVersion, remoteVersion)`.
 */
export const CompatHelloSchema = z.object({
  compatTag: z.literal(COMPAT_PROTOCOL_TAG),
  protocolVersion: ProtocolVersionSchema,
  capabilities: z.array(z.string().min(1).max(128)).max(256).default([]),
  buildId: BuildIdSchema.optional(),
  maxFrameBytes: z.number().int().positive().safe().optional()
})
export type CompatHello = z.infer<typeof CompatHelloSchema>

export type CompatResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ProtocolCompatError }

export function parseCompatHello(
  raw: unknown,
  context: { readonly layer: CompatLayer; readonly localVersion: ProtocolVersion }
): CompatResult<CompatHello> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'INVALID_NEGOTIATION',
        layer: context.layer,
        localVersion: context.localVersion,
        upgradeTarget: 'unknown',
        message: 'Protocol negotiation payload must be an object'
      })
    }
  }

  const candidate = raw as Record<string, unknown>
  const maybeRemoteVersion =
    typeof candidate.protocolVersion === 'number' &&
    Number.isInteger(candidate.protocolVersion) &&
    candidate.protocolVersion > 0 &&
    Number.isSafeInteger(candidate.protocolVersion)
      ? candidate.protocolVersion
      : undefined

  // A pre-baseline peer may already send `{ protocolVersion: 1 }` without `compatTag`.
  // Reject it explicitly rather than treating bare numeric `1` as the new baseline.
  if (candidate.compatTag === undefined) {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'LEGACY_PRE_BASELINE',
        layer: context.layer,
        localVersion: context.localVersion,
        ...(maybeRemoteVersion !== undefined ? { remoteVersion: maybeRemoteVersion } : {}),
        upgradeTarget: 'remote',
        message:
          'Remote endpoint uses a pre-baseline protocol without compatTag; a one-time upgrade is required'
      })
    }
  }

  if (candidate.compatTag !== COMPAT_PROTOCOL_TAG) {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'INVALID_NEGOTIATION',
        layer: context.layer,
        localVersion: context.localVersion,
        ...(maybeRemoteVersion !== undefined ? { remoteVersion: maybeRemoteVersion } : {}),
        upgradeTarget: 'unknown',
        message: `Unrecognized compatTag; expected ${COMPAT_PROTOCOL_TAG}`
      })
    }
  }

  const parsed = CompatHelloSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'INVALID_NEGOTIATION',
        layer: context.layer,
        localVersion: context.localVersion,
        ...(maybeRemoteVersion !== undefined ? { remoteVersion: maybeRemoteVersion } : {}),
        upgradeTarget: 'unknown',
        message: 'Invalid protocol negotiation payload'
      })
    }
  }

  return { ok: true, value: parsed.data }
}

/**
 * Local-only security exception policy table.
 * Security floors are never exchanged as a rolling deprecation window; they are
 * applied after `wireVersion` is derived to fail-closed on unsafe generations.
 */
export interface CompatSecurityFloor {
  readonly minAllowedVersion?: ProtocolVersion
  readonly blockedVersions?: Readonly<Record<number, string>>
}

export type CompatDirection = 'direct' | 'downgrade-outbound' | 'remote-downgrades'

export interface NegotiateProtocolInput {
  readonly layer: CompatLayer
  readonly localVersion: ProtocolVersion
  readonly remoteVersion: ProtocolVersion
  readonly localCapabilities?: readonly string[]
  readonly remoteCapabilities?: readonly string[]
  readonly localBuildId?: string
  readonly remoteBuildId?: string
  /**
   * Set to true only when a web page connects to the exact deployment serving it
   * (or CLI connects to its local daemon). Cross-deployment A <-> B and B <-> B
   * connections must leave this false so differing buildIds never force a reload.
   */
  readonly sameOriginDeployment?: boolean
  readonly securityFloor?: CompatSecurityFloor
}

export interface NegotiateProtocolOutcome {
  readonly layer: CompatLayer
  readonly localVersion: ProtocolVersion
  readonly remoteVersion: ProtocolVersion
  readonly wireVersion: ProtocolVersion
  readonly direction: CompatDirection
  readonly needsTransform: boolean
  readonly transformFrom: ProtocolVersion
  readonly transformTo: ProtocolVersion
  readonly effectiveCapabilities: readonly string[]
  readonly buildIdMismatch: boolean
}

export function intersectCapabilities(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): string[] {
  if (!left || !right || left.length === 0 || right.length === 0) return []
  const rightSet = new Set(right)
  const unique = new Set<string>()
  for (const cap of left) {
    if (rightSet.has(cap)) unique.add(cap)
  }
  return [...unique].sort((a, b) => a.localeCompare(b))
}

function resolveSecurityTarget(
  localUnsafe: boolean,
  remoteUnsafe: boolean
): CompatUpgradeTarget {
  if (localUnsafe && remoteUnsafe) return 'both'
  if (localUnsafe) return 'local'
  return 'remote'
}

export function negotiateProtocol(
  input: NegotiateProtocolInput
): CompatResult<NegotiateProtocolOutcome> {
  if (
    !ProtocolVersionSchema.safeParse(input.localVersion).success ||
    !ProtocolVersionSchema.safeParse(input.remoteVersion).success
  ) {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'INVALID_NEGOTIATION',
        layer: input.layer,
        localVersion: Number.isInteger(input.localVersion) && input.localVersion >= 0 ? input.localVersion : 0,
        ...(Number.isInteger(input.remoteVersion) && input.remoteVersion >= 0
          ? { remoteVersion: input.remoteVersion }
          : {}),
        upgradeTarget: 'unknown',
        message: 'Protocol versions must be positive safe integers'
      })
    }
  }

  const wireVersion = Math.min(input.localVersion, input.remoteVersion)
  const floor = input.securityFloor
  if (floor) {
    const minAllowed = floor.minAllowedVersion
    if (minAllowed !== undefined && wireVersion < minAllowed) {
      const localUnsafe = input.localVersion < minAllowed
      const remoteUnsafe = input.remoteVersion < minAllowed
      return {
        ok: false,
        error: createProtocolCompatError({
          code: 'SECURITY_FLOOR_REJECTED',
          layer: input.layer,
          localVersion: input.localVersion,
          remoteVersion: input.remoteVersion,
          upgradeTarget: resolveSecurityTarget(localUnsafe, remoteUnsafe),
          message: `Protocol version ${wireVersion} is below security floor ${minAllowed}`,
          reason: `minAllowedVersion=${minAllowed}`
        })
      }
    }
    const blockedReason = floor.blockedVersions?.[wireVersion]
    if (blockedReason !== undefined) {
      const localUnsafe = input.localVersion === wireVersion
      const remoteUnsafe = input.remoteVersion === wireVersion
      return {
        ok: false,
        error: createProtocolCompatError({
          code: 'SECURITY_FLOOR_REJECTED',
          layer: input.layer,
          localVersion: input.localVersion,
          remoteVersion: input.remoteVersion,
          upgradeTarget: resolveSecurityTarget(localUnsafe, remoteUnsafe),
          message: `Protocol version ${wireVersion} is disabled by security policy: ${blockedReason}`,
          reason: blockedReason
        })
      }
    }
  }

  const direction: CompatDirection =
    input.localVersion === input.remoteVersion
      ? 'direct'
      : input.localVersion > input.remoteVersion
        ? 'downgrade-outbound'
        : 'remote-downgrades'

  const localBuild = normalizeBuildId(input.localBuildId)
  const remoteBuild = normalizeBuildId(input.remoteBuildId)
  const buildIdMismatch =
    input.sameOriginDeployment === true &&
    localBuild !== undefined &&
    remoteBuild !== undefined &&
    localBuild !== remoteBuild

  return {
    ok: true,
    value: {
      layer: input.layer,
      localVersion: input.localVersion,
      remoteVersion: input.remoteVersion,
      wireVersion,
      direction,
      needsTransform: direction === 'downgrade-outbound',
      transformFrom: input.localVersion,
      transformTo: wireVersion,
      effectiveCapabilities: intersectCapabilities(input.localCapabilities, input.remoteCapabilities),
      buildIdMismatch
    }
  }
}

/**
 * Explicit mapping from end-to-end endpoint capabilities to the relay-plane
 * capabilities they actually require. Pure end-to-end business capabilities
 * (such as `binary-frames`, `agent-events-v1`, `fenced-write`, `workbench`,
 * `terminal-control`, `chat-attachments`, `task-sync`) carry NO relay-plane
 * dependency and MUST NOT be blindly intersected against blind-relay Hub
 * capabilities.
 */
export const CAPABILITY_RELAY_REQUIREMENTS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    // Example future registration:
    // 'relay-presence': Object.freeze(['directory-query'])
  })

export interface PathCapabilityInput {
  readonly layer: CompatLayer
  readonly localVersion: ProtocolVersion
  readonly remoteVersion: ProtocolVersion
  readonly localCapabilities: readonly string[]
  readonly remoteCapabilities: readonly string[]
  readonly relayCapabilities?: readonly string[]
  readonly relayCapabilityRequirements?: Readonly<Record<string, readonly string[]>>
  readonly localMaxFrameBytes?: number
  readonly remoteMaxFrameBytes?: number
  readonly relayMaxFrameBytes?: number
  readonly requiredCapabilities?: readonly string[]
  readonly requiredMinFrameBytes?: number
}

export interface PathCapabilityOutcome {
  readonly effectiveCapabilities: readonly string[]
  readonly relayFilteredCapabilities?: readonly string[]
  readonly effectiveMaxFrameBytes?: number
}

/**
 * Computes effective end-to-end capabilities and frame size ceiling across an
 * optional relay hop:
 * - Pure E2EE business capabilities without entries in `relayCapabilityRequirements`
 *   are preserved across blind relays.
 * - Endpoint capabilities that explicitly declare required relay-plane capabilities
 *   are enabled only when the relay satisfies all of those requirements.
 * - Frame ceiling is strictly `min(localMaxFrameBytes, remoteMaxFrameBytes, relayMaxFrameBytes)`.
 */
export function computePathEffectiveCapabilities(
  input: PathCapabilityInput
): CompatResult<PathCapabilityOutcome> {
  const endpointCaps = intersectCapabilities(input.localCapabilities, input.remoteCapabilities)
  const requirements = input.relayCapabilityRequirements ?? CAPABILITY_RELAY_REQUIREMENTS
  const relayFilteredCapabilities: string[] = []
  let effectiveCapabilities = endpointCaps

  if (input.relayCapabilities !== undefined) {
    const relaySet = new Set(input.relayCapabilities)
    effectiveCapabilities = []
    for (const cap of endpointCaps) {
      const reqRelayCaps = requirements[cap]
      if (reqRelayCaps && reqRelayCaps.length > 0 && reqRelayCaps.some((r) => !relaySet.has(r))) {
        relayFilteredCapabilities.push(cap)
        continue
      }
      effectiveCapabilities.push(cap)
    }
  }

  if (input.requiredCapabilities && input.requiredCapabilities.length > 0) {
    const effectiveSet = new Set(effectiveCapabilities)
    const missing = input.requiredCapabilities.filter((cap) => !effectiveSet.has(cap))
    if (missing.length > 0) {
      const relayFilteredSet = new Set(relayFilteredCapabilities)
      const relayBlocked = missing.every((cap) => relayFilteredSet.has(cap))
      return {
        ok: false,
        error: createProtocolCompatError({
          code: 'CAPABILITY_PATH_UNSUPPORTED',
          layer: input.layer,
          localVersion: input.localVersion,
          remoteVersion: input.remoteVersion,
          upgradeTarget: relayBlocked ? 'hub' : 'both',
          message: `Required capability not supported across path: ${missing.join(', ')}`,
          reason: `missing=${missing.join(',')}`
        })
      }
    }
  }

  const limits = [
    input.localMaxFrameBytes,
    input.remoteMaxFrameBytes,
    input.relayMaxFrameBytes
  ].filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0)

  const effectiveMaxFrameBytes = limits.length > 0 ? Math.min(...limits) : undefined

  if (
    input.requiredMinFrameBytes !== undefined &&
    effectiveMaxFrameBytes !== undefined &&
    effectiveMaxFrameBytes < input.requiredMinFrameBytes
  ) {
    const relayLimited =
      input.relayMaxFrameBytes !== undefined &&
      input.relayMaxFrameBytes === effectiveMaxFrameBytes &&
      (input.localMaxFrameBytes === undefined || input.localMaxFrameBytes >= input.requiredMinFrameBytes) &&
      (input.remoteMaxFrameBytes === undefined || input.remoteMaxFrameBytes >= input.requiredMinFrameBytes)
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'FRAME_LIMIT_EXCEEDED',
        layer: input.layer,
        localVersion: input.localVersion,
        remoteVersion: input.remoteVersion,
        upgradeTarget: relayLimited ? 'hub' : 'both',
        message: `Effective frame limit ${effectiveMaxFrameBytes} is below required ${input.requiredMinFrameBytes}`,
        reason: `effectiveMaxFrameBytes=${effectiveMaxFrameBytes}`
      })
    }
  }

  return {
    ok: true,
    value: {
      effectiveCapabilities,
      ...(relayFilteredCapabilities.length > 0 ? { relayFilteredCapabilities } : {}),
      ...(effectiveMaxFrameBytes !== undefined ? { effectiveMaxFrameBytes } : {})
    }
  }
}
