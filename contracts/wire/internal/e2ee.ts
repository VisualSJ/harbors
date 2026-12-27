import { officialBrowserOrigin } from './host-origin.js'
import { MAX_HUB_FRAME_BYTES, OFFICIAL_HUB_NAME } from './hub.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { createHarborError, err, ok, type Result } from '../../primitives/index.js'

const HEX_64_RE = /^[a-f0-9]{64}$/
const HEX_128_RE = /^[a-f0-9]{128}$/
const INVITE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const ONE_TIME_SECRET_RE = /^[a-f0-9]{32,128}$/

export interface Ed25519KeyPair {
  readonly publicKey: string
  readonly secretKey: string
}

export interface X25519KeyPair {
  readonly publicKey: string
  readonly secretKey: string
}

export interface E2eeTranscriptInput {
  readonly initiatorId: string
  readonly initiatorPublicKey: string
  readonly initiatorEphPublicKey: string
  readonly initiatorNonce: string
  readonly responderNodeId: string
  readonly responderPublicKey: string
  readonly responderEphPublicKey: string
  readonly responderNonce: string
  readonly version?: 1 | 2
  readonly initiatorKind?: 'device' | 'node'
  readonly channelId?: string
  readonly inviteId?: string
  readonly canonicalHubKey?: string
  /**
   * When any v2 security or compat negotiation field is present, the transcript
   * upgrades to `harbor-e2ee-v2` and binds hub/channel context plus compatTag,
   * wireVersion, and canonical sorted effectiveCapabilities under Ed25519.
   */
  readonly compatTag?: string
  readonly maxFrameBytes?: number
  readonly wireVersion?: number
  readonly effectiveCapabilities?: readonly string[]
}

export interface DerivedE2eeKeys {
  readonly sendKey: Uint8Array
  readonly recvKey: Uint8Array
  readonly sasCode: string
  readonly transcriptHash: string
}

export interface SealedE2eeFrame {
  readonly seq: number
  readonly data: string
}

export interface E2eeChannel {
  readonly channelId: string
  seal(plaintext: Uint8Array): SealedE2eeFrame
  sealBytes(plaintext: Uint8Array): { seq: number; data: Uint8Array }
  open(seq: number, dataBase64: string | Uint8Array): Result<Uint8Array>
  lastSentSeq(): number
  lastReceivedSeq(): number
}

export interface PairLinkPayload {
  readonly nodeId: string
  readonly inviteId: string
  readonly oneTimeSecret: string
  readonly hubWsUrl?: string
  readonly hubSecret?: string
  readonly httpOrigin?: string
}

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === 'string' ? utf8ToBytes(input) : input
}

export function isValidHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX_64_RE.test(value)
}

export function randomHex(byteLength = 32): string {
  return bytesToHex(randomBytes(byteLength))
}

export function sha256Hex(data: Uint8Array | string): string {
  return bytesToHex(sha256(toBytes(data)))
}

export function hmacSha256Hex(secret: string, message: Uint8Array | string): string {
  return bytesToHex(hmac(sha256, utf8ToBytes(secret), toBytes(message)))
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64')
  }
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

export function base64ToBytes(encoded: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(encoded, 'base64'))
  }
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { secretKey, publicKey } = ed25519.keygen()
  return {
    publicKey: bytesToHex(publicKey),
    secretKey: bytesToHex(secretKey)
  }
}

export function publicKeyFromEd25519Secret(secretKeyHex: string): string {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(secretKeyHex)))
}

export function nodeIdFromPublicKey(publicKeyHex: string): string {
  if (!HEX_64_RE.test(publicKeyHex)) {
    throw new Error('Invalid Ed25519 public key hex')
  }
  return bytesToHex(sha256(hexToBytes(publicKeyHex)))
}

export function signEd25519(message: Uint8Array | string, secretKeyHex: string): string {
  if (!HEX_64_RE.test(secretKeyHex)) {
    throw new Error('Invalid Ed25519 secret key hex')
  }
  return bytesToHex(ed25519.sign(toBytes(message), hexToBytes(secretKeyHex)))
}

