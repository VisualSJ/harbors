import { standbyRelay } from './standby.js'
import { DIAL_DEFERRED, foreground, onWake } from './retry.js'
import { forgetDrafts } from './boot-drafts.js'
import { browserDirect, supportsLocalIce, watchNetwork } from './direct-browser.js'
import {
  CONTINUITY, DIRECT_PUBLIC, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS, DIRECT, createDirectPath, officialBrowserOrigin,
  BINARY_RELAY,
  OFFICIAL_HUB_NAME,
  relayHostNodeId,
  decodeBinaryRelay,
  encodeBinaryRelay,
  canonicalizeE2eeCapabilities,
  CAPABILITY_RELAY_REQUIREMENTS,
  checkCompatChainRange,
  CLIENT_CAPABILITIES,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  computeE2eeTranscriptHash,
  computeInviteProof,
  computePathEffectiveCapabilities,
  createE2eeChannel,
  createProtocolCompatError,
  decodeJsonPayload,
  deriveCanonicalHubKey,
  deriveE2eeSessionKeys,
  encodeFrame,
  encodeJsonFrame,
  FRAME_KIND,
  FrameDecoder,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  GATEWAY_WIRE_VERSION, HUB_CAPABILITIES, matchesHubWelcome,
  HUB_CLOSE_REASON_INVITE_EXPIRED,
  isPrivateOrLoopbackHostname,
  isValidHex64,
  MAX_HUB_FRAME_BYTES, fitsRelayFrame,
  negotiateProtocol,
  nodeIdFromPublicKey,
  normalizeBuildId,
  parseCompatHello,
  parsePairUrl,
  publicKeyFromEd25519Secret,
  randomHex,
  runCompatDown,
  runCompatUp,
  signEd25519,
  verifyEd25519,
  verifyE2eeTranscript,
  WS_CLOSE_CODES,
  type CompatStep,
  type E2eeChannel,
  type Ed25519KeyPair,
  type HubServerMessage,
  type LanAccess,
  type PairLinkPayload,
  type ProtocolCompatError
} from '@harbor/contracts'
import {
  assertRelayAuthorized,
  isStandaloneRelayMode,
  RelayBlockedError
} from './relay-allowlist.js'

export interface HubCompatRuntimeOptions {
  readonly signal?: AbortSignal
  readonly deadline?: number
  readonly manual?: boolean
  readonly protocolVersion?: number
  readonly capabilities?: readonly string[]
  readonly compatSteps?: readonly CompatStep<any, any>[]
  readonly relayCapabilityRequirements?: Readonly<Record<string, readonly string[]>>
  readonly localBuildId?: string
}

let lastHubBuildMismatch = false
export function getLastHubBuildMismatch(): boolean {
  return lastHubBuildMismatch
}

export function isSameOriginHubWs(hubWsUrl: string): boolean {
  if (typeof location === 'undefined' || !location.host) return false
  try {
    const parsed = new URL(hubWsUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false
    return parsed.host.toLowerCase() === location.host.toLowerCase()
  } catch {
    return false
  }
}

function readBrowserBuildId(override?: string): string | undefined {
  const fromOverride = normalizeBuildId(override)
  if (fromOverride) return fromOverride
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="harbor-build-id"]')?.getAttribute('content')
    const normalized = normalizeBuildId(meta)
    if (normalized) return normalized
  }
  return normalizeBuildId((globalThis as { __HARBOR_BUILD_ID__?: unknown }).__HARBOR_BUILD_ID__)
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  let total = 0
  for (const c of chunks) total += c.byteLength
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return merged
}

/**
 * Applies `runCompatDown` only to outbound `CTRL_RPC_REQ` control frames when
 * `localVersion > wireVersion`. Same-generation traffic returns the exact input
 * reference with zero decoding or copying.
 */
function transformOutgoingControlFrames(
  rawBytes: Uint8Array,
  localVersion: number,
  wireVersion: number,
  steps: readonly CompatStep<any, any>[]
): Uint8Array {
  if (localVersion <= wireVersion) return rawBytes
  const dec = new FrameDecoder()
  const decoded = dec.push(rawBytes)
  if (!decoded.ok) throw new Error(decoded.error.message)
  const out: Uint8Array[] = []
  for (const frame of decoded.value) {
    if (frame.kind === FRAME_KIND.CTRL_RPC_REQ) {
      const json = decodeJsonPayload<unknown>(frame.payload)
      if (!json.ok) throw new Error(json.error.message)
      const downgraded = runCompatDown<unknown>(json.value, localVersion, wireVersion, steps)
      const reencoded = encodeJsonFrame(frame.kind, downgraded)
      if (!reencoded.ok) throw new Error(reencoded.error.message)
      out.push(reencoded.value)
    } else {
      const reencoded = encodeFrame(frame.kind, frame.payload)
      if (!reencoded.ok) throw new Error(reencoded.error.message)
      out.push(reencoded.value)
    }
  }
  return concatUint8Arrays(out)
}

/**
 * Applies `runCompatUp` only to inbound `CTRL_RPC_RES` and `CTRL_EVENT` control
 * frames when `localVersion > wireVersion`. Same-generation traffic returns the
 * exact input reference with zero decoding or copying.
 */
function transformIncomingControlFrames(
  rawBytes: Uint8Array,
  localVersion: number,
  wireVersion: number,
  steps: readonly CompatStep<any, any>[]
): Uint8Array {
  if (localVersion <= wireVersion) return rawBytes
  const dec = new FrameDecoder()
  const decoded = dec.push(rawBytes)
  if (!decoded.ok) throw new Error(decoded.error.message)
  const out: Uint8Array[] = []
  for (const frame of decoded.value) {
    if (frame.kind === FRAME_KIND.CTRL_RPC_RES || frame.kind === FRAME_KIND.CTRL_EVENT) {
      const json = decodeJsonPayload<unknown>(frame.payload)
      if (!json.ok) throw new Error(json.error.message)
      const upgraded = runCompatUp<unknown>(json.value, wireVersion, localVersion, steps)
      const reencoded = encodeJsonFrame(frame.kind, upgraded)
      if (!reencoded.ok) throw new Error(reencoded.error.message)
      out.push(reencoded.value)
    } else {
      const reencoded = encodeFrame(frame.kind, frame.payload)
      if (!reencoded.ok) throw new Error(reencoded.error.message)
      out.push(reencoded.value)
    }
  }
  return concatUint8Arrays(out)
}

export class HubCompatFailureError extends Error {
  readonly compatError: ProtocolCompatError
  constructor(compatError: ProtocolCompatError) {
    super(compatError.message)
    this.name = 'HubCompatFailureError'
    this.compatError = compatError
  }
}

let lastHubCompatError: ProtocolCompatError | null = null
export function consumeLastHubCompatError(): ProtocolCompatError | null {
  const err = lastHubCompatError
  lastHubCompatError = null
  return err
}
export function getLastHubCompatError(): ProtocolCompatError | null {
  return lastHubCompatError
}

function deviceIdentityKey(): string {
  const key = 'harbor.hub.deviceIdentity.v1'
  return isolatedRelayDomain() ? key + ':' + safeOriginKey() : key
}
const IDENTITY_IDB_NAME = 'harbor-hub-identity-v1'
const IDENTITY_IDB_STORE = 'keys'
const IDENTITY_IDB_RECORD_KEY = 'device-identity-v1'
const ED25519_PKCS8_PREFIX_HEX = '302e020100300506032b657004220420'
const PAIRED_TARGET_PREFIX = 'harbor.hub.target.v1:'
const PAIRED_TARGETS_PREFIX = 'harbor.hub.targets.v1:'
const SESSION_PAIR_KEY = 'harbor.hub.activePair.v1'
const SESSION_SELECTED_NODE_KEY = 'harbor.hub.selectedNode.v1'
const HUB_PING_INTERVAL_MS = 25_000
const HUB_PING_TIMEOUT_MS = 10_000
const HUB_MAX_MISSED_PONGS = 3

export type BrowserIdentityStorageKind = 'webcrypto-idb' | 'insecure-lan' | 'memory'

export interface BrowserDeviceSigner {
  readonly deviceId: string
  readonly publicKey: string
  readonly storage: BrowserIdentityStorageKind
  readonly migratedFromLocalStorage?: boolean
  sign(message: Uint8Array | string): Promise<string>
}

interface StoredIdbIdentityRecord {
  readonly publicKey: string
  readonly deviceId: string
  readonly privateKey: CryptoKey
  readonly wrapped?: { readonly iv: Uint8Array<ArrayBuffer>; readonly ciphertext: ArrayBuffer }
}

