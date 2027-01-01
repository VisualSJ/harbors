import { z } from 'zod'
import {
  COMPAT_PROTOCOL_TAG,
  ProtocolCompatErrorSchema,
  type ProtocolCompatError
} from '../../compat/index.js'
import type { HubLinkState } from '../../events/index.js'

// Official outer routing handshake evolves independently of the business RPC version.
export const GATEWAY_WIRE_VERSION = 1
export const MAX_HUB_FRAME_BYTES = 4 * 1024 * 1024
export const HUB_SECRET_MIN_LENGTH = 24
export const INVITE_TTL_MS = 120_000
export const HUB_CLOSE_REASON_INVITE_EXPIRED = 'invite_expired' as const
export const OFFICIAL_HUB_ID = 'official' as const
export const OFFICIAL_HUB_NAME = 'relay.itharbors.com' as const
export const OFFICIAL_HUB_URL = 'wss://relay.itharbors.com/ws' as const
export const OFFICIAL_HUB_WEB_URL = 'https://relay.itharbors.com' as const

const hex64 = z.string().regex(/^[a-f0-9]{64}$/)
const hex128 = z.string().regex(/^[a-f0-9]{128}$/)
const safeId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/)
const inviteIdSchema = z.string().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/)

export const HubVisibilitySchema = z.enum(['paired_only', 'discoverable'])
export type HubVisibility = z.infer<typeof HubVisibilitySchema>

export const HubEnvelopePayloadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('e2ee.init'),
      initiatorKind: z.enum(['device', 'node']),
      initiatorName: z.string().max(160).optional(),
      initiatorPublicKey: hex64,
      ephPublicKey: hex64,
      nonce: hex64,
      inviteId: inviteIdSchema.optional(),
      action: z.enum(['status', 'request']).optional(),
      transcriptVersion: z.union([z.literal(1), z.literal(2)]).optional(),
      canonicalHubKey: z.string().max(256).optional(),
      compatTag: z.literal(COMPAT_PROTOCOL_TAG).optional(),
      protocolVersion: z.number().int().positive().safe().optional(),
      maxFrameBytes: z.number().int().positive().safe().optional(),
      capabilities: z.array(z.string().min(1).max(128)).max(256).optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('e2ee.resp'),
      responderNodeId: hex64,
      responderName: z.string().max(160).optional(),
      responderPublicKey: hex64,
      ephPublicKey: hex64,
      nonce: hex64,
      signature: hex128,
      transcriptVersion: z.union([z.literal(1), z.literal(2)]).optional(),
      canonicalHubKey: z.string().max(256).optional(),
      compatTag: z.literal(COMPAT_PROTOCOL_TAG).optional(),
      protocolVersion: z.number().int().positive().safe().optional(),
      wireVersion: z.number().int().positive().safe().optional(),
      maxFrameBytes: z.number().int().positive().safe().optional(),
      capabilities: z.array(z.string().min(1).max(128)).max(256).optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('e2ee.auth'),
      signature: hex128,
      inviteProof: hex64.optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('e2ee.state'),
      state: z.enum(['unpaired', 'pending', 'authorized', 'denied', 'expired', 'revoked']),
      code: z.string().regex(/^\d{6}$/).optional(),
      expiresAtMs: z.number().int().nonnegative().optional(),
      multiHost: z.boolean().optional(),
      reason: z.string().max(256).optional()
    })
    .strict(),
  z
    .object({
      kind: z.literal('e2ee.frame'),
      seq: z.number().int().positive().safe(),
      data: z.string().min(1).max(MAX_HUB_FRAME_BYTES)
    })
    .strict(),
  z
    .object({
      kind: z.literal('e2ee.close'),
      code: z.number().int().min(1000).max(4999).optional(),
      reason: z.string().max(256).optional(),
      compatError: ProtocolCompatErrorSchema.optional()
    })
    .strict()
])

export type HubEnvelopePayload = z.infer<typeof HubEnvelopePayloadSchema> | BinaryPayload