export function verifyEd25519(
  signatureHex: string,
  message: Uint8Array | string,
  publicKeyHex: string
): boolean {
  if (!HEX_128_RE.test(signatureHex) || !HEX_64_RE.test(publicKeyHex)) {
    return false
  }
  try {
    return ed25519.verify(hexToBytes(signatureHex), toBytes(message), hexToBytes(publicKeyHex))
  } catch {
    return false
  }
}

export function generateX25519KeyPair(): X25519KeyPair {
  const { secretKey, publicKey } = x25519.keygen()
  return {
    publicKey: bytesToHex(publicKey),
    secretKey: bytesToHex(secretKey)
  }
}

export function canonicalizeE2eeCapabilities(
  capabilities: readonly string[] | undefined
): string[] {
  if (!capabilities || capabilities.length === 0) return []
  return [...new Set(capabilities)].sort((a, b) => a.localeCompare(b))
}

function normalizeIpv6Host(hostname: string): string {
  const lower = hostname.toLowerCase().replace(/\.+$/, '')
  return lower.includes(':') && !lower.startsWith('[') ? `[${lower}]` : lower
}

export function isLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (host === 'localhost' || host === '::1') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  return false
}

export function isPrivateOrLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (isLoopbackHostname(host)) return true
  const ipv4 = host.startsWith('::ffff:') ? host.slice(7) : host
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true
  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true
  return false
}

export function isPublicPlaintextWsUrl(rawUrl: string): boolean {
  try {
    const trimmed = rawUrl.trim()
    const parsed = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `ws://${trimmed}`)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'http:') return false
    return !isPrivateOrLoopbackHostname(parsed.hostname)
  } catch {
    return false
  }
}

export function deriveCanonicalHubKey(input: {
  readonly url?: string
  readonly hubId?: string
  readonly isLan?: boolean
  readonly hostNodeId?: string
  readonly hubPublicKey?: string
}): string {
  if ((input.isLan || input.hubId === 'lan' || input.hubId === 'local') && input.hostNodeId) {
    return `lan:${input.hostNodeId.toLowerCase()}`
  }
  const rawUrl = input.url?.trim()
  if (!rawUrl) {
    if (input.hubId) return `hub:${input.hubId}`
    return 'unknown'
  }
  const withProto = /^[a-z]+:\/\//i.test(rawUrl) ? rawUrl : `ws://${rawUrl}`
  const parsed = new URL(withProto)
  let scheme = parsed.protocol.toLowerCase()
  if (scheme === 'https:') scheme = 'wss:'
  else if (scheme === 'http:') scheme = 'ws:'
  if (scheme !== 'ws:' && scheme !== 'wss:') {
    throw new Error(`Unsupported Hub URL scheme: ${scheme}`)
  }
  const host = normalizeIpv6Host(parsed.hostname)
  const port = parsed.port
  const isDefaultPort = (scheme === 'wss:' && port === '443') || (scheme === 'ws:' && port === '80')
  const hostPort = port && !isDefaultPort ? `${host}:${port}` : host
  let path = parsed.pathname.replace(/\/{2,}/g, '/')
  if (!path || path === '/') {
    path = '/ws'
  } else {
    path = path.replace(/\/+$/, '') || '/ws'
  }
  const base = `${scheme}//${hostPort}${path}`
  if (input.hubPublicKey && HEX_64_RE.test(input.hubPublicKey)) {
    return `${base}#fp:${sha256Hex(input.hubPublicKey).slice(0, 16)}`
  }
  return base
}

