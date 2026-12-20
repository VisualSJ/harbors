import {
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  computeHubAuthHmac,
  constantTimeEqualHex,
  createHarborError,
  createProtocolCompatError,
  err,
  HUB_CAPABILITIES,
  HUB_SECRET_MIN_LENGTH,
  HubClientMessageSchema,
  MAX_HUB_FRAME_BYTES,
  negotiateProtocol,
  ok,
  parseCompatHello,
  randomHex,
  verifyHubChallengeSignature,
  type CompatSecurityFloor,
  type HubClientMessage,
  type HubVisibility,
  type ProtocolCompatError,
  type Result
} from '@harbor/contracts'

export interface IpRateLimitOptions {
  readonly windowMs?: number
  readonly maxConnectionsPerWindow?: number
  readonly maxAuthFailuresPerWindow?: number
  readonly maxConcurrentPerIp?: number
}

interface IpBucket {
  windowStartMs: number
  connections: number
  authFailures: number
}

export interface IpRateLimiter {
  allowConnection(ip: string, nowMs?: number): boolean
  acquireActive(ip: string): boolean
  releaseActive(ip: string): void
  recordAuthFailure(ip: string, nowMs?: number): boolean
  sweep(nowMs?: number): void
}

export function createIpRateLimiter(options: IpRateLimitOptions = {}): IpRateLimiter {
  const windowMs = options.windowMs ?? 10_000
  const maxConnections = options.maxConnectionsPerWindow ?? 60
  const maxAuthFailures = options.maxAuthFailuresPerWindow ?? 12
  const maxConcurrent = options.maxConcurrentPerIp ?? 128
  const buckets = new Map<string, IpBucket>()
  const activePerIp = new Map<string, number>()

  function getBucket(ip: string, nowMs: number): IpBucket {
    const key = ip || 'unknown'
    let bucket = buckets.get(key)
    if (!bucket || nowMs - bucket.windowStartMs >= windowMs) {
      bucket = { windowStartMs: nowMs, connections: 0, authFailures: 0 }
      buckets.set(key, bucket)
    }
    return bucket
  }

  return {
    allowConnection(ip: string, nowMs = Date.now()): boolean {
      const key = ip || 'unknown'
      const currentActive = activePerIp.get(key) ?? 0
      if (currentActive >= maxConcurrent) {
        return false
      }
      const bucket = getBucket(key, nowMs)
      if (bucket.authFailures >= maxAuthFailures || bucket.connections >= maxConnections) {
        return false
      }
      bucket.connections += 1
      return true
    },
    acquireActive(ip: string): boolean {
      const key = ip || 'unknown'
      const current = activePerIp.get(key) ?? 0
      if (current >= maxConcurrent) return false
      activePerIp.set(key, current + 1)
      return true
    },
    releaseActive(ip: string): void {
      const key = ip || 'unknown'
      const current = activePerIp.get(key) ?? 0
      if (current <= 1) activePerIp.delete(key)
      else activePerIp.set(key, current - 1)
    },
    recordAuthFailure(ip: string, nowMs = Date.now()): boolean {
      const bucket = getBucket(ip, nowMs)
      bucket.authFailures += 1
      return bucket.authFailures < maxAuthFailures
    },
    sweep(nowMs = Date.now()): void {
      for (const [ip, bucket] of buckets) {
        if (nowMs - bucket.windowStartMs >= windowMs * 2) {
          buckets.delete(ip)
        }
      }
    }
  }
}

export interface TrafficQuotaOptions {
  readonly maxBytesPerSec?: number
  readonly maxFramesPerSec?: number
}

export interface ConnectionTrafficMeter {
  consume(byteLength: number, nowMs?: number): boolean
}

export function createConnectionTrafficMeter(options: TrafficQuotaOptions = {}): ConnectionTrafficMeter {
  // Use a 2-second burst window to prevent false positives on initial subscribe pages while bounding sustained abuse.
  const windowMs = 2_000
  const maxBytesInWindow = (options.maxBytesPerSec ?? 8 * 1024 * 1024) * 2
  const maxFramesInWindow = (options.maxFramesPerSec ?? 250) * 2
  let windowStartMs = 0
  let bytesInWindow = 0
  let framesInWindow = 0

  return {
    consume(byteLength: number, nowMs = Date.now()): boolean {
      if (windowStartMs === 0 || nowMs - windowStartMs >= windowMs) {
        windowStartMs = nowMs
        bytesInWindow = 0
        framesInWindow = 0
      }
      bytesInWindow += byteLength
      framesInWindow += 1
      return bytesInWindow <= maxBytesInWindow && framesInWindow <= maxFramesInWindow
    }
  }
}