export const HubClientMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hub.auth'),
      role: z.literal('node'),
      nodeId: hex64,
      publicKey: hex64,
      signature: hex128,
      secretHmac: hex64.optional(),
      name: z.string().max(160).optional(),
      visibility: HubVisibilitySchema.default('paired_only'),
      allowedClients: z.array(hex64).max(1024).default([]),
      activeInvites: z.array(inviteIdSchema).max(128).default([]),
      compatTag: z.string().min(1).max(64).optional(),
      protocolVersion: z.number().int().positive().safe().optional(),
      capabilities: z.array(z.string().min(1).max(128)).max(256).optional(),
      maxFrameBytes: z.number().int().positive().safe().optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('hub.auth_client'),
      clientId: hex64,
      publicKey: hex64,
      signature: hex128,
      targetNodeId: hex64,
      inviteId: inviteIdSchema.optional(),
      secretHmac: hex64.optional(),
      compatTag: z.string().min(1).max(64).optional(),
      protocolVersion: z.number().int().positive().safe().optional(),
      capabilities: z.array(z.string().min(1).max(128)).max(256).optional(),
      maxFrameBytes: z.number().int().positive().safe().optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('hub.sync_policy'),
      name: z.string().max(160).optional(),
      visibility: HubVisibilitySchema,
      allowedClients: z.array(hex64).max(1024),
      activeInvites: z.array(inviteIdSchema).max(128)
    })
    .strict(),
  z
    .object({
      type: z.literal('hub.query_directory'),
      targetNodeIds: z.array(hex64).max(512).optional()
    })
    .strict(),
  z
    .object({
      type: z.literal('hub.relay'),
      toId: hex64,
      channelId: safeId,
      payload: HubEnvelopePayloadSchema
    })
    .strict(),
  z
    .object({
      type: z.literal('hub.ping'),
      ts: z.number().nonnegative().safe()
    })
    .strict()
])

export type HubClientMessage = z.infer<typeof HubClientMessageSchema>

export interface HubDirectoryEntry {
  readonly nodeId: string
  readonly publicKey: string
  readonly name?: string
  readonly visibility: HubVisibility
}

export type HubServerMessage =
  | {
      readonly type: 'hub.challenge'
      readonly nonce: string
      readonly serverTimeMs: number
      readonly compatTag?: string
      readonly protocolVersion?: number
      readonly maxFrameBytes?: number
      readonly capabilities?: readonly string[]
    }
  | {
      readonly type: 'hub.welcome'
      readonly connectionId: string
      readonly actorId: string
      readonly role: 'node' | 'client'
      readonly serverTimeMs: number
      readonly compatTag?: string
      readonly protocolVersion?: number
      readonly wireVersion?: number
      readonly maxFrameBytes?: number
      readonly buildId?: string
      readonly capabilities?: readonly string[]
      readonly effectiveCapabilities?: readonly string[]
    }
  | {
      readonly type: 'hub.directory'
      readonly nodes: readonly HubDirectoryEntry[]
    }
  | {
      readonly type: 'hub.relay'
      readonly fromId: string
      readonly toId: string
      readonly channelId: string
      readonly payload: HubEnvelopePayload
    }
  | {
      readonly type: 'hub.peer_offline'
      readonly targetId: string
      readonly channelId?: string
    }
  | {
      readonly type: 'hub.pong'
      readonly ts: number
      readonly serverTimeMs: number
    }
  | {
      readonly type: 'hub.error'
      readonly code: string
      readonly message: string
      readonly compatError?: ProtocolCompatError
    }

export interface HubUpstreamConfig {
  readonly hubId: string
  readonly canonicalHubKey?: string
  readonly name: string
  readonly url: string
  readonly secret?: string
  readonly requiresSecret?: boolean
  readonly enabled: boolean
  readonly visibility: HubVisibility
}

export interface HubUpstreamStatus {
  readonly hubId: string
  readonly canonicalHubKey?: string
  readonly name: string
  readonly url: string
  readonly isPublic?: boolean
  readonly enabled: boolean
  readonly visibility: HubVisibility
  readonly online: boolean
  readonly linkState?: HubLinkState
  readonly rttMs?: number
  readonly lastError?: string
}

export interface HubPendingPairing {
  readonly requestId: string
  readonly kind: 'device' | 'node'
  readonly peerId: string
  readonly publicKey: string
  readonly name: string
  readonly hubId: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly code: string
  readonly expiresAtMs: number
}

export interface HubAuthorizedDevice {
  readonly deviceId: string
  readonly publicKey?: string
  readonly name: string
  readonly hubId?: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly ip?: string
  readonly approvedAtMs: number
  readonly lastSeenAtMs?: number
  readonly expiresAtMs: number
}

export interface HubInviteResult {
  readonly inviteId: string
  readonly kind?: 'device' | 'node'
  readonly hubId: string
  readonly canonicalHubKey?: string
  readonly hubName: string
  readonly url: string
  readonly expiresAtMs: number
  readonly ttlMs?: number
  readonly serverTimeMs?: number
  readonly pairWebWarning?: string
}