export function computeE2eeTranscriptHash(input: E2eeTranscriptInput): string {
  const bindCompat =
    input.compatTag !== undefined ||
    input.wireVersion !== undefined ||
    input.effectiveCapabilities !== undefined
  const useV2 =
    input.version === 2 ||
    (input.version !== 1 &&
      (input.initiatorKind !== undefined ||
        input.channelId !== undefined ||
        input.inviteId !== undefined ||
        input.canonicalHubKey !== undefined ||
        bindCompat))
  if (useV2) {
    const canonicalCaps = canonicalizeE2eeCapabilities(input.effectiveCapabilities).join(',')
    const canonical = [
      'harbor-e2ee-v2',
      input.initiatorId,
      input.initiatorPublicKey,
      input.initiatorEphPublicKey,
      input.initiatorNonce,
      input.responderNodeId,
      input.responderPublicKey,
      input.responderEphPublicKey,
      input.responderNonce,
      input.initiatorKind ?? '',
      input.channelId ?? '',
      input.inviteId ?? '',
      input.canonicalHubKey ?? '',
      ...(bindCompat
        ? [
            input.compatTag ?? '',
            input.wireVersion !== undefined ? String(input.wireVersion) : '',
            canonicalCaps,
            String(input.maxFrameBytes ?? MAX_HUB_FRAME_BYTES)
          ]
        : [])
    ].join('|')
    return sha256Hex(canonical)
  }
  const canonical = [
    'harbor-e2ee-v1',
    input.initiatorId,
    input.initiatorPublicKey,
    input.initiatorEphPublicKey,
    input.initiatorNonce,
    input.responderNodeId,
    input.responderPublicKey,
    input.responderEphPublicKey,
    input.responderNonce
  ].join('|')
  return sha256Hex(canonical)
}

export function signE2eeTranscript(
  role: 'initiator' | 'responder',
  transcriptHashHex: string,
  secretKeyHex: string
): string {
  if (!HEX_64_RE.test(transcriptHashHex)) {
    throw new Error('Invalid transcript hash')
  }
  const domain = role === 'initiator' ? 'harbor-e2ee-init:' : 'harbor-e2ee-resp:'
  return signEd25519(concatBytes(utf8ToBytes(domain), hexToBytes(transcriptHashHex)), secretKeyHex)
}

export function verifyE2eeTranscript(
  role: 'initiator' | 'responder',
  transcriptHashHex: string,
  signatureHex: string,
  publicKeyHex: string
): boolean {
  if (!HEX_64_RE.test(transcriptHashHex)) {
    return false
  }
  const domain = role === 'initiator' ? 'harbor-e2ee-init:' : 'harbor-e2ee-resp:'
  return verifyEd25519(
    signatureHex,
    concatBytes(utf8ToBytes(domain), hexToBytes(transcriptHashHex)),
    publicKeyHex
  )
}

export function deriveSasCode(transcriptHashHex: string): string {
  if (!HEX_64_RE.test(transcriptHashHex)) {
    throw new Error('Invalid transcript hash')
  }
  const raw = hkdf(
    sha256,
    hexToBytes(transcriptHashHex),
    undefined,
    utf8ToBytes('harbor-e2ee-sas-v1'),
    4
  )
  const num = (((raw[0]! << 24) | (raw[1]! << 16) | (raw[2]! << 8) | raw[3]!) >>> 0) % 1_000_000
  return String(num).padStart(6, '0')
}

export function deriveE2eeSessionKeys(
  role: 'initiator' | 'responder',
  myEphSecretKeyHex: string,
  peerEphPublicKeyHex: string,
  transcriptHashHex: string
): Result<DerivedE2eeKeys> {
  if (
    !HEX_64_RE.test(myEphSecretKeyHex) ||
    !HEX_64_RE.test(peerEphPublicKeyHex) ||
    !HEX_64_RE.test(transcriptHashHex)
  ) {
    return err(createHarborError('INVALID_ARGUMENT', 'Malformed E2EE ephemeral key or transcript hash'))
  }
  try {
    const shared = x25519.getSharedSecret(hexToBytes(myEphSecretKeyHex), hexToBytes(peerEphPublicKeyHex))
    let nonZero = 0
    for (const byte of shared) nonZero |= byte
    if (nonZero === 0) {
      return err(createHarborError('UNAUTHORIZED', 'Rejected low-order X25519 shared secret'))
    }
    const okm = hkdf(
      sha256,
      shared,
      hexToBytes(transcriptHashHex),
      utf8ToBytes('harbor-e2ee-keys-v1'),
      64
    )
    const initToResp = okm.slice(0, 32)
    const respToInit = okm.slice(32, 64)
    return ok({
      sendKey: role === 'initiator' ? initToResp : respToInit,
      recvKey: role === 'initiator' ? respToInit : initToResp,
      sasCode: deriveSasCode(transcriptHashHex),
      transcriptHash: transcriptHashHex
    })
  } catch {
    return err(createHarborError('UNAUTHORIZED', 'Failed to derive E2EE session keys'))
  }
}