export interface HubChallengePayload {
  readonly nonce: string
  readonly serverTimeMs: number
  readonly compatTag: string
  readonly protocolVersion: number
  readonly maxFrameBytes: number
  readonly capabilities: readonly string[]
}

export function issueHubChallenge(
  nowMs = Date.now(),
  options?: {
    readonly protocolVersion?: number
    readonly maxFrameBytes?: number
    readonly capabilities?: readonly string[]
  }
): HubChallengePayload {
  return {
    nonce: randomHex(32),
    serverTimeMs: nowMs,
    compatTag: COMPAT_PROTOCOL_TAG,
    protocolVersion: options?.protocolVersion ?? COMPAT_PROTOCOL_VERSION,
    maxFrameBytes: options?.maxFrameBytes ?? MAX_HUB_FRAME_BYTES,
    capabilities: options?.capabilities ?? [...HUB_CAPABILITIES]
  }
}

export interface HubNegotiatedConnection {
  readonly wireVersion: number
  readonly effectiveCapabilities: readonly string[]
  readonly maxFrameBytes: number
}

export interface HubNegotiationOptions {
  readonly protocolVersion?: number
  readonly maxFrameBytes?: number
  readonly capabilities?: readonly string[]
  readonly securityFloor?: CompatSecurityFloor
}

export function negotiateHubAdmission(
  message: HubClientMessage,
  options: HubNegotiationOptions = {}
): { readonly ok: true; readonly value: HubNegotiatedConnection } | { readonly ok: false; readonly error: ProtocolCompatError } {
  const localVersion = options.protocolVersion ?? COMPAT_PROTOCOL_VERSION
  const localMaxFrameBytes = options.maxFrameBytes ?? MAX_HUB_FRAME_BYTES
  const localCapabilities = options.capabilities ?? HUB_CAPABILITIES

  if (message.type !== 'hub.auth' && message.type !== 'hub.auth_client') {
    return {
      ok: false,
      error: createProtocolCompatError({
        code: 'INVALID_NEGOTIATION',
        layer: 'hub',
        localVersion,
        upgradeTarget: 'unknown',
        message: 'Expected hub.auth or hub.auth_client first'
      })
    }
  }

  const parsed = parseCompatHello(
    {
      compatTag: message.compatTag,
      protocolVersion: message.protocolVersion,
      capabilities: message.capabilities ?? [],
      ...(message.maxFrameBytes !== undefined ? { maxFrameBytes: message.maxFrameBytes } : {})
    },
    { layer: 'hub', localVersion }
  )
  if (!parsed.ok) {
    return {
      ok: false,
      error: {
        ...parsed.error,
        upgradeTarget:
          parsed.error.code === 'LEGACY_PRE_BASELINE'
            ? message.type === 'hub.auth'
              ? 'node'
              : 'frontend'
            : parsed.error.upgradeTarget
      }
    }
  }

  const negotiated = negotiateProtocol({
    layer: 'hub',
    localVersion,
    remoteVersion: parsed.value.protocolVersion,
    localCapabilities,
    remoteCapabilities: parsed.value.capabilities,
    securityFloor: options.securityFloor
  })
  if (!negotiated.ok) {
    return {
      ok: false,
      error: {
        ...negotiated.error,
        upgradeTarget:
          negotiated.error.upgradeTarget === 'remote'
            ? message.type === 'hub.auth'
              ? 'node'
              : 'frontend'
            : negotiated.error.upgradeTarget === 'local'
              ? 'hub'
              : negotiated.error.upgradeTarget
      }
    }
  }

  const remoteMax = parsed.value.maxFrameBytes ?? localMaxFrameBytes
  return {
    ok: true,
    value: {
      wireVersion: negotiated.value.wireVersion,
      effectiveCapabilities: negotiated.value.effectiveCapabilities,
      maxFrameBytes: Math.min(localMaxFrameBytes, remoteMax)
    }
  }
}