export interface DirectDiagnostics {
  attempts: number
  hostProvider?: string
  browserProvider?: string
  lastFailure?: 'timeout' | 'negotiation' | 'disconnected' | 'delivery'
  fullIce: boolean
  ipv4: boolean
  ipv6: boolean
  mdns: boolean
  mdnsQuery: boolean
  srflx: boolean
  network?: { family: 4 | 6; scope: 'lan' | 'public' | 'unknown' }
}

export interface HubStatus {
  /** Route of the requesting E2EE browser only. Absent on older hosts and other transports. */
  readonly directDiagnostics?: DirectDiagnostics
  readonly connectionPath?: 'lan' | 'official' | 'custom' | 'p2p' | 'p2p-lan'
  readonly nodeId: string
  readonly publicKey: string
  readonly name?: string
  readonly serverTimeMs?: number
  readonly allowLan: boolean
  readonly accessEnabled?: Readonly<Record<'node' | 'device', boolean>>
  readonly inviteHosts?: Readonly<Partial<Record<'node' | 'device', string>>>
  /** Missing on older hosts. Null denotes the legacy wildcard listener. */
  readonly lanBindHosts?: readonly string[] | null
  readonly lanCandidates?: readonly { readonly name: string; readonly address: string }[]
  readonly lanInterfaces?: readonly { readonly name: string; readonly address: string }[]
  readonly lanLinkState?: HubLinkState
  readonly lanLastError?: string
  readonly lanPort?: number
  readonly lanUrls: readonly string[]
  readonly lanWsUrl?: string
  readonly lanCanonicalHubKey?: string
  readonly hasLanSecret?: boolean
  readonly lanSecret?: string
  readonly lanInviteUrl?: string
  readonly lanInviteExpiresAtMs?: number
  readonly allowOfficial: boolean
  readonly directEnabled?: boolean
  readonly publicStunEnabled?: boolean
  readonly canEnableDirect?: boolean
  readonly officialUrl: string
  readonly officialCanonicalHubKey?: string
  readonly officialWebUrl: string
  readonly officialOnline: boolean
  readonly officialLinkState?: HubLinkState
  readonly officialRttMs?: number
  readonly officialLastError?: string
  readonly officialInviteUrl?: string
  readonly officialInviteExpiresAtMs?: number
  readonly pairWebBaseUrl?: string
  readonly pairWebUrlWarning?: string
  readonly restoreError?: string
  readonly securityPersistenceDegraded?: boolean
  readonly securityPersistenceWarning?: string
  readonly auditDegraded?: boolean
  readonly warning?: string
  readonly upstreams: readonly HubUpstreamStatus[]
  readonly pending: readonly HubPendingPairing[]
  readonly devices: readonly HubAuthorizedDevice[]
}

const optionalHubSecret = z
  .string()
  .trim()
  .max(512)
  .refine(
    (s) => s.length === 0 || s.length >= HUB_SECRET_MIN_LENGTH,
    `Hub secret must be empty (public mode) or at least ${HUB_SECRET_MIN_LENGTH} chars`
  )
  .optional()

export const HubManageParamsSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('setAccess'),
    preserveLan: z.boolean().optional(),
    kind: z.enum(['node', 'device']),
    enabled: z.boolean()
  }).strict(),
  z.object({
    action: z.literal('setInviteHost'),
    kind: z.enum(['node', 'device']),
    host: z.string().trim().min(1).max(64).nullable()
  }).strict(),
  z
    .object({
      action: z.literal('setLan'),
      hosts: z.array(z.string().trim().min(1).max(64)).min(1).max(128).optional(),
      enabled: z.boolean(),
      host: z.string().trim().min(1).max(256).optional()
    })
    .strict(),
  z.object({ action: z.literal('setDirect'), enabled: z.boolean(), publicStun: z.boolean().optional() }).strict(),
  z
    .object({
      action: z.literal('setOfficial'),
      enabled: z.boolean()
    })
    .strict(),
  z
    .object({
      action: z.literal('setPairWebBaseUrl'),
      url: z.string().trim().max(1024).nullable()
    })
    .strict(),
  z
    .object({
      action: z.literal('addUpstream'),
      name: z.string().trim().min(1).max(120),
      url: z.string().trim().min(5).max(1024),
      secret: optionalHubSecret,
      visibility: HubVisibilitySchema.optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('updateUpstream'),
      hubId: safeId,
      name: z.string().trim().min(1).max(120).optional(),
      url: z.string().trim().min(5).max(1024).optional(),
      secret: optionalHubSecret,
      enabled: z.boolean().optional(),
      visibility: HubVisibilitySchema.optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('removeUpstream'),
      hubId: safeId
    })
    .strict(),
  z
    .object({
      action: z.literal('createInvite'),
      hubId: z.string().trim().min(1).max(128).optional(),
      host: z.string().trim().min(1).max(256).optional(),
      kind: z.enum(['device', 'node']).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('decidePairing'),
      requestId: z.string().trim().min(1).max(128),
      allow: z.boolean(),
      fullTrust: z.literal(true).optional(),
      expiresInDays: z.number().int().min(1).max(3650).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('setDeviceExpiry'),
      deviceId: z.string().trim().min(1).max(128),
      expiresInDays: z.number().int().min(1).max(3650).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal('revokeDevice'),
      deviceId: z.string().trim().min(1).max(128)
    })
    .strict()
])