function encodeNonce12(seq: number): Uint8Array {
  const nonce = new Uint8Array(12)
  const view = new DataView(nonce.buffer)
  const high = Math.floor(seq / 0x1_0000_0000)
  const low = seq >>> 0
  view.setUint32(4, high, false)
  view.setUint32(8, low, false)
  return nonce
}

export function createE2eeChannel(options: {
  readonly channelId: string
  readonly role: 'initiator' | 'responder'
  readonly sendKey: Uint8Array
  readonly recvKey: Uint8Array
}): E2eeChannel {
  const sendDirection = options.role === 'initiator' ? 'i2r' : 'r2i'
  const recvDirection = options.role === 'initiator' ? 'r2i' : 'i2r'
  let sentSeq = 0
  let recvSeq = 0

  function sealBytes(plaintext: Uint8Array) {
    sentSeq += 1
    const nonce = encodeNonce12(sentSeq)
    const aad = utf8ToBytes(`${options.channelId}:${sendDirection}:${sentSeq}`)
    return { seq: sentSeq, data: chacha20poly1305(options.sendKey, nonce, aad).encrypt(plaintext) }
  }

  return {
    channelId: options.channelId,
    lastSentSeq: () => sentSeq,
    lastReceivedSeq: () => recvSeq,
    seal(plaintext: Uint8Array): SealedE2eeFrame {
      const sealed = sealBytes(plaintext)
      return { seq: sealed.seq, data: bytesToBase64(sealed.data) }
    },
    sealBytes,
    open(seq: number, dataBase64: string | Uint8Array): Result<Uint8Array> {
      if (!Number.isSafeInteger(seq) || seq <= 0) {
        return err(createHarborError('INVALID_ARGUMENT', 'Invalid E2EE frame sequence number'))
      }
      if (seq <= recvSeq) {
        return err(createHarborError('UNAUTHORIZED', `E2EE replay rejected (seq=${seq}, last=${recvSeq})`))
      }
      if (seq !== recvSeq + 1) {
        return err(createHarborError('UNAUTHORIZED', `E2EE out-of-order frame rejected (seq=${seq}, expected=${recvSeq + 1})`))
      }
      try {
        const ciphertext = typeof dataBase64 === 'string' ? base64ToBytes(dataBase64) : dataBase64
        const nonce = encodeNonce12(seq)
        const aad = utf8ToBytes(`${options.channelId}:${recvDirection}:${seq}`)
        const plaintext = chacha20poly1305(options.recvKey, nonce, aad).decrypt(ciphertext)
        recvSeq = seq
        return ok(plaintext)
      } catch {
        return err(createHarborError('UNAUTHORIZED', 'E2EE AEAD authentication failed'))
      }
    }
  }
}

export function computeInviteProof(oneTimeSecret: string, transcriptHashHex: string): string {
  return hmacSha256Hex(oneTimeSecret, `harbor-pair-v1:${transcriptHashHex}`)
}

export function verifyInviteProof(
  proofHex: string,
  oneTimeSecret: string,
  transcriptHashHex: string
): boolean {
  if (!HEX_64_RE.test(proofHex)) return false
  return constantTimeEqualHex(proofHex, computeInviteProof(oneTimeSecret, transcriptHashHex))
}

export function computeHubAuthHmac(hubSecret: string, nonce: string, actorId: string): string {
  return hmacSha256Hex(hubSecret, `harbor-hub-auth-v1:${nonce}:${actorId}`)
}

export function signHubChallenge(
  role: 'node' | 'client',
  nonce: string,
  actorId: string,
  targetNodeId: string,
  secretKeyHex: string
): string {
  const payload =
    role === 'node'
      ? `harbor-hub-node-v1:${nonce}:${actorId}`
      : `harbor-hub-client-v1:${nonce}:${actorId}:${targetNodeId}`
  return signEd25519(payload, secretKeyHex)
}

export function verifyHubChallengeSignature(
  role: 'node' | 'client',
  nonce: string,
  actorId: string,
  targetNodeId: string,
  signatureHex: string,
  publicKeyHex: string
): boolean {
  if (!HEX_64_RE.test(publicKeyHex) || nodeIdFromPublicKey(publicKeyHex) !== actorId) {
    return false
  }
  const payload =
    role === 'node'
      ? `harbor-hub-node-v1:${nonce}:${actorId}`
      : `harbor-hub-client-v1:${nonce}:${actorId}:${targetNodeId}`
  return verifyEd25519(signatureHex, payload, publicKeyHex)
}