export type HubAdmissionPolicy =
  | { readonly mode: 'secret'; readonly secret: string }
  | { readonly mode: 'public' }

export type VerifiedHubAdmission =
  | {
      readonly role: 'node'
      readonly nodeId: string
      readonly publicKey: string
      readonly name?: string
      readonly visibility: HubVisibility
      readonly allowedClients: readonly string[]
      readonly activeInvites: readonly string[]
    }
  | {
      readonly role: 'client'
      readonly clientId: string
      readonly publicKey: string
      readonly targetNodeId: string
      readonly inviteId?: string
      readonly hasValidHubSecret: boolean
    }

export function parseAndCheckFrameSize(raw: Buffer | Uint8Array | string): Result<HubClientMessage> {
  const byteLength = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength
  if (byteLength > MAX_HUB_FRAME_BYTES) {
    return err(
      createHarborError(
        'BACKPRESSURE',
        `Hub frame exceeds ${MAX_HUB_FRAME_BYTES} bytes limit`
      )
    )
  }
  let parsedJson: unknown
  try {
    const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
    parsedJson = JSON.parse(text)
  } catch {
    return err(createHarborError('INVALID_ARGUMENT', 'Malformed Hub JSON frame'))
  }
  const validated = HubClientMessageSchema.safeParse(parsedJson)
  if (!validated.success) {
    return err(createHarborError('INVALID_ARGUMENT', 'Invalid Hub wire message schema'))
  }
  return ok(validated.data)
}

export function verifyHubAdmission(
  policy: HubAdmissionPolicy | string,
  expectedNonce: string,
  message: HubClientMessage
): Result<VerifiedHubAdmission> {
  const normalizedPolicy: HubAdmissionPolicy =
    typeof policy === 'string' ? { mode: 'secret', secret: policy } : policy

  if (normalizedPolicy.mode === 'secret') {
    if (!normalizedPolicy.secret || normalizedPolicy.secret.length < HUB_SECRET_MIN_LENGTH) {
      return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
    }
  }

  if (message.type === 'hub.auth') {
    if (normalizedPolicy.mode === 'secret') {
      if (!message.secretHmac) {
        return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
      }
      const expectedHmac = computeHubAuthHmac(normalizedPolicy.secret, expectedNonce, message.nodeId)
      if (!constantTimeEqualHex(message.secretHmac, expectedHmac)) {
        return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
      }
    }
    const sigOk = verifyHubChallengeSignature(
      'node',
      expectedNonce,
      message.nodeId,
      message.nodeId,
      message.signature,
      message.publicKey
    )
    if (!sigOk) {
      return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
    }
    return ok({
      role: 'node',
      nodeId: message.nodeId,
      publicKey: message.publicKey,
      name: message.name,
      // Public multi-tenant Hub strictly forces paired_only stealth!
      visibility: normalizedPolicy.mode === 'public' ? 'paired_only' : message.visibility,
      allowedClients: message.allowedClients,
      activeInvites: message.activeInvites
    })
  }

  if (message.type === 'hub.auth_client') {
    const sigOk = verifyHubChallengeSignature(
      'client',
      expectedNonce,
      message.clientId,
      message.targetNodeId,
      message.signature,
      message.publicKey
    )
    if (!sigOk) {
      return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
    }
    let hasValidHubSecret = false
    if (normalizedPolicy.mode === 'secret' && message.secretHmac) {
      const expectedHmac = computeHubAuthHmac(normalizedPolicy.secret, expectedNonce, message.clientId)
      if (!constantTimeEqualHex(message.secretHmac, expectedHmac)) {
        return err(createHarborError('UNAUTHORIZED', 'Hub admission rejected'))
      }
      hasValidHubSecret = true
    }
    return ok({
      role: 'client',
      clientId: message.clientId,
      publicKey: message.publicKey,
      targetNodeId: message.targetNodeId,
      inviteId: message.inviteId,
      hasValidHubSecret
    })
  }

  return err(createHarborError('UNAUTHORIZED', 'Expected authentication message first'))
}