export interface SocketLike {
  authenticatedDeviceId?: string
  readyState: number
  negotiated?: { readonly wireVersion: number; readonly capabilities: readonly string[]; readonly maxFrameBytes: number }
  binaryType?: BinaryType
  onopen: (() => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null
  send(data: Uint8Array | ArrayBuffer): void
  close(code?: number, reason?: string): void
  probe?(timeoutMs?: number): Promise<boolean>
}

export interface StoredTargetBinding {
  readonly nodeId: string
  readonly hubWsUrl: string
  readonly pairedAtMs: number
  readonly lastConnectedAtMs?: number
  readonly name?: string
}

export type HubGateMode = 'welcome' | 'pick' | 'pair' | 'connect'

interface LiveHubE2eeSession {
  readonly deviceId: string
  readonly signer: BrowserDeviceSigner
  ws: WebSocket
  healthy?: () => boolean
  readonly channelId: string
  readonly targetNodeId: string
  readonly hubWsUrl: string
  readonly e2ee: E2eeChannel
  readonly localVersion: number
  readonly maxFrameBytes: number
  readonly wireVersion: number
  readonly compatSteps: readonly CompatStep<any, any>[]
  readonly effectiveCapabilities: readonly string[]
  readonly relayBuildMismatch: boolean
  release?: () => void
  adopted: boolean
  closed: boolean
  closeCode?: number
}

let inMemorySigner: BrowserDeviceSigner | null = null
let inMemorySignerOrigin: string | null = null
let inMemoryPairPayload: PairLinkPayload | null = null
let inMemoryTargetBindings: StoredTargetBinding[] = []
let inMemorySelectedNodeId: string | null = null
let hostPickerRequested = false
const transientHostNames = new Map<string, string>()
let liveAuthorizedSession: LiveHubE2eeSession | null = null
let pendingStateOverride: LanAccess | null = null
// A single browser tab owns one target and one handshake. Invalidate before
// closing: close handlers may run synchronously in embedded transports.
type Attempt = { target: string; url: string; cancel?: () => void }
let attempt: Attempt | undefined
function cancelAttempt() {
  const previous = attempt
  attempt = undefined
  pendingStateOverride = null
  previous?.cancel?.()
}
function releaseSession() {
  const previous = liveAuthorizedSession
  liveAuthorizedSession = null
  if (previous && !previous.closed) {
    if (previous.release) previous.release()
    else previous.ws.close(1000, 'target switched')
  }
}
const hubTargetListeners = new Set<() => void>()

function notifyHubTargetsChanged(): void {
  for (const fn of hubTargetListeners) fn()
}

export function onHubTargetsChanged(listener: () => void): () => void {
  hubTargetListeners.add(listener)
  return () => {
    hubTargetListeners.delete(listener)
  }
}

function safeOriginKey(): string {
  try {
    return typeof location !== 'undefined' && location.origin ? location.origin : 'default'
  } catch {
    return 'default'
  }
}

// Scope consent to this tab and the exact production host origin. Storage failures fail closed.
function stunConsentKey() {
  const node = relayHostNodeId(location.hostname, OFFICIAL_HUB_NAME)
  return node && safeOriginKey() === officialBrowserOrigin(node) ? 'harbor.public-stun.v1:' + node : undefined
}

export function browserStunConsent(): boolean {
  try {
    const key = stunConsentKey()
    return !!key && sessionStorage.getItem(key) === 'yes'
  } catch {
    return false
  }
}

export function setBrowserStunConsent(enabled: boolean): boolean {
  try {
    const key = stunConsentKey()
    if (!key) return false
    if (enabled) sessionStorage.setItem(key, 'yes')
    else sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

function defaultHubWsUrl(): string {
  if (typeof location === 'undefined' || !location.host) return 'ws://127.0.0.1:8787/ws'
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${location.host}/ws`
}

function isolatedRelayDomain(): string | undefined {
  if (typeof location === 'undefined') return
  const host = location.hostname ?? ''
  if (host === OFFICIAL_HUB_NAME || host.endsWith('.' + OFFICIAL_HUB_NAME)) return OFFICIAL_HUB_NAME
  if (typeof document !== 'undefined') {
    return document.querySelector?.('meta[name="harbor-host-domain"]')?.getAttribute?.('content') || undefined
  }
}

function matchesBrowserOrigin(target: { nodeId: string; hubWsUrl?: string; hubSecret?: string }): boolean {
  const domain = isolatedRelayDomain()
  if (!domain) return true
  return location.protocol === 'https:' && !location.port && !target.hubSecret && isValidHex64(target.nodeId) &&
    relayHostNodeId(location.hostname, domain) === target.nodeId && target.hubWsUrl === defaultHubWsUrl()
}

let invalidRelayInvite = false

export function consumePairFragmentFromLocation(): PairLinkPayload | null {
  if (typeof location !== 'undefined' && typeof location.hash === 'string' && location.hash.includes('pair=')) {
    const parsed = parsePairUrl(location.href || location.hash)
    if (isolatedRelayDomain() && (!parsed.ok || !matchesBrowserOrigin(parsed.value))) {
      invalidRelayInvite = true
      dropLiveHubSockets()
      clearConsumedPairTicket()
      try { window.history.replaceState(null, '', location.pathname + location.search) } catch { /* restricted history */ }
      return null
    }
    if (parsed.ok) {
      invalidRelayInvite = false
      if (inMemoryPairPayload?.inviteId !== parsed.value.inviteId || inMemoryPairPayload?.nodeId !== parsed.value.nodeId) {
        dropLiveHubSockets()
      }
      inMemoryPairPayload = parsed.value
      hostPickerRequested = false
      pendingStateOverride = null
      try {
        sessionStorage?.setItem(SESSION_PAIR_KEY, JSON.stringify(parsed.value))
      } catch {
        // Ignore storage restrictions
      }
      try {
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          const cleanUrl = `${location.pathname || '/'}${location.search || ''}`
          window.history.replaceState(null, '', cleanUrl)
        }
      } catch {
        // Ignore history restrictions in synthetic test environments
      }
      notifyHubTargetsChanged()
      return parsed.value
    }
  }

  if (inMemoryPairPayload) return matchesBrowserOrigin(inMemoryPairPayload) ? inMemoryPairPayload : null

  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(SESSION_PAIR_KEY) : null
    if (raw) {
      const parsed = JSON.parse(raw) as PairLinkPayload
      if (parsed && isValidHex64(parsed.nodeId) && parsed.inviteId && parsed.oneTimeSecret && matchesBrowserOrigin(parsed)) {
        inMemoryPairPayload = parsed
        return parsed
      }
    }
  } catch {
    // Ignore storage read errors
  }

  return null
}

function clearConsumedPairTicket(): void {
  inMemoryPairPayload = null
  try {
    sessionStorage?.removeItem(SESSION_PAIR_KEY)
  } catch {
    // Ignore
  }
}

function hexToUint8(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function uint8ToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function toUtf8Bytes(input: Uint8Array | string): Uint8Array {
  return typeof input === 'string' ? new TextEncoder().encode(input) : input
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(a, 0)
  out.set(b, a.byteLength)
  return out
}

function isSecureBrowserContext(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.isSecureContext === 'boolean') {
      return window.isSecureContext
    }
    if (typeof globalThis.isSecureContext === 'boolean') {
      return globalThis.isSecureContext
    }
    if (typeof location !== 'undefined' && location.protocol === 'https:') {
      return true
    }
    if (typeof location !== 'undefined' && location.protocol === 'http:') {
      return false
    }
  } catch {
    // Fall through
  }
  return false
}

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function'
  } catch {
    return false
  }
}

function hasSubtleCrypto(): boolean {
  try {
    const subtle = globalThis.crypto?.subtle
    return Boolean(
      subtle &&
        typeof subtle.generateKey === 'function' &&
        typeof subtle.importKey === 'function' &&
        typeof subtle.sign === 'function'
    )
  } catch {
    return false
  }
}

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDENTITY_IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(IDENTITY_IDB_STORE)) {
        db.createObjectStore(IDENTITY_IDB_STORE)
      }
    }
    let blocked = false
    req.onblocked = () => {
      blocked = true
      reject(new Error('Identity database blocked'))
    }
    req.onsuccess = () => blocked ? req.result.close() : resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'))
  })
}

// Prepare keys outside IDB. Serialize the final existence check and insert
// across tabs, without awaiting crypto while the transaction is active.
async function readOrInsertIdentity(candidate?: StoredIdbIdentityRecord): Promise<StoredIdbIdentityRecord | undefined> {
  const db = await openIdentityDb()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDENTITY_IDB_STORE, candidate ? 'readwrite' : 'readonly')
      const store = tx.objectStore(IDENTITY_IDB_STORE)
      const request = store.openCursor(IDENTITY_IDB_RECORD_KEY)
      let record: StoredIdbIdentityRecord | undefined
      tx.oncomplete = () => resolve(record)
      tx.onabort = () => reject(tx.error ?? new Error('Identity transaction aborted'))
      request.onsuccess = () => {
        const cursor = request.result
        if (cursor) {
          record = cursor.value
          if (!record || typeof record !== 'object') tx.abort()
        } else if (candidate) {
          try {
            store.add(candidate, IDENTITY_IDB_RECORD_KEY)
            record = candidate
          } catch {
            // Some browsers cannot structured-clone CryptoKey into IDB.
            tx.abort()
          }
        }
      }
    })
  } finally {
    db.close()
  }
}

function readLegacyLocalStorageIdentity(): Ed25519KeyPair | null {
  const raw = localStorage.getItem(deviceIdentityKey())
  if (raw === null) return null
  const pair = JSON.parse(raw) as Ed25519KeyPair
  if (!isValidHex64(pair?.secretKey) || !isValidHex64(pair.publicKey) ||
      publicKeyFromEd25519Secret(pair.secretKey) !== pair.publicKey) {
    throw new Error('Invalid legacy device identity')
  }
  return { secretKey: pair.secretKey, publicKey: pair.publicKey }
}

function wrappingParams(publicKey: string, iv: Uint8Array<ArrayBuffer>) {
  return { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(
    JSON.stringify([IDENTITY_IDB_RECORD_KEY, safeOriginKey(), publicKey])
  ) }
}

async function prepareIdentity(legacy: Ed25519KeyPair | null): Promise<StoredIdbIdentityRecord> {
  const subtle = crypto.subtle
  try {
    if (legacy) {
      const bytes = hexToUint8(ED25519_PKCS8_PREFIX_HEX + legacy.secretKey)
      const privateKey = await subtle.importKey('pkcs8', bytes.buffer as ArrayBuffer, 'Ed25519', false, ['sign'])
      return { publicKey: legacy.publicKey, deviceId: nodeIdFromPublicKey(legacy.publicKey), privateKey }
    }
    const keys = await subtle.generateKey('Ed25519', false, ['sign', 'verify']) as CryptoKeyPair
    const publicKey = uint8ToHex(new Uint8Array(await subtle.exportKey('raw', keys.publicKey)))
    return { publicKey, deviceId: nodeIdFromPublicKey(publicKey), privateKey: keys.privateKey }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotSupportedError')) throw error
  }

  // Older browsers support AES-GCM CryptoKey persistence but not Ed25519.
  const pair = legacy ?? generateEd25519KeyPair()
  const privateKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const seed = hexToUint8(pair.secretKey)
  try {
    const ciphertext = await subtle.encrypt(wrappingParams(pair.publicKey, iv), privateKey, seed.buffer as ArrayBuffer)
    return { publicKey: pair.publicKey, deviceId: nodeIdFromPublicKey(pair.publicKey), privateKey, wrapped: { iv, ciphertext } }
  } finally {
    seed.fill(0)
  }
}

async function checkedSigner(record: StoredIdbIdentityRecord, migrated = false): Promise<BrowserDeviceSigner> {
  const { publicKey, deviceId, privateKey, wrapped } = record
  if (!isValidHex64(publicKey) || deviceId !== nodeIdFromPublicKey(publicKey) ||
      privateKey.extractable !== false || privateKey.algorithm.name !== (wrapped ? 'AES-GCM' : 'Ed25519')) {
    throw new Error('Invalid stored device identity')
  }
  const signer: BrowserDeviceSigner = wrapped ? {
    publicKey, deviceId, storage: 'webcrypto-idb', migratedFromLocalStorage: migrated,
    async sign(message) {
      const seed = new Uint8Array(await crypto.subtle.decrypt(
        wrappingParams(publicKey, wrapped.iv), privateKey, wrapped.ciphertext
      ))
      try {
        return signEd25519(message, uint8ToHex(seed))
      } finally {
        seed.fill(0)
      }
    }
  } : createWebCryptoSigner(record, migrated)
  const challenge = randomHex(32)
  if (!verifyEd25519(await signer.sign(challenge), challenge, publicKey)) throw new Error('Device key mismatch')
  return signer
}

function createNobleSigner(
  pair: Ed25519KeyPair,
  storage: BrowserIdentityStorageKind
): BrowserDeviceSigner {
  const deviceId = nodeIdFromPublicKey(pair.publicKey)
  return {
    deviceId,
    publicKey: pair.publicKey,
    storage,
    async sign(message: Uint8Array | string): Promise<string> {
      return signEd25519(message, pair.secretKey)
    }
  }
}

function createWebCryptoSigner(
  record: StoredIdbIdentityRecord,
  migratedFromLocalStorage = false
): BrowserDeviceSigner {
  return {
    deviceId: record.deviceId,
    publicKey: record.publicKey,
    storage: 'webcrypto-idb',
    ...(migratedFromLocalStorage ? { migratedFromLocalStorage: true } : {}),
    async sign(message: Uint8Array | string): Promise<string> {
      const data = toUtf8Bytes(message)
      const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
      const sig = await globalThis.crypto.subtle.sign({ name: 'Ed25519' } as AlgorithmIdentifier, record.privateKey, ab)
      return uint8ToHex(new Uint8Array(sig))
    }
  }
}

export function detectBrowserIdentityStorageKind(): BrowserIdentityStorageKind {
  if (inMemorySignerOrigin === safeOriginKey() && inMemorySigner) return inMemorySigner.storage
  if (!isSecureBrowserContext()) {
    try {
      if (typeof location !== 'undefined' && location.protocol === 'http:') {
        return 'insecure-lan'
      }
    } catch {
      // Ignore
    }
    return 'memory'
  }
  if (hasSubtleCrypto() && hasIndexedDb()) return 'webcrypto-idb'
  return 'memory'
}

let initializing: { origin: string; promise: Promise<BrowserDeviceSigner> } | undefined
let failedOrigin: string | undefined

export function getBrowserIdentityStorageInfo() {
  const origin = safeOriginKey()
  const signer = inMemorySignerOrigin === origin ? inMemorySigner : null
  return {
    storage: signer?.storage ?? detectBrowserIdentityStorageKind(),
    deviceId: signer?.deviceId,
    unavailable: failedOrigin === origin,
    migratedFromLocalStorage: Boolean(signer?.migratedFromLocalStorage)
  }
}

async function initializeSigner(): Promise<BrowserDeviceSigner> {
  if (!isSecureBrowserContext()) {
    if (typeof location !== 'undefined' && location.protocol === 'http:') {
      return createNobleSigner(getOrCreateBrowserDeviceIdentity(), 'insecure-lan')
    }
    throw new Error('Secure context required')
  }
  if (!hasIndexedDb() || !hasSubtleCrypto()) throw new Error('Secure storage unavailable')
  let record = await readOrInsertIdentity()
  let migrated = false
  if (!record) {
    const legacy = readLegacyLocalStorageIdentity()
    const candidate = await prepareIdentity(legacy)
    await checkedSigner(candidate)
    const winner = await readOrInsertIdentity(candidate)
    // Verify the persisted clone before use or removing any legacy seed.
    record = await readOrInsertIdentity()
    if (!record || record.deviceId !== winner?.deviceId) throw new Error('Identity persistence failed')
    migrated = legacy?.publicKey === record.publicKey
  }
  const signer = await checkedSigner(record, migrated)
  try {
    if (readLegacyLocalStorageIdentity()?.publicKey === signer.publicKey) localStorage.removeItem(deviceIdentityKey())
  } catch {
    // A verified IDB key remains usable when legacy storage is inaccessible.
  }
  return signer
}

export async function getOrCreateBrowserDeviceSigner(): Promise<BrowserDeviceSigner> {
  const origin = safeOriginKey()
  if (inMemorySigner && inMemorySignerOrigin === origin) return inMemorySigner
  if (initializing?.origin === origin) return initializing.promise
  const promise = initializeSigner()
  initializing = { origin, promise }
  try {
    const signer = await promise
    if (initializing?.promise === promise) {
      inMemorySigner = signer
      inMemorySignerOrigin = origin
      failedOrigin = undefined
    }
    return signer
  } catch (error) {
    failedOrigin = origin
    throw error
  } finally {
    if (initializing?.promise === promise) initializing = undefined
  }
}

export function getOrCreateBrowserDeviceIdentity(): Ed25519KeyPair & { readonly deviceId: string } {
  if (isSecureBrowserContext() || typeof location === 'undefined' || location.protocol !== 'http:') {
    throw new Error('Plaintext device identity is restricted to insecure LAN access')
  }
  const legacy = readLegacyLocalStorageIdentity()
  const pair = legacy ?? generateEd25519KeyPair()
  if (!legacy) localStorage.setItem(deviceIdentityKey(), JSON.stringify(pair))
  return { ...pair, deviceId: nodeIdFromPublicKey(pair.publicKey) }
}

function normalizeTargetBinding(raw: unknown): StoredTargetBinding | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<StoredTargetBinding>
  if (!isValidHex64(item.nodeId) || typeof item.hubWsUrl !== 'string' || !item.hubWsUrl) {
    return null
  }
  const pairedAtMs = Number.isFinite(Number(item.pairedAtMs)) ? Number(item.pairedAtMs) : Date.now()
  const lastConnectedAtMs = Number.isFinite(Number(item.lastConnectedAtMs))
    ? Number(item.lastConnectedAtMs)
    : undefined
  const trimmedName = typeof item.name === 'string' ? item.name.trim() : ''
  return {
    nodeId: item.nodeId,
    hubWsUrl: item.hubWsUrl,
    pairedAtMs,
    ...(lastConnectedAtMs !== undefined ? { lastConnectedAtMs } : {}),
    ...(trimmedName ? { name: trimmedName } : {})
  }
}

function sortTargetBindings(list: readonly StoredTargetBinding[]): StoredTargetBinding[] {
  return [...list].sort(
    (a, b) => (b.lastConnectedAtMs ?? b.pairedAtMs) - (a.lastConnectedAtMs ?? a.pairedAtMs)
  )
}

export function listStoredHubTargets(): readonly StoredTargetBinding[] {
  const byNode = new Map<string, StoredTargetBinding>()
  const origin = safeOriginKey()

  for (const mem of inMemoryTargetBindings) {
    byNode.set(mem.nodeId, mem)
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const legacyRaw = localStorage.getItem(PAIRED_TARGET_PREFIX + origin)
      if (legacyRaw) {
        const legacy = normalizeTargetBinding(JSON.parse(legacyRaw))
        if (legacy) byNode.set(legacy.nodeId, legacy)
      }
      const listRaw = localStorage.getItem(PAIRED_TARGETS_PREFIX + origin)
      if (listRaw) {
        const parsed = JSON.parse(listRaw)
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            const normalized = normalizeTargetBinding(entry)
            if (!normalized) continue
            const prev = byNode.get(normalized.nodeId)
            byNode.set(normalized.nodeId, {
              ...prev,
              ...normalized,
              pairedAtMs: prev ? Math.min(prev.pairedAtMs, normalized.pairedAtMs) : normalized.pairedAtMs,
              ...(normalized.name ?? prev?.name ? { name: normalized.name ?? prev?.name } : {})
            })
          }
        }
      }
    }
  } catch {
    // Fallback to memory entries
  }

  return sortTargetBindings(Array.from(byNode.values()).filter(matchesBrowserOrigin))
}

function persistStoredHubTargets(list: readonly StoredTargetBinding[]): void {
  const sorted = sortTargetBindings(list)
  inMemoryTargetBindings = sorted
  const origin = safeOriginKey()
  try {
    if (sorted.length === 0) {
      localStorage?.removeItem(PAIRED_TARGETS_PREFIX + origin)
    } else {
      localStorage?.setItem(PAIRED_TARGETS_PREFIX + origin, JSON.stringify(sorted))
    }
    localStorage?.removeItem(PAIRED_TARGET_PREFIX + origin)
  } catch {
    // Ignore quota / private-mode errors
  }
}

export function getSelectedHubTargetId(): string | null {
  if (inMemorySelectedNodeId && isValidHex64(inMemorySelectedNodeId)) {
    return inMemorySelectedNodeId
  }
  try {
    const raw =
      typeof sessionStorage !== 'undefined'
        ? sessionStorage.getItem(SESSION_SELECTED_NODE_KEY)
        : null
    if (raw && isValidHex64(raw)) {
      inMemorySelectedNodeId = raw
      return raw
    }
  } catch {
    // Ignore storage errors
  }
  return null
}

function writeSelectedHubTargetId(nodeId: string | null): void {
  inMemorySelectedNodeId = nodeId
  try {
    if (nodeId) {
      sessionStorage?.setItem(SESSION_SELECTED_NODE_KEY, nodeId)
    } else {
      sessionStorage?.removeItem(SESSION_SELECTED_NODE_KEY)
    }
  } catch {
    // Ignore storage errors
  }
}

function dropLiveHubSockets(): void {
  cancelAttempt()
  releaseSession()
}

export function selectHubTarget(nodeId: string): boolean {
  const target = listStoredHubTargets().find((item) => item.nodeId === nodeId)
  if (!target) return false
  clearConsumedPairTicket()
  hostPickerRequested = false
  dropLiveHubSockets()
  writeSelectedHubTargetId(nodeId)
  notifyHubTargetsChanged()
  return true
}

export function requestHubHostPicker(): void {
  clearConsumedPairTicket()
  writeSelectedHubTargetId(null)
  hostPickerRequested = listStoredHubTargets().length > 0
  dropLiveHubSockets()
  notifyHubTargetsChanged()
}

export function cancelActiveHubPairing(): void {
  clearConsumedPairTicket()
  dropLiveHubSockets()
  notifyHubTargetsChanged()
}

export function readStoredHubTarget(nodeId?: string): StoredTargetBinding | null {
  const targets = listStoredHubTargets()
  if (nodeId) {
    return targets.find((item) => item.nodeId === nodeId) ?? null
  }
  if (hostPickerRequested) return null
  const selectedId = getSelectedHubTargetId()
  if (selectedId) {
    const match = targets.find((item) => item.nodeId === selectedId)
    if (match) return match
  }
  if (targets.length === 1) return targets[0]!
  return null
}

export function saveStoredHubTarget(binding: StoredTargetBinding): void {
  if (!matchesBrowserOrigin(binding)) return
  if (attempt && (attempt.target !== binding.nodeId || attempt.url !== binding.hubWsUrl)) dropLiveHubSockets()
  const existing = listStoredHubTargets()
  const prev = existing.find((item) => item.nodeId === binding.nodeId)
  const resolvedName =
    binding.name?.trim() || prev?.name || transientHostNames.get(binding.nodeId)
  const merged: StoredTargetBinding = {
    nodeId: binding.nodeId,
    hubWsUrl: binding.hubWsUrl,
    pairedAtMs: prev ? Math.min(prev.pairedAtMs, binding.pairedAtMs) : binding.pairedAtMs,
    lastConnectedAtMs: binding.lastConnectedAtMs ?? Date.now(),
    ...(resolvedName ? { name: resolvedName } : {})
  }
  const rest = existing.filter((item) => item.nodeId !== binding.nodeId)
  persistStoredHubTargets([merged, ...rest])
  hostPickerRequested = false
  writeSelectedHubTargetId(binding.nodeId)
  notifyHubTargetsChanged()
}

export function removeStoredHubTarget(nodeId: string): void {
  const existing = listStoredHubTargets()
  const next = existing.filter((item) => item.nodeId !== nodeId)
  persistStoredHubTargets(next)
  transientHostNames.delete(nodeId)
  if (getSelectedHubTargetId() === nodeId) {
    writeSelectedHubTargetId(null)
  }
  if (attempt?.target === nodeId || liveAuthorizedSession?.targetNodeId === nodeId) {
    dropLiveHubSockets()
  }
  if (next.length === 0) {
    hostPickerRequested = false
  } else if (!getSelectedHubTargetId()) {
    hostPickerRequested = true
  }
  notifyHubTargetsChanged()
}

export function isHubClient(): boolean {
  if (isStandaloneRelayMode()) {
    return true
  }
  if (typeof location !== 'undefined' && typeof location.hash === 'string' && location.hash.includes('pair=')) {
    return true
  }
  if (inMemoryPairPayload) return true
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const hubMeta = document.querySelector('meta[name="harbor-access"][content="hub"]')
    const legacyLanMeta = document.querySelector('meta[name="harbor-access"][content="lan"]')
    // In legacy lan.test.ts, querySelector is stubbed as `() => true` for both selectors;
    // real Hub HTML only matches content="hub" and never content="lan".
    if (hubMeta && !legacyLanMeta) return true
  }
  return false
}

export function resolveHubEndpointConfig(): {
  readonly invalidRelayInvite?: boolean
  readonly mode: HubGateMode
  readonly targetNodeId: string | null
  readonly targetName?: string
  readonly hubWsUrl: string
  readonly inviteId?: string
  readonly oneTimeSecret?: string
} {
  const pair = consumePairFragmentFromLocation()
  if (invalidRelayInvite) return { mode: 'welcome', invalidRelayInvite, targetNodeId: null, hubWsUrl: defaultHubWsUrl() }
  const targets = listStoredHubTargets()
  if (pair) {
    const knownName =
      targets.find((item) => item.nodeId === pair.nodeId)?.name ??
      transientHostNames.get(pair.nodeId)
    return {
      mode: 'pair',
      targetNodeId: pair.nodeId,
      ...(knownName ? { targetName: knownName } : {}),
      hubWsUrl: pair.hubWsUrl || defaultHubWsUrl(),
      inviteId: pair.inviteId,
      oneTimeSecret: pair.oneTimeSecret
    }
  }
  if (targets.length === 0) {
    return {
      mode: 'welcome',
      targetNodeId: null,
      hubWsUrl: defaultHubWsUrl()
    }
  }
  if (hostPickerRequested) {
    return {
      mode: 'pick',
      targetNodeId: null,
      hubWsUrl: defaultHubWsUrl()
    }
  }
  const selectedId = getSelectedHubTargetId()
  if (selectedId) {
    const selected = targets.find((item) => item.nodeId === selectedId)
    if (selected) {
      return {
        mode: 'connect',
        targetNodeId: selected.nodeId,
        ...(selected.name ? { targetName: selected.name } : {}),
        hubWsUrl: selected.hubWsUrl || defaultHubWsUrl()
      }
    }
  }
  if (targets.length === 1) {
    const only = targets[0]!
    return {
      mode: 'connect',
      targetNodeId: only.nodeId,
      ...(only.name ? { targetName: only.name } : {}),
      hubWsUrl: only.hubWsUrl || defaultHubWsUrl()
    }
  }
  return {
    mode: 'pick',
    targetNodeId: null,
    hubWsUrl: defaultHubWsUrl()
  }
}

export function resetHubClientMemoryForTests(): void {
  initializing = undefined
  failedOrigin = undefined
  invalidRelayInvite = false
  inMemorySigner = null
  inMemorySignerOrigin = null
  inMemoryPairPayload = null
  inMemoryTargetBindings = []
  inMemorySelectedNodeId = null
  hostPickerRequested = false
  lastHubCompatError = null
  lastHubBuildMismatch = false
  transientHostNames.clear()
  dropLiveHubSockets()
}

function clearSessionPairStorageOnly(): void {
  try {
    sessionStorage?.removeItem(SESSION_PAIR_KEY)
  } catch {
    // Ignore
  }
}

export async function hubBrowserAccess(
  action: 'status' | 'request',
  deviceName?: string,
  compatOptions: HubCompatRuntimeOptions = {}
): Promise<LanAccess> {
  const { signal, deadline } = compatOptions
  if (signal?.aborted) throw Error('Access cancelled')
  const endpoint = resolveHubEndpointConfig()
  if (attempt && (attempt.target !== endpoint.targetNodeId || attempt.url !== endpoint.hubWsUrl)) dropLiveHubSockets()
  // If a live pending socket already received a decision from the host, surface it immediately!
  if (action === 'status' && pendingStateOverride) {
    const current = pendingStateOverride
    if (current.state !== 'pending') {
      pendingStateOverride = null
    }
    if (current.state === 'pending' && current.expiresAtMs && current.expiresAtMs <= Date.now()) {
      cancelAttempt()
      pendingStateOverride = null
      clearSessionPairStorageOnly()
      return { state: 'expired' }
    }
    return current
  }

  if (!endpoint.targetNodeId) {
    return { state: 'unpaired' }
  }
  const targetNodeId = endpoint.targetNodeId
  const hubWsUrl = endpoint.hubWsUrl

  if (isStandaloneRelayMode()) {
    const relayCheck = assertRelayAuthorized(hubWsUrl)
    if (!relayCheck.ok) {
      throw new RelayBlockedError(
        relayCheck.code,
        relayCheck.reason,
        relayCheck.normalizedOrigin,
        relayCheck.normalizedWsUrl
      )
    }
  } else {
    try {
      const parsedHub = new URL(hubWsUrl)
      if (parsedHub.protocol === 'ws:' && !isPrivateOrLoopbackHostname(parsedHub.hostname)) {
        throw new RelayBlockedError(
          'PLAINTEXT_WS_FORBIDDEN',
          'Public plaintext ws:// Hub connections are strictly forbidden; use wss://',
          parsedHub.origin
        )
      }
    } catch (error) {
      if (error instanceof RelayBlockedError) throw error
      throw new RelayBlockedError('INVALID_RELAY_URL', 'Invalid Hub WebSocket URL')
    }
  }

  if (action === 'status' && liveAuthorizedSession?.targetNodeId === targetNodeId &&
      liveAuthorizedSession.hubWsUrl === hubWsUrl && !liveAuthorizedSession.closed &&
      (liveAuthorizedSession.healthy?.() || liveAuthorizedSession.ws.readyState === WebSocket.OPEN)) return { state: 'authorized' }

  dropLiveHubSockets()
  const owner: Attempt = { target: targetNodeId, url: hubWsUrl }
  attempt = owner
  const signer = await getOrCreateBrowserDeviceSigner()
  if (attempt !== owner || signal?.aborted) throw Error('Access cancelled')
  while (action === 'status' && !compatOptions.manual && !foreground()) {
    // The access monitor owns its wake events. The standalone bootstrap
    // waits here without scheduling another reload or pairing request.
    if (signal) throw DIAL_DEFERRED
    await new Promise<void>((resolve, reject) => {
      const stop = onWake(() => { stop(); resolve() })
      owner.cancel = () => { stop(); reject(Error('Access cancelled')) }
    })
    if (attempt !== owner) throw Error('Access cancelled')
    owner.cancel = undefined
  }
  if (deadline !== undefined && Date.now() >= deadline) throw Error('Retry deadline')

  const useInvite =
    action === 'request'
      ? Boolean(endpoint.inviteId && endpoint.oneTimeSecret)
      : Boolean(endpoint.inviteId && !readStoredHubTarget(targetNodeId))


  return new Promise<LanAccess>((resolve, reject) => {
    let settled = false
    const channelId = `bc_${randomHex(10)}`
    const eph = generateX25519KeyPair()
    const initNonce = randomHex(32)
    let derivedE2ee: E2eeChannel | null = null
    let localSasCode: string | undefined
    let responderName: string | undefined

    let ws: WebSocket
    try {
      ws = new WebSocket(hubWsUrl)
      ws.binaryType = 'arraybuffer'
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Failed to open Hub WebSocket'))
      return
    }

    const abort = () => {
      if (attempt === owner) cancelAttempt()
    }
    signal?.addEventListener('abort', abort, { once: true })
    let active = true
    const owns = () => active && attempt === owner
    const retire = () => {
      active = false
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      owner.cancel = undefined
    }
    const finish = (result: LanAccess, keepAlive = false) => {
      if (!owns()) return
      clearTimeout(timer)
      if (!keepAlive) retire()
      if (settled) pendingStateOverride = result
      else resolve(result)
      settled = true
      if (!keepAlive) ws.close(1000, 'status check complete')
    }
    const fail = (message: string, compatError?: ProtocolCompatError) => {
      if (!owns()) return
      if (settled) return finish({ state: 'expired' })
      retire()
      if (compatError) lastHubCompatError = compatError
      reject(compatError ? new HubCompatFailureError(compatError) : Error(message))
      ws.close()
    }
    const timer = setTimeout(() => fail('Hub connection timed out'), 8000)
    owner.cancel = () => {
      retire()
      if (!settled) reject(Error('Access cancelled'))
      ws.close()
    }

    const localVersion = compatOptions.protocolVersion ?? COMPAT_PROTOCOL_VERSION
    const officialTarget = isValidHex64(targetNodeId) &&
      safeOriginKey() === officialBrowserOrigin(targetNodeId) && hubWsUrl === defaultHubWsUrl()
    // Workbench delivery also works over Relay when WebRTC is disabled by policy.
    const outerVersion = officialTarget ? GATEWAY_WIRE_VERSION : localVersion
    const directCapabilities = officialTarget && typeof RTCPeerConnection === 'function'
      ? [DIRECT, CONTINUITY, DIRECT_FULL, DIRECT_ROAM, ...(browserStunConsent() ? [DIRECT_PUBLIC] : []), ...(supportsLocalIce() ? [DIRECT_MDNS] : [])]
      : []
    const localCapabilities = compatOptions.capabilities ??
      (officialTarget ? [...CLIENT_CAPABILITIES, 'host-workbench-v1', ...directCapabilities] : CLIENT_CAPABILITIES)
    const compatSteps = compatOptions.compatSteps ?? COMPAT_STEPS
    const relayCapabilityRequirements =
      { ...compatOptions.relayCapabilityRequirements, ...CAPABILITY_RELAY_REQUIREMENTS }
    const localBuildId = readBrowserBuildId(compatOptions.localBuildId)
    let challengeVersion: number | undefined
    let welcomed = false
    let relayCapabilities: readonly string[] | undefined
    let relayMaxFrameBytes: number | undefined
    let relayBuildMismatch = false
    let negotiatedWireVersion = localVersion
    let negotiatedEffectiveCaps: readonly string[] = canonicalizeE2eeCapabilities(localCapabilities)

    ws.onerror = () => {
      fail('Hub WebSocket unavailable')
    }

    ws.onclose = (ev) => {
      if (!owns()) return
      if (settled) return finish({ state: 'expired' })
      if (ev.code === WS_CLOSE_CODES.UNAUTHORIZED && ev.reason === HUB_CLOSE_REASON_INVITE_EXPIRED) {
        clearSessionPairStorageOnly()
        finish({ state: 'expired', reason: HUB_CLOSE_REASON_INVITE_EXPIRED }, false)
        return
      }
      if (ev.code === WS_CLOSE_CODES.UNAUTHORIZED && action === 'status') {
        // NEVER synthesize 4003 revoked from Hub 4001; preserve existing pairing!
        finish({
          state: 'unpaired',
          authFailed: true,
          ambiguousAdmission: true,
          reason: ev.reason || 'Hub unauthorized (4001)'
        }, false)
        return
      }
      if (ev.code === WS_CLOSE_CODES.HOST_OFFLINE) {
        finish({ state: 'unpaired', hostOffline: true, reason: ev.reason || 'Target host offline (4005)' }, false)
        return
      }
      if (ev.code === WS_CLOSE_CODES.AUTH_FAILED) {
        finish({ state: 'unpaired', authFailed: true, reason: ev.reason || 'Authentication failed (4006)' }, false)
        return
      }
      if (ev.code === WS_CLOSE_CODES.LAN_STOPPED) {
        fail('Target host stopped LAN/Hub access')
        return
      }
      if (ev.code === WS_CLOSE_CODES.PROTOCOL_ERROR) {
        fail(ev.reason ? `Hub connection closed (4002): ${ev.reason}` : 'Hub connection closed (4002)')
        return
      }
      fail(ev.reason ? `Hub connection closed (${ev.code}): ${ev.reason}` : `Hub connection closed (${ev.code})`)
    }

    ws.onmessage = (ev) => {
      if (!owns()) return
      let msg: HubServerMessage
      try {
        if (typeof ev.data !== 'string') return fail('Binary before authorization')
        msg = JSON.parse(ev.data) as HubServerMessage
      } catch {
        return
      }

      if (msg.type === 'hub.error') {
        if (msg.compatError) {
          lastHubCompatError = msg.compatError
          if (!settled) {
            fail(msg.compatError.message, msg.compatError)
          }
        }
        return
      }

      if (msg.type === 'hub.challenge') {
        if (challengeVersion !== undefined) return fail('Duplicate Hub challenge')
        const parsedChallenge = parseCompatHello(
          {
            compatTag: msg.compatTag,
            protocolVersion: msg.protocolVersion,
            capabilities: msg.capabilities ?? [],
            ...(msg.maxFrameBytes !== undefined ? { maxFrameBytes: msg.maxFrameBytes } : {})
          },
          { layer: 'hub', localVersion: outerVersion }
        )
        if (!parsedChallenge.ok) {
          fail(parsedChallenge.error.message, {
            ...parsedChallenge.error,
            upgradeTarget: parsedChallenge.error.code === 'LEGACY_PRE_BASELINE' ? 'hub' : parsedChallenge.error.upgradeTarget
          })
          return
        }
        const hubNeg = negotiateProtocol({
          layer: 'hub',
          localVersion: outerVersion,
          remoteVersion: parsedChallenge.value.protocolVersion,
          localCapabilities: HUB_CAPABILITIES,
          remoteCapabilities: parsedChallenge.value.capabilities
        })
        if (!hubNeg.ok) {
          fail(hubNeg.error.message, hubNeg.error)
          return
        }
        challengeVersion = parsedChallenge.value.protocolVersion
        relayCapabilities = hubNeg.value.effectiveCapabilities
        relayMaxFrameBytes = Math.min(
          MAX_HUB_FRAME_BYTES,
          parsedChallenge.value.maxFrameBytes ?? MAX_HUB_FRAME_BYTES
        )

        const challengePayload = `harbor-hub-client-v1:${msg.nonce}:${signer.deviceId}:${targetNodeId}`
        void signer
          .sign(challengePayload)
          .then((signature) => {
            const openState = typeof WebSocket.OPEN === 'number' ? WebSocket.OPEN : 1
            if (!owns() || settled || ws.readyState !== openState) return
            ws.send(
              JSON.stringify({
                type: 'hub.auth_client',
                clientId: signer.deviceId,
                publicKey: signer.publicKey,
                signature,
                targetNodeId,
                ...(useInvite && endpoint.inviteId ? { inviteId: endpoint.inviteId } : {}),
                compatTag: COMPAT_PROTOCOL_TAG,
                protocolVersion: outerVersion,
                capabilities: [...HUB_CAPABILITIES],
                maxFrameBytes: MAX_HUB_FRAME_BYTES
              })
            )
          })
          .catch(() => {
            fail('Failed to sign Hub authentication challenge')
          })
        return
      }

      if (msg.type === 'hub.welcome') {
        if (welcomed || !challengeVersion || !relayCapabilities || !relayMaxFrameBytes ||
            !matchesHubWelcome(msg, {
              effectiveCapabilities: relayCapabilities, maxFrameBytes: relayMaxFrameBytes,
              wireVersion: Math.min(outerVersion, challengeVersion)
            }, 'client', signer.deviceId, challengeVersion)) {
          const error = createProtocolCompatError({
            code: 'INVALID_NEGOTIATION', layer: 'hub', localVersion: outerVersion, upgradeTarget: 'hub',
            message: 'Hub welcome does not match the negotiated connection'
          })
          return fail(error.message, error)
        }
        if (!relayCapabilities.includes('e2ee-relay')) {
          const error = createProtocolCompatError({
            code: 'CAPABILITY_PATH_UNSUPPORTED', layer: 'hub', localVersion: outerVersion, upgradeTarget: 'hub',
            message: 'Hub cannot forward encrypted channels'
          })
          return fail(error.message, error)
        }
        welcomed = true
        // Only compare buildId when connecting to the exact same-origin Hub serving this page.
        // External Hubs and remote Host B buildIds MUST NEVER trigger a reload prompt.
        const remoteHubBuildId = normalizeBuildId(msg.buildId)
        const sameOriginHub = isSameOriginHubWs(hubWsUrl)
        relayBuildMismatch =
          sameOriginHub &&
          localBuildId !== undefined &&
          remoteHubBuildId !== undefined &&
          localBuildId !== remoteHubBuildId
        if (sameOriginHub) {
          lastHubBuildMismatch = relayBuildMismatch
        }
        const initInviteId = useInvite && endpoint.inviteId ? endpoint.inviteId : undefined
        ws.send(
          JSON.stringify({
            type: 'hub.relay',
            toId: targetNodeId,
            channelId,
            payload: {
              kind: 'e2ee.init',
              initiatorKind: 'device',
              ...(deviceName ? { initiatorName: deviceName } : {}),
              initiatorPublicKey: signer.publicKey,
              ephPublicKey: eph.publicKey,
              nonce: initNonce,
              transcriptVersion: 2,
              ...(initInviteId ? { inviteId: initInviteId } : {}),
              action,
              compatTag: COMPAT_PROTOCOL_TAG,
              protocolVersion: localVersion,
              maxFrameBytes: relayMaxFrameBytes,
              capabilities: localCapabilities.filter(cap => cap !== BINARY_RELAY || relayCapabilities?.includes(BINARY_RELAY))
            }
          })
        )
        return
      }

      if (msg.type === 'hub.peer_offline') {
        if (!settled) {
          finish({ state: 'unpaired', hostOffline: true, reason: 'Target host is currently offline on this Hub' }, false)
        } else if (pendingStateOverride?.state === 'pending') {
          finish({ state: 'expired', hostOffline: true })
        }
        return
      }

      if (msg.type === 'hub.relay' && msg.fromId === targetNodeId && msg.channelId === channelId) {
        if (!welcomed) return fail('Expected Hub welcome before relay')
        const payload = msg.payload

        if (payload.kind === 'e2ee.close') {
          if (payload.compatError) {
            fail(payload.compatError.message, payload.compatError)
          } else {
            fail(payload.reason || `Host closed channel (${payload.code ?? 1000})`)
          }
          return
        }

        if (payload.kind === 'e2ee.resp') {
          if (payload.transcriptVersion !== 2) {
            fail(
              `Incompatible host E2EE transcript version (got ${String(payload.transcriptVersion)}, expected 2); please upgrade the host daemon`
            )
            return
          }
          let responderId: string
          try {
            responderId = nodeIdFromPublicKey(payload.responderPublicKey)
          } catch {
            fail('Invalid host Ed25519 public key')
            return
          }
          if (responderId !== targetNodeId || payload.responderNodeId !== targetNodeId) {
            fail('MITM detected: responder Ed25519 fingerprint does not match target nodeId')
            return
          }

          let expectedCanonicalKey: string
          try {
            // The daemon signs the shared control-plane URL. The browser socket stays on its pinned origin.
            const domain = isolatedRelayDomain()
            expectedCanonicalKey = deriveCanonicalHubKey({ url: domain ? `wss://${domain}/ws` : hubWsUrl })
          } catch {
            fail('Invalid Hub WebSocket URL')
            return
          }
          const isPrivateHub = (() => {
            try {
              return isPrivateOrLoopbackHostname(new URL(hubWsUrl).hostname)
            } catch {
              return false
            }
          })()
          const lanCanonicalKey = `lan:${targetNodeId.toLowerCase()}`
          const respCanonicalKey = payload.canonicalHubKey
          if (
            !respCanonicalKey ||
            (respCanonicalKey !== expectedCanonicalKey && !(isPrivateHub && respCanonicalKey === lanCanonicalKey))
          ) {
            fail('MITM detected: Hub canonical key mismatch')
            return
          }

          if (typeof payload.responderName === 'string' && payload.responderName.trim()) {
            responderName = payload.responderName.trim()
            transientHostNames.set(targetNodeId, responderName)
            notifyHubTargetsChanged()
          }

          const parsedRespCompat = parseCompatHello(
            {
              compatTag: payload.compatTag,
              protocolVersion: payload.protocolVersion,
              capabilities: payload.capabilities ?? [], maxFrameBytes: payload.maxFrameBytes
            },
            { layer: 'e2ee', localVersion }
          )
          if (!parsedRespCompat.ok) {
            fail(parsedRespCompat.error.message, {
              ...parsedRespCompat.error,
              upgradeTarget: parsedRespCompat.error.code === 'LEGACY_PRE_BASELINE' ? 'node' : parsedRespCompat.error.upgradeTarget
            })
            return
          }

          const e2eeNeg = negotiateProtocol({
            layer: 'e2ee',
            localVersion,
            remoteVersion: parsedRespCompat.value.protocolVersion,
            localCapabilities,
            remoteCapabilities: parsedRespCompat.value.capabilities
          })
          if (!e2eeNeg.ok) {
            fail(e2eeNeg.error.message, e2eeNeg.error)
            return
          }

          if (localVersion > e2eeNeg.value.wireVersion) {
            const chainCheck = checkCompatChainRange(e2eeNeg.value.wireVersion, localVersion, compatSteps)
            if (!chainCheck.ok) {
              const compatError = createProtocolCompatError({
                code: 'COMPAT_STEP_MISSING',
                layer: 'e2ee',
                localVersion,
                remoteVersion: parsedRespCompat.value.protocolVersion,
                upgradeTarget: 'frontend',
                message: chainCheck.message,
                reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
              })
              ws.send(
                JSON.stringify({
                  type: 'hub.relay',
                  toId: targetNodeId,
                  channelId,
                  payload: {
                    kind: 'e2ee.close',
                    code: 4002,
                    reason: 'compat step missing',
                    compatError
                  }
                })
              )
              fail(compatError.message, compatError)
              return
            }
          }

          const pathRes = computePathEffectiveCapabilities({
            layer: 'e2ee',
            localVersion,
            remoteVersion: parsedRespCompat.value.protocolVersion,
            localCapabilities,
            remoteCapabilities: parsedRespCompat.value.capabilities,
            ...(relayCapabilities !== undefined ? { relayCapabilities } : {}),
            relayCapabilityRequirements,
            localMaxFrameBytes: MAX_HUB_FRAME_BYTES,
            remoteMaxFrameBytes: payload.maxFrameBytes ?? MAX_HUB_FRAME_BYTES,
            ...(relayMaxFrameBytes !== undefined ? { relayMaxFrameBytes } : {})
          })
          if (!pathRes.ok) {
            fail(pathRes.error.message, pathRes.error)
            return
          }

          const expectedCaps = canonicalizeE2eeCapabilities(pathRes.value.effectiveCapabilities)
          const reportedCaps = canonicalizeE2eeCapabilities(payload.capabilities)
          if (
            payload.wireVersion !== e2eeNeg.value.wireVersion ||
            reportedCaps.join(',') !== expectedCaps.join(',')
          ) {
            fail('MITM/downgrade detected: E2EE negotiated version or capabilities mismatch')
            return
          }
          relayMaxFrameBytes = pathRes.value.effectiveMaxFrameBytes ?? MAX_HUB_FRAME_BYTES
          negotiatedWireVersion = e2eeNeg.value.wireVersion
          negotiatedEffectiveCaps = expectedCaps

          const initInviteId = useInvite && endpoint.inviteId ? endpoint.inviteId : undefined
          const transcriptHash = computeE2eeTranscriptHash({
            version: 2,
            initiatorId: signer.deviceId,
            initiatorPublicKey: signer.publicKey,
            initiatorEphPublicKey: eph.publicKey,
            initiatorNonce: initNonce,
            responderNodeId: targetNodeId,
            responderPublicKey: payload.responderPublicKey,
            responderEphPublicKey: payload.ephPublicKey,
            responderNonce: payload.nonce,
            initiatorKind: 'device',
            channelId,
            inviteId: initInviteId,
            canonicalHubKey: respCanonicalKey,
            compatTag: COMPAT_PROTOCOL_TAG,
            wireVersion: e2eeNeg.value.wireVersion,
            maxFrameBytes: relayMaxFrameBytes,
            effectiveCapabilities: expectedCaps
          })

          if (!verifyE2eeTranscript('responder', transcriptHash, payload.signature, payload.responderPublicKey)) {
            fail('MITM detected: responder transcript signature verification failed')
            return
          }

          const keysRes = deriveE2eeSessionKeys(
            'initiator',
            eph.secretKey,
            payload.ephPublicKey,
            transcriptHash
          )
          if (!keysRes.ok) {
            fail(keysRes.error.message)
            return
          }

          localSasCode = keysRes.value.sasCode
          derivedE2ee = createE2eeChannel({
            channelId,
            role: 'initiator',
            sendKey: keysRes.value.sendKey,
            recvKey: keysRes.value.recvKey
          })

          const initSignPayload = concatUint8(
            toUtf8Bytes('harbor-e2ee-init:'),
            hexToUint8(transcriptHash)
          )
          const inviteProof =
            action === 'request' && endpoint.oneTimeSecret
              ? computeInviteProof(endpoint.oneTimeSecret, transcriptHash)
              : undefined

          void signer
            .sign(initSignPayload)
            .then((mySignature) => {
              const openState = typeof WebSocket.OPEN === 'number' ? WebSocket.OPEN : 1
              if (!owns() || settled || ws.readyState !== openState) return
              ws.send(
                JSON.stringify({
                  type: 'hub.relay',
                  toId: targetNodeId,
                  channelId,
                  payload: {
                    kind: 'e2ee.auth',
                    signature: mySignature,
                    ...(inviteProof ? { inviteProof } : {})
                  }
                })
              )
            })
            .catch(() => {
              fail('Failed to sign E2EE handshake transcript')
            })
          return
        }

        if (payload.kind === 'e2ee.state') {
          if (payload.state === 'authorized' && derivedE2ee) {
            const now = Date.now()
            retire()
            const session: LiveHubE2eeSession = {
              deviceId: signer.deviceId, signer,
              ws,
              channelId,
              targetNodeId,
              hubWsUrl,
              e2ee: derivedE2ee,
              localVersion,
              wireVersion: negotiatedWireVersion,
              maxFrameBytes: relayMaxFrameBytes ?? MAX_HUB_FRAME_BYTES,
              compatSteps,
              effectiveCapabilities: negotiatedEffectiveCaps,
              relayBuildMismatch,
              adopted: false,
              closed: false
            }
            liveAuthorizedSession = session
            // Approval can arrive between status polls. Keep ownership of the
            // channel until bindToSession replaces these handlers.
            const endHandoff = (revoked: boolean) => {
              if (attempt !== owner || liveAuthorizedSession !== session || session.adopted) return
              session.closed = true
              liveAuthorizedSession = null
              if (revoked) {
                if (officialTarget) forgetDrafts()
                removeStoredHubTarget(targetNodeId)
                if (!attempt && !getSelectedHubTargetId()) pendingStateOverride = { state: 'denied', revoked: true }
              } else {
                pendingStateOverride = { state: 'unpaired', ambiguousAdmission: true }
              }
              ws.close()
            }
            ws.onclose = ws.onerror = () => endHandoff(false)
            ws.onmessage = event => {
              if (typeof event.data !== 'string') return
              let message: HubServerMessage
              try { message = JSON.parse(event.data) } catch { return }
              if (message?.type !== 'hub.relay' || message.fromId !== targetNodeId ||
                  (message.toId !== undefined && message.toId !== session.deviceId) ||
                  message.channelId !== channelId || message.payload?.kind !== 'e2ee.close') return
              endHandoff(message.payload.code === WS_CLOSE_CODES.REVOKED)
            }
            clearConsumedPairTicket()
            saveStoredHubTarget({
              nodeId: targetNodeId,
              hubWsUrl,
              pairedAtMs: now,
              lastConnectedAtMs: now,
              ...(responderName ? { name: responderName } : {})
            })
            if (attempt !== owner || liveAuthorizedSession !== session) {
              reject(Error('Access cancelled'))
              return
            }
            if (settled) pendingStateOverride = { state: 'authorized' }
            else resolve({ state: 'authorized' })
            return
          }

          if (payload.state === 'pending') {
            // Always use our locally derived 6-digit SAS code from the verified v2 transcriptHash!
            // Never accept a plaintext SAS code transmitted over the Hub control plane.
            const pendingStatus: LanAccess = {
              state: 'pending',
              ...(localSasCode ? { code: localSasCode } : {}),
              expiresAtMs: payload.expiresAtMs
            }
            pendingStateOverride = pendingStatus
            finish(pendingStatus, true)
            return
          }

          const hostConfirmedRevoke = payload.state === 'revoked'
          if (hostConfirmedRevoke) {
            clearConsumedPairTicket()
          } else if (payload.state === 'denied' || payload.state === 'expired') {
            // Immediately clear sessionStorage['harbor.hub.activePair.v1'] on denied/expired!
            clearSessionPairStorageOnly()
          }
          const nextAccess: LanAccess = {
            state: payload.state === 'revoked' ? 'denied' : payload.state,
            ...(hostConfirmedRevoke ? { revoked: true } : {}),
            ...(payload.reason ? { reason: payload.reason } : {})
          }
          finish(nextAccess)
          if (hostConfirmedRevoke) removeStoredHubTarget(targetNodeId)

        }
      }
    }
  })
}