export type HubManageParams = z.infer<typeof HubManageParamsSchema>

/** A welcome confirms the challenge for this socket. It cannot grant extra features. */
export function matchesHubWelcome(
  msg: Extract<HubServerMessage, { type: 'hub.welcome' }>,
  expected: { readonly wireVersion: number; readonly effectiveCapabilities: readonly string[]; readonly maxFrameBytes: number },
  role: 'node' | 'client', actorId: string, remoteVersion: number
): boolean {
  const caps = msg.effectiveCapabilities
  return msg.compatTag === COMPAT_PROTOCOL_TAG && msg.role === role && msg.actorId === actorId &&
    msg.protocolVersion === remoteVersion && msg.wireVersion === expected.wireVersion &&
    Number.isSafeInteger(msg.maxFrameBytes) && msg.maxFrameBytes === expected.maxFrameBytes &&
    Array.isArray(caps) && caps.length === expected.effectiveCapabilities.length &&
    expected.effectiveCapabilities.every(cap => caps.includes(cap))
}

/** Size the forwarded envelope before seal() consumes a sequence number.
 * IDs are ASCII, both endpoint identities are 64 hex characters. */
export function fitsRelayFrame(bytes: number, channelId: string, seq: number, limit: number, binary = false): boolean {
  if (binary) return 140 + channelId.length + bytes + 16 <= Math.min(limit, MAX_HUB_FRAME_BYTES)
  const id = '0'.repeat(64)
  const overhead = JSON.stringify({
    type: 'hub.relay', fromId: id, toId: id, channelId,
    payload: { kind: 'e2ee.frame', seq, data: '' }
  }).length
  return overhead + 4 * Math.ceil((bytes + 16) / 3) <= limit
}

export const BINARY_RELAY = 'binary-relay-v1'
type BinaryPayload = { kind: 'e2ee.frame'; seq: number; data: Uint8Array }
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** H R 1, channel length, big endian sequence, hex destination, optional Hub-stamped source, channel, ciphertext. */
export function encodeBinaryRelay(toId: string, channelId: string, payload: BinaryPayload, fromId?: string): Uint8Array<ArrayBuffer> {
  const ids = toId + (fromId ?? '') + channelId
  const out = new Uint8Array(12 + ids.length + payload.data.length)
  out.set([72, 82, 1, channelId.length])
  new DataView(out.buffer).setBigUint64(4, BigInt(payload.seq))
  out.set(encoder.encode(ids), 12)
  out.set(payload.data, 12 + ids.length)
  return out
}

export function decodeBinaryRelay(bytes: Uint8Array, forwarded: boolean, limit: number) {
  const start = forwarded ? 140 : 76
  const end = start + (bytes[3] ?? 0)
  if (bytes.length > Math.min(limit, MAX_HUB_FRAME_BYTES) || bytes.length < end + 16 ||
      bytes[0] !== 72 || bytes[1] !== 82 || bytes[2] !== 1) throw Error('Invalid binary relay')
  const seq = Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(4))
  if (!Number.isSafeInteger(seq) || seq < 1) throw Error('Invalid relay sequence')
  const toId = hex64.parse(decoder.decode(bytes.subarray(12, 76)))
  const fromId = forwarded ? hex64.parse(decoder.decode(bytes.subarray(76, start))) : ''
  const channelId = safeId.parse(decoder.decode(bytes.subarray(start, end)))
  return { type: 'hub.relay' as const, fromId, toId, channelId,
    payload: { kind: 'e2ee.frame' as const, seq, data: bytes.subarray(end) } }
}