export function buildPairUrl(input: {
  readonly baseUrl: string
  readonly nodeId: string
  readonly inviteId: string
  readonly oneTimeSecret: string
  readonly hubWsUrl?: string
  readonly hubSecret?: string
}): string {
  const base = input.baseUrl.replace(/#.*$/, '').replace(/\/?$/, '/')
  const params = new URLSearchParams()
  params.set('pair', `${input.nodeId}.${input.inviteId}.${input.oneTimeSecret}`)
  if (input.hubWsUrl) params.set('hub', input.hubWsUrl)
  if (input.hubSecret) params.set('hs', input.hubSecret)
  return `${base}#${params.toString()}`
}

export function parsePairUrl(rawInput: string): Result<PairLinkPayload> {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return err(createHarborError('INVALID_ARGUMENT', 'Empty pairing link'))
  }
  let httpOrigin: string | undefined
  let fragment = trimmed
  if (/^https?:\/\//i.test(trimmed) || /^wss?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        httpOrigin = parsed.origin
      } else if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
        httpOrigin = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`
      }
      if (!parsed.hash || parsed.hash.length <= 1) {
        return err(createHarborError('INVALID_ARGUMENT', 'Pairing URL is missing #pair fragment'))
      }
      fragment = parsed.hash.slice(1)
    } catch {
      return err(createHarborError('INVALID_ARGUMENT', 'Invalid pairing URL'))
    }
  } else if (fragment.startsWith('#')) {
    fragment = fragment.slice(1)
  }

  let pairToken = fragment
  let hubWsUrl: string | undefined
  let hubSecret: string | undefined
  if (fragment.includes('=')) {
    const params = new URLSearchParams(fragment)
    const pairParam = params.get('pair')
    if (!pairParam) {
      return err(createHarborError('INVALID_ARGUMENT', 'Pairing fragment is missing pair parameter'))
    }
    pairToken = pairParam
    hubWsUrl = params.get('hub') ?? undefined
    hubSecret = params.get('hs') ?? undefined
  }

  const parts = pairToken.split('.')
  if (parts.length !== 3) {
    return err(createHarborError('INVALID_ARGUMENT', 'Malformed #pair token; expected <nodeId>.<inviteId>.<oneTimeSecret>'))
  }
  const [nodeId, inviteId, oneTimeSecret] = parts
  if (!nodeId || !HEX_64_RE.test(nodeId)) {
    return err(createHarborError('INVALID_ARGUMENT', 'Invalid nodeId in pairing token'))
  }
  if (!inviteId || !INVITE_ID_RE.test(inviteId)) {
    return err(createHarborError('INVALID_ARGUMENT', 'Invalid inviteId in pairing token'))
  }
  if (!oneTimeSecret || !ONE_TIME_SECRET_RE.test(oneTimeSecret)) {
    return err(createHarborError('INVALID_ARGUMENT', 'Invalid oneTimeSecret in pairing token'))
  }
  if (!hubWsUrl && httpOrigin) {
    const originUrl = new URL(httpOrigin)
    hubWsUrl = `${originUrl.protocol === 'https:' ? 'wss:' : 'ws:'}//${originUrl.host}/ws`
  }
  if (httpOrigin && new URL(httpOrigin).hostname.endsWith('.' + OFFICIAL_HUB_NAME)) {
    const expected = officialBrowserOrigin(nodeId)
    const params = new URLSearchParams(fragment)
    if (httpOrigin !== expected || hubWsUrl !== expected.replace('https:', 'wss:') + '/ws' ||
        hubSecret !== undefined || params.getAll('hub').length > 1 || params.getAll('pair').length > 1) {
      return err(createHarborError('INVALID_ARGUMENT', 'Relay invitation origin mismatch'))
    }
  }
  return ok({
    nodeId,
    inviteId,
    oneTimeSecret,
    ...(hubWsUrl ? { hubWsUrl } : {}),
    ...(hubSecret ? { hubSecret } : {}),
    ...(httpOrigin ? { httpOrigin } : {})
  })
}