export function createHubE2eeSocket(compatOptions: HubCompatRuntimeOptions = {}): SocketLike {
  let readyState = 0 // CONNECTING
  const virtualSocket: SocketLike = {
    get readyState() {
      return readyState
    },
    set readyState(v: number) {
      readyState = v
    },
    binaryType: 'arraybuffer',
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send() {
      throw new Error('E2EE socket is not open yet')
    },
    close() {}
  }

  function bindToSession(session: LiveHubE2eeSession): void {
    virtualSocket.authenticatedDeviceId = session.deviceId
    virtualSocket.negotiated = {
      wireVersion: session.wireVersion, capabilities: session.effectiveCapabilities, maxFrameBytes: session.maxFrameBytes
    }
    session.adopted = true
    let { ws } = session
    const { e2ee, targetNodeId, channelId } = session
    function finish(code: number) {
      if (session.closed) return
      virtualSocket.close(code)
      if (code === 4003) removeStoredHubTarget(targetNodeId)
      virtualSocket.onclose?.({ code, reason: 'Session ended' })
    }
    const standby = standbyRelay(session, {
      current: () => liveAuthorizedSession === session && !session.closed,
      healthy: () => !!direct?.healthy(),
      fail: () => finish(1006),
      timeout: () => { if (!detach()) finish(1006) },
      adopt(candidate) {
        ws = session.ws = candidate
        missedPongs = 0
        bindRelay(candidate)
        startHeartbeat()
        direct?.probe()
      }
    })
    function detach() {
      if (!direct?.detach()) return false
      standby.cancel()
      stopHeartbeat()
      ws.onclose = ws.onmessage = ws.onerror = null
      ws.close()
      standby.repair()
      return true
    }

    const binary = session.effectiveCapabilities.includes(BINARY_RELAY)
    const direct = binary && session.effectiveCapabilities.includes(DIRECT) &&
      safeOriginKey() === officialBrowserOrigin(targetNodeId) && session.hubWsUrl === defaultHubWsUrl() && typeof RTCPeerConnection !== 'undefined'
      ? createDirectPath({
          maintain: () => session.effectiveCapabilities.includes(CONTINUITY),
          end: finish,
          lost: () => { if (!detach()) finish(1006) },
          publicStun: () => session.effectiveCapabilities.includes(DIRECT_PUBLIC) && browserStunConsent(),
          fullIce: () => session.effectiveCapabilities.includes(DIRECT_PUBLIC) ? browserStunConsent() :
            session.effectiveCapabilities.includes(DIRECT_FULL),
          roam: () => session.effectiveCapabilities.includes(DIRECT_ROAM),
          autoRetry: () => typeof document !== 'undefined' && !document.hidden && navigator.onLine !== false &&
            ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_HUB_FRAME_BYTES,
          mdns: () => session.effectiveCapabilities.includes(DIRECT_MDNS) && supportsLocalIce(),
          host: false, channel: e2ee, factory: browserDirect, maxBytes: session.maxFrameBytes,
          allowed: () => !session.closed && readyState === 1,
          relay(packet) {
            if (session.closed || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_HUB_FRAME_BYTES * 2) return false
            try {
              ws.send(encodeBinaryRelay(targetNodeId, channelId, { kind: 'e2ee.frame', ...packet }))
              return true
            } catch { return false }
          },
          fatal() {
            if (session.closed) return
            finish(1006)
          },
          receive(packet) {
            const opened = e2ee.open(packet.seq, packet.data)
            if (!opened.ok) return false
            try {
              const data = transformIncomingControlFrames(opened.value, session.localVersion, session.wireVersion, session.compatSteps)
              virtualSocket.onmessage?.({data})
            } catch {
              virtualSocket.close(4002, 'Invalid direct frame')
              virtualSocket.onclose?.({ code: 4002, reason: 'Invalid direct frame' })
            }
            return true
          }
        }) : undefined
    session.healthy = direct?.healthy
    const unwatch = direct && session.effectiveCapabilities.includes(DIRECT_ROAM)
      ? watchNetwork(() => direct.retry()) : undefined
    let pingSeq = 1
    let missedPongs = 0
    let lastTickMs = Date.now()
    let pingTimer: ReturnType<typeof setInterval> | undefined
    let pongTimer: ReturnType<typeof setTimeout> | undefined
    const probeWaiters = new Set<(alive: boolean) => void>()

    const resolveProbes = (alive: boolean) => {
      if (!probeWaiters.size) return
      for (const waiter of [...probeWaiters]) {
        probeWaiters.delete(waiter)
        waiter(alive)
      }
    }

    const clearPongTimer = () => {
      if (pongTimer !== undefined) {
        clearTimeout(pongTimer)
        pongTimer = undefined
      }
    }

    const stopHeartbeat = () => {
      if (session.closed || readyState === 3) { standby.cancel(); unwatch?.(); direct?.stop(false) }
      if (pingTimer !== undefined) {
        clearInterval(pingTimer)
        pingTimer = undefined
      }
      clearPongTimer()
      resolveProbes(!!direct?.healthy())
    }

    const sendHubPing = (): boolean => {
      if (readyState !== 1 || ws.readyState !== WebSocket.OPEN) return false
      try {
        ws.send(JSON.stringify({ type: 'hub.ping', ts: pingSeq++ }))
        return true
      } catch {
        return false
      }
    }

    const startHeartbeat = () => {
      stopHeartbeat()
      lastTickMs = Date.now()
      pingTimer = setInterval(() => {
        if (readyState !== 1 || ws.readyState !== WebSocket.OPEN) {
          stopHeartbeat()
          return
        }
        const now = Date.now()
        // A backgrounded tab can freeze timers for minutes; give it a clean probe window on wake.
        if (now - lastTickMs > HUB_PING_INTERVAL_MS * 2) {
          missedPongs = 0
        }
        lastTickMs = now
        if (!sendHubPing()) {
          stopHeartbeat()
          return
        }
        clearPongTimer()
        pongTimer = setTimeout(() => {
          pongTimer = undefined
          if (readyState !== 1 || ws.readyState !== WebSocket.OPEN) return
          missedPongs += 1
          if (missedPongs >= HUB_MAX_MISSED_PONGS) {
            if (detach()) return
            readyState = 3
            session.closed = true
            stopHeartbeat()
            if (liveAuthorizedSession === session) liveAuthorizedSession = null
            try {
              ws.close(1000, 'Hub heartbeat timeout')
            } catch {
              // Ignore
            }
            virtualSocket.onclose?.({ code: 1006, reason: 'Hub heartbeat timeout' })
          }
        }, HUB_PING_TIMEOUT_MS)
      }, HUB_PING_INTERVAL_MS)
    }

    virtualSocket.probe = (timeoutMs = 5_000) => {
      if (direct?.healthy()) return Promise.resolve(true)
      if (readyState !== 1 || ws.readyState !== WebSocket.OPEN) return Promise.resolve(false)
      return new Promise<boolean>((resolve) => {
        let settled = false
        const done = (alive: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          probeWaiters.delete(done)
          resolve(alive)
        }
        const timer = setTimeout(() => done(false), timeoutMs)
        probeWaiters.add(done)
        if (!sendHubPing()) done(false)
      })
    }

    virtualSocket.send = (rawBytes: Uint8Array | ArrayBuffer) => {
      if (readyState !== 1 || (!direct?.healthy() && ws.readyState !== WebSocket.OPEN)) {
        throw new Error('E2EE WebSocket is not open')
      }
      const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes)
      let outboundBytes: Uint8Array
      try {
        outboundBytes = transformOutgoingControlFrames(
          bytes,
          session.localVersion,
          session.wireVersion,
          session.compatSteps
        )
      } catch (error) {
        lastHubCompatError = createProtocolCompatError({
          code: 'COMPAT_STEP_MISSING',
          layer: 'e2ee',
          localVersion: session.localVersion,
          remoteVersion: session.wireVersion,
          upgradeTarget: 'frontend',
          message: error instanceof Error ? error.message : 'Outbound E2EE compat transform failed'
        })
        virtualSocket.close(4002, 'compat transform failed')
        throw lastHubCompatError
      }
      if (!fitsRelayFrame(outboundBytes.length, channelId, e2ee.lastSentSeq() + 1, session.maxFrameBytes, binary)) {
        throw new RangeError('Request exceeds relay frame limit')
      }
      if (!direct?.active && ws.bufferedAmount > MAX_HUB_FRAME_BYTES * 2) throw new RangeError('Relay backpressure')
      try {
        if (direct) {
          if (!direct.send(e2ee.sealBytes(outboundBytes))) throw Error('Relay write failed')
        } else if (binary) {
          ws.send(encodeBinaryRelay(targetNodeId, channelId, { kind: 'e2ee.frame', ...e2ee.sealBytes(outboundBytes) }))
        } else {
          ws.send(JSON.stringify({
            type: 'hub.relay', toId: targetNodeId, channelId,
            payload: { kind: 'e2ee.frame', ...e2ee.seal(outboundBytes) }
          }))
        }
      } catch (error) {
        // Sealing consumed the sequence. Reusing the channel would create a gap.
        virtualSocket.close(4002, 'Relay write failed')
        virtualSocket.onclose?.({ code: 4002, reason: 'Relay write failed' })
        throw error
      }
    }

    virtualSocket.close = (code = 1000, reason = 'client close') => {
      if (readyState === 3) return
      readyState = 3
      session.closed = true
      direct?.finish(code)
      stopHeartbeat()
      if (liveAuthorizedSession === session) liveAuthorizedSession = null
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'hub.relay',
              toId: targetNodeId,
              channelId,
              payload: {
                kind: 'e2ee.close',
                code,
                reason
              }
            })
          )
          ws.close(1000, reason)
        } else if (ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, reason)
        }
      } catch {
        // Ignore
      }
    }

    session.release = () => virtualSocket.close()
    const receiveRelay = (ev: MessageEvent) => {
      if (liveAuthorizedSession !== session || readyState === 3) return
      let msg: HubServerMessage
      try {
        if (typeof ev.data === 'string') msg = JSON.parse(ev.data) as HubServerMessage
        else {
          if (!binary) throw Error()
          msg = decodeBinaryRelay(new Uint8Array(ev.data as ArrayBuffer), true, session.maxFrameBytes)
          if (msg.toId !== session.deviceId || msg.fromId !== targetNodeId || msg.channelId !== channelId) throw Error()
        }
      } catch {
        virtualSocket.close(4002, 'Invalid relay')
        virtualSocket.onclose?.({ code: 4002, reason: 'Invalid relay' })
        return
      }

      // Keep the handoff's recipient check when the virtual socket takes over.
      if (msg.type === 'hub.relay' && msg.toId !== undefined && msg.toId !== session.deviceId) return
      if (readyState !== 1 && !(msg.type === 'hub.relay' && msg.payload?.kind === 'e2ee.close')) return
      missedPongs = 0
      clearPongTimer()

      if (msg.type === 'hub.pong') {
        resolveProbes(true)
        return
      }

      if (msg.type === 'hub.peer_offline' && msg.targetId === targetNodeId) {
        if (detach()) return
        readyState = 3
        session.closed = true
        stopHeartbeat()
        if (liveAuthorizedSession === session) liveAuthorizedSession = null
        try {
          ws.close()
        } catch {
          // Ignore
        }
        virtualSocket.onclose?.({ code: WS_CLOSE_CODES.HOST_OFFLINE, reason: 'Target host went offline' })
        return
      }

      if (msg.type === 'hub.error' && msg.compatError) {
        lastHubCompatError = msg.compatError
        return
      }

      if (msg.type === 'hub.relay' && msg.fromId === targetNodeId && msg.channelId === channelId) {
        resolveProbes(true)
        const payload = msg.payload
        if (payload.kind === 'e2ee.frame') {
          if (direct?.route(payload.seq, payload.data)) {
            if (direct.standby()) {
              standby.verified()
            }
            return
          }
          if (direct?.duplicate(payload.seq)) return
          const opened = e2ee.open(payload.seq, payload.data)
          if (!opened.ok) {
            readyState = 3
            session.closed = true
            stopHeartbeat()
            if (liveAuthorizedSession === session) liveAuthorizedSession = null
            try {
              ws.close(4002, opened.error.message)
            } catch {
              // Ignore
            }
            virtualSocket.onerror?.()
            virtualSocket.onclose?.({ code: 4002, reason: opened.error.message })
            return
          }
          if (direct?.control(opened.value)) return
          let inboundBytes: Uint8Array
          try {
            inboundBytes = transformIncomingControlFrames(
              opened.value,
              session.localVersion,
              session.wireVersion,
              session.compatSteps
            )
          } catch (error) {
            const compatError = createProtocolCompatError({
              code: 'COMPAT_STEP_MISSING',
              layer: 'e2ee',
              localVersion: session.localVersion,
              remoteVersion: session.wireVersion,
              upgradeTarget: 'frontend',
              message: error instanceof Error ? error.message : 'Inbound E2EE compat transform failed'
            })
            lastHubCompatError = compatError
            readyState = 3
            session.closed = true
            stopHeartbeat()
            if (liveAuthorizedSession === session) liveAuthorizedSession = null
            try {
              ws.close(4002, 'compat transform failed')
            } catch {
              // Ignore
            }
            virtualSocket.onerror?.()
            virtualSocket.onclose?.({ code: 4002, reason: 'compat transform failed' })
            return
          }
          virtualSocket.onmessage?.({ data: inboundBytes })
          return
        }

        if (payload.kind === 'e2ee.close') {
          if (direct?.healthy()) return
          const closeCode = payload.code ?? 1000
          if (payload.compatError) {
            lastHubCompatError = payload.compatError
          }
          session.closeCode = closeCode
          readyState = 3
          session.closed = true
          stopHeartbeat()
          if (liveAuthorizedSession === session) liveAuthorizedSession = null
          if (closeCode === 4003) {
            removeStoredHubTarget(targetNodeId)
          }
          try {
            ws.close()
          } catch {
            // Ignore
          }
          virtualSocket.onclose?.({ code: closeCode, reason: payload.reason ?? 'Closed by host' })
        }
      }
    }

    function bindRelay(socket: WebSocket) {
      socket.onmessage = ev => { if (socket === ws && socket.onmessage) receiveRelay(ev) }
      socket.onerror = () => {
        if (socket === ws && liveAuthorizedSession === session && !direct?.healthy()) virtualSocket.onerror?.()
      }
      socket.onclose = ev => {
        if (socket === ws && socket.onclose && readyState !== 3 && !detach()) relayClosed(ev)
      }
    }
    bindRelay(ws)
    function relayClosed(ev: CloseEvent) {
      readyState = 3
      session.closed = true
      stopHeartbeat()
      if (liveAuthorizedSession === session) liveAuthorizedSession = null
      // Only treat 4003 as confirmed revocation if it arrived inside a host E2EE close frame.
      // An untrusted Hub transport closing with 4003/4001 must NOT wipe stored pairing!
      const hostConfirmedRevoke = session.closeCode === WS_CLOSE_CODES.REVOKED
      const code = hostConfirmedRevoke
        ? WS_CLOSE_CODES.REVOKED
        : session.closeCode ??
          (ev.code === WS_CLOSE_CODES.REVOKED ? WS_CLOSE_CODES.AUTH_FAILED : (ev.code ?? 1006))
      if (hostConfirmedRevoke) {
        removeStoredHubTarget(targetNodeId)
      }
      virtualSocket.onclose?.({ code, reason: ev.reason ?? '' })
    }

    queueMicrotask(() => {
      if (readyState !== 0) return
      if (ws.readyState !== WebSocket.OPEN) {
        readyState = 3
        stopHeartbeat()
        virtualSocket.onclose?.({ code: 1006, reason: 'Hub socket closed before adoption' })
        return
      }
      readyState = 1
      startHeartbeat()
      virtualSocket.onopen?.()
    })
  }

  const selected = resolveHubEndpointConfig()
  if (
    liveAuthorizedSession &&
    liveAuthorizedSession.targetNodeId === selected.targetNodeId &&
    liveAuthorizedSession.hubWsUrl === selected.hubWsUrl &&
    !liveAuthorizedSession.adopted &&
    !liveAuthorizedSession.closed &&
    liveAuthorizedSession.ws.readyState === WebSocket.OPEN
  ) {
    bindToSession(liveAuthorizedSession)
    return virtualSocket
  }

  // Otherwise establish a fresh Ed25519 + X25519 reconnect session automatically!
  const opening = hubBrowserAccess('status', undefined, compatOptions)
  const owner = attempt
  virtualSocket.close = () => {
    readyState = 3
    if (owner && attempt === owner) cancelAttempt()
  }
  void opening.then((status) => {
      if (readyState !== 0 || owner !== attempt) return
      if (
        status.state === 'authorized' &&
        liveAuthorizedSession &&
        !liveAuthorizedSession.adopted &&
        !liveAuthorizedSession.closed
      ) {
        bindToSession(liveAuthorizedSession)
        return
      }
      readyState = 3
      // NEVER synthesize 4003 revoked from Hub 4001 / unpaired without host-confirmed revocation!
      const code = status.revoked
        ? WS_CLOSE_CODES.REVOKED
        : status.hostOffline
          ? WS_CLOSE_CODES.HOST_OFFLINE
          : status.authFailed || status.state === 'unpaired' || status.state === 'denied'
            ? WS_CLOSE_CODES.AUTH_FAILED
            : 1006
      virtualSocket.onclose?.({ code, reason: status.reason ?? `Device state: ${status.state}` })
    })
    .catch((errObj) => {
      if (readyState !== 0 || owner !== attempt) return
      readyState = 3
      if (errObj instanceof HubCompatFailureError) {
        lastHubCompatError = errObj.compatError
        virtualSocket.onerror?.()
        virtualSocket.onclose?.({ code: 4002, reason: errObj.compatError.code === 'LEGACY_PRE_BASELINE' ? 'legacy pre-baseline' : 'protocol incompatible' })
        return
      }
      const msg = errObj instanceof Error ? errObj.message : 'E2EE handshake failed'
      const code = msg.includes('stopped')
        ? WS_CLOSE_CODES.LAN_STOPPED
        : msg.includes('offline')
          ? WS_CLOSE_CODES.HOST_OFFLINE
          : msg.includes('4001') || msg.includes('4006') || msg.toLowerCase().includes('auth')
            ? WS_CLOSE_CODES.AUTH_FAILED
            : 1006
      virtualSocket.onerror?.()
      virtualSocket.onclose?.({ code, reason: msg })
    })

  return virtualSocket
}
