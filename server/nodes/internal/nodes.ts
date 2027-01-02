import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { createSecureContext } from 'node:tls'
import { hostname, networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildPairUrl,
  COMPAT_STEPS,
  createHarborError,
  deriveCanonicalHubKey,
  err,
  hostKey,
  HUB_SECRET_MIN_LENGTH,
  HubManageParamsSchema,
  INVITE_TTL_MS,
  isPrivateOrLoopbackHostname,
  isPublicPlaintextWsUrl,
  NodeDelegateResult,
  NodeOperation,
  NodeProgress,
  NodeSnapshot,
  OFFICIAL_HUB_ID,
  OFFICIAL_HUB_NAME,
  OFFICIAL_HUB_URL,
  OFFICIAL_HUB_WEB_URL,
  officialBrowserOrigin,
  ok,
  parsePairUrl,
  randomHex,
  resourceHost,
  TaskSyncDeltaSchema,
  verifyInviteProof,
  workbenchBuilds,
  type AuthzPort,
  type HubInviteResult,
  type HubLinkState,
  type HubManageParams,
  type HubPendingPairing,
  type HubStatus,
  type HubUpstreamConfig,
  type HubUpstreamStatus,
  type HubVisibility,
  type NodeDiscoverableHost,
  type NodeInviteResult,
  type NodeOutgoingPairing,
  type NodeStatus,
  type PeerLinkState,
  type Result,
  type SecurityAuditEventInput,
  type SecurityAuditPort,
  type SecurityAuditRecordResult,
  type ServerEvent
} from '@harbor/contracts'
import {
  createHubServer,
  type HubServerHandle
} from '@harbor/hub'
import {
  createBrowserE2eeManager,
  type HubDeviceStorePort,
  type PendingDeviceSasApproval,
  type RemoteBrowserDispatcherBridge
} from './browser-e2ee.js'
import { createHubConnector, type HubConnectorHandle } from './hub-connector.js'
import { loadOrCreateNodeIdentity, type NodeIdentity } from './identity.js'
import {
  createPeerHandshakeManager,
  DelegateStartRejected,
  type PeerPermissionsPayload,
  type PeerRouteLink,
  type PendingSasApproval
} from './peer-e2ee.js'
import {
  ensureSecurePrivateDir,
  readNodeSecrets,
  readPrivateJsonFile,
  writeNodeSecrets,
  writePrivateJsonAtomic,
  type NodeSecrets
} from './secrets.js'

const MAX_ACTIVE_INVITES = 64
const hostPattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/

interface StoredPeer {
  nodeId: string
  publicKey?: string
  fullTrust?: boolean
  name?: string
  alias?: string
  paused?: boolean
  syncTasks?: boolean
}

interface StoredNodesState {
  version?: number
  defaultHost?: string
  name?: string
  enabled: boolean
  allowLan?: boolean
  accessEnabled?: Record<'node' | 'device', boolean>
  lanBindHosts?: string[]
  inviteHosts?: Partial<Record<'node' | 'device', string>>
  allowOfficial?: boolean
  directEnabled?: boolean
  publicStunEnabled?: boolean // Legacy input only. Removed on restore.
  directConsent?: string
  pairWebBaseUrl?: string
  discovery: boolean
  port: number
  lanSecret?: string
  upstreams?: HubUpstreamConfig[]
  peers: StoredPeer[]
}

interface BrowserSubscriber {
  readonly trusted?: boolean
  readonly deviceId?: string
  readonly id: string
  sendEvent(event: ServerEvent): boolean
  sendPtyData(sessionId: string, seq: number, fgPgid: number, data: Uint8Array): boolean
}

export interface WorkbenchChannelHandle {
  call(input: Extract<NodeOperation, { op: 'workbench' }>): Promise<unknown>
  updateAuthz?(authz: {
    readonly trusted?: boolean
    readonly syncTasks?: boolean
  }): void
  close(): void
}

interface InviteTicket {
  readonly inviteId: string
  readonly kind: 'device' | 'node'
  readonly hubId: string
  readonly canonicalHubKey: string
  readonly hubName: string
  readonly oneTimeSecret: string
  readonly url: string
  readonly expiresAtMs: number
  boundPeerId?: string
  consumed?: boolean
}

export interface CreateNodesOptions {
  readonly dataDir: string
  readonly loopbackOnly: boolean
  readonly lanLoopbackOnly?: boolean
  readonly frontendDistDir?: string
  readonly pairWebBaseUrl?: string
  readonly lanTlsCertPath?: string
  readonly lanTlsKeyPath?: string
  readonly devices?: HubDeviceStorePort
  readonly authz?: AuthzPort
  readonly securityAudit?: SecurityAuditPort
  readonly getBrowserBridge?: () => RemoteBrowserDispatcherBridge | undefined
  readonly onHubChanged?: () => void
  readonly onDeviceRevoked?: (deviceId: string) => void
  readonly execute: (
    input: NodeOperation,
    caller?: {
      readonly nodeId: string
      readonly name?: string
      readonly trusted?: boolean
      readonly syncTasks?: boolean
      readonly isLocalSelf?: boolean
    }
  ) => Promise<unknown>
  readonly changed: (host?: string, topic?: 'tasks' | 'settings' | 'catalog') => void
  readonly openWorkbench: (
    nodeId: string,
    send: (data: unknown) => void,
    initialAuthz?: {
      readonly trusted?: boolean
      readonly syncTasks?: boolean
    }
  ) => WorkbenchChannelHandle
  readonly taskSyncMode?: () => NonNullable<NodeStatus['taskSyncMode']>
  readonly getLocalTaskCount?: () => number
  readonly now?: () => number
}

function readTlsFileStrict(rawPath: string, isPrivateKey: boolean): Buffer {
  const abs = resolve(rawPath)
  const label = isPrivateKey ? 'LAN TLS private key' : 'LAN TLS certificate'
  const st = lstatSync(abs)
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink ${label}: ${abs}`)
  }
  if (!st.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${abs}`)
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Insecure ownership on ${label} (${abs}): expected uid ${process.getuid()}, got ${st.uid}`)
  }
  if (isPrivateKey && process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
    throw new Error(
      `Insecure permissions on ${label} (${abs}): expected 0600, got 0${(st.mode & 0o777).toString(8)}`
    )
  }
  const noFollow =
    process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
      ? constants.O_NOFOLLOW
      : 0
  const fd = openSync(abs, constants.O_RDONLY | noFollow)
  try {
    const fst = fstatSync(fd)
    if (!fst.isFile()) {
      throw new Error(`Expected regular file descriptor for ${label}: ${abs}`)
    }
    if (typeof process.getuid === 'function' && fst.uid !== process.getuid()) {
      throw new Error(`Insecure ownership on ${label} (${abs})`)
    }
    if (isPrivateKey && process.platform !== 'win32' && (fst.mode & 0o777) !== 0o600) {
      throw new Error(
        `Insecure permissions on ${label} (${abs}): expected 0600, got 0${(fst.mode & 0o777).toString(8)}`
      )
    }
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function loadValidatedLanTls(
  certPathRaw?: string,
  keyPathRaw?: string
): { readonly cert: Buffer; readonly key: Buffer } | undefined {
  const certPath = certPathRaw?.trim() || ''
  const keyPath = keyPathRaw?.trim() || ''
  if (!certPath && !keyPath) return undefined
  if (!certPath || !keyPath) {
    throw new Error(
      'Fail-closed: both lanTlsCertPath and lanTlsKeyPath must be provided together (refusing plaintext HTTP fallback)'
    )
  }
  const cert = readTlsFileStrict(certPath, false)
  const key = readTlsFileStrict(keyPath, true)
  try {
    createSecureContext({ cert, key })
  } catch (error) {
    throw new Error(
      `Fail-closed: invalid LAN TLS certificate/key pair: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  return { cert, key }
}

function resolveProductionFrontendDist(configured?: string): string | null {
  if (configured?.trim()) {
    const abs = resolve(configured.trim())
    return existsSync(join(abs, 'index.html')) ? abs : null
  }
  const envDist = process.env.HARBOR_FRONTEND_DIST?.trim()
  if (envDist) {
    const abs = resolve(envDist)
    return existsSync(join(abs, 'index.html')) ? abs : null
  }
  for (const url of workbenchBuilds(import.meta.url)) {
    const dir = fileURLToPath(url)
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return null
}

function normalizeWsUrl(rawUrl: string): Result<{ readonly wsUrl: string; readonly httpOrigin: string }> {
  try {
    const trimmed = rawUrl.trim()
    const withProto = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `ws://${trimmed}`
    const parsed = new URL(withProto)
    if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) {
      return err(createHarborError('INVALID_ARGUMENT', 'Hub 地址须使用 ws://、wss://、http:// 或 https://'))
    }
    const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:'
    const httpProto = wsProto === 'wss:' ? 'https:' : 'http:'
    let wsPath = parsed.pathname.replace(/\/{2,}/g, '/')
    if (!wsPath || wsPath === '/') {
      wsPath = '/ws'
    } else {
      wsPath = wsPath.replace(/\/+$/, '') || '/ws'
    }
    return ok({
      wsUrl: `${wsProto}//${parsed.host}${wsPath}`,
      httpOrigin: `${httpProto}//${parsed.host}`
    })
  } catch {
    return err(createHarborError('INVALID_ARGUMENT', '无效的 Hub 地址'))
  }
}

export function validatePairWebBaseUrl(rawUrl: string): Result<string> {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return err(createHarborError('INVALID_ARGUMENT', '独立前端地址不能为空'))
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return err(createHarborError('INVALID_ARGUMENT', '无效的独立前端 URL，请输入完整 http(s):// 地址'))
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return err(createHarborError('INVALID_ARGUMENT', '独立前端 URL 须使用 https://（或回环/私网 http://）'))
  }
  if (parsed.username || parsed.password) {
    return err(createHarborError('INVALID_ARGUMENT', '独立前端 URL 不得包含内嵌账号密码'))
  }
  if (parsed.search || parsed.hash) {
    return err(createHarborError('INVALID_ARGUMENT', '独立前端 URL 不得包含查询参数或 #fragment'))
  }
  if (parsed.protocol === 'http:' && !isPrivateOrLoopbackHostname(parsed.hostname)) {
    return err(
      createHarborError('INVALID_ARGUMENT', '公网独立前端地址必须使用 https://；仅回环或私网地址允许 http://')
    )
  }
  const cleanPath = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  return ok(cleanPath && cleanPath !== '/' ? `${parsed.origin}${cleanPath}` : parsed.origin)
}

export function createNodes(options: CreateNodesOptions) {
  const now = () => (options.now ? options.now() : Date.now())
  const dir = join(options.dataDir, 'nodes')
  const statePath = join(dir, 'state.json')
  const consentPath = join(dir, 'direct-consent.json')
  function restoreDirectConsent(saved: StoredNodesState) {
    const disabled = { directEnabled: false }
    if (saved.directEnabled !== true || saved.allowOfficial !== true ||
        (saved.accessEnabled?.device ?? true) !== true || resolveOfficialEndpoints().wsUrl !== OFFICIAL_HUB_URL ||
        typeof saved.directConsent !== 'string' || !/^[a-f0-9]{32}$/.test(saved.directConsent)) return disabled
    try {
      if (process.platform !== 'win32' && (lstatSync(consentPath).mode & 0o077) !== 0) return disabled
      const consent = readPrivateJsonFile<{ nonce: string }>(consentPath)
      if (consent.nonce !== saved.directConsent) return disabled
      // A valid P2P grant covers all supported ICE providers, including on upgrade.
      return { directEnabled: true }
    } catch { return disabled }
  }
  function directAllowed() {
    return !closed && !unavailable && state.allowOfficial === true && accessAllowed('device') === true &&
      resolveOfficialEndpoints().wsUrl === OFFICIAL_HUB_URL && connectors.get(OFFICIAL_HUB_ID)?.url === OFFICIAL_HUB_URL
  }
  function allowPublicStun() {
    return state.directEnabled === true && directAllowed()
  }
  function stopDirect() {
    directRevision++
    state.directEnabled = false
    delete state.directConsent
    browserE2ee?.updateDirect(false)
    // Independent tombstone if writing the main state or secrets fails.
    try { writePrivateJsonAtomic(consentPath, {}) } catch { /* saveState still required */ }
  }
  const isLanLoopback = Boolean(options.lanLoopbackOnly || options.loopbackOnly)

  let state: StoredNodesState = {
    version: 2,
    enabled: false,
    allowLan: false,
    allowOfficial: false,
    discovery: false,
    port: 0,
    upstreams: [],
    peers: []
  }
  let secrets: NodeSecrets = {
    version: 1,
    lanSecret: randomHex(32),
    upstreamSecrets: {}
  }
  let unavailable = false
  let closed = false
  let identity: NodeIdentity | undefined
  let embeddedLanHub: HubServerHandle | null = null
  let embeddedLanBindHost = '0.0.0.0'
  let embeddedLanTlsActive = false
  let lanLinkState: HubLinkState = 'disabled'
  let lanLastError: string | undefined
  let restoreError: string | undefined
  let autoLanInvite: InviteTicket | undefined
  let autoOfficialInvite: InviteTicket | undefined

  function resolveOfficialEndpoints(): { readonly wsUrl: string; readonly webUrl: string } {
    const envUrl = process.env.HARBOR_OFFICIAL_HUB_URL?.trim()
    if (envUrl) {
      const norm = normalizeWsUrl(envUrl)
      if (norm.ok) {
        return { wsUrl: norm.value.wsUrl, webUrl: norm.value.httpOrigin }
      }
    }
    return { wsUrl: OFFICIAL_HUB_URL, webUrl: OFFICIAL_HUB_WEB_URL }
  }

  function resolvePairWebBase(): { readonly url?: string; readonly invalidError?: string } {
    const candidates: readonly (readonly [string, string | undefined])[] = [
      ['pairWebBaseUrl', state.pairWebBaseUrl],
      ['pairWebBaseUrl option', options.pairWebBaseUrl],
      ['HARBOR_FRONTEND_URL', process.env.HARBOR_FRONTEND_URL]
    ]
    for (const [label, raw] of candidates) {
      const trimmed = raw?.trim()
      if (!trimmed) continue
      const validated = validatePairWebBaseUrl(trimmed)
      if (validated.ok) return { url: validated.value }
      return { invalidError: `独立前端地址（${label}）配置无效：${validated.error.message}` }
    }
    return {}
  }

  const connectors = new Map<string, HubConnectorHandle>()
  const hubLinkStates = new Map<string, HubLinkState>()
  const hubLastErrors = new Map<string, string>()
  const directoriesByHub = new Map<string, readonly { nodeId: string; publicKey: string; name?: string; visibility: HubVisibility }[]>()
  const routesByPeer = new Map<string, Map<string, PeerRouteLink>>()
  const selectedHubByPeer = new Map<string, string>()
  const lastPeerWorkbench = new Map<string, boolean>()
  const peerAuthErrors = new Map<string, string>()
  const dialingPeerHub = new Set<string>()
  const invites = new Map<string, InviteTicket>()
  const pendingSas = new Map<string, PendingSasApproval | PendingDeviceSasApproval>()

  const browserSubscribers = new Map<string, Map<string, BrowserSubscriber>>()
  const inboundWorkbenchChannels = new Map<string, Map<string, WorkbenchChannelHandle>>()
  const clockDrifts = new Map<string, number>()

  let sweepTimer: ReturnType<typeof setInterval> | undefined

  function ensureIdentity(): NodeIdentity {
    if (!identity) {
      identity = loadOrCreateNodeIdentity(dir)
    }
    return identity
  }

  function formatAuditTarget(kind: string, id: string): string {
    return `${kind}:${/^[a-f0-9]{32,}$/i.test(id) ? id.slice(0, 12) : id}`
  }

  async function recordAudit(
    event: SecurityAuditEventInput
  ): Promise<SecurityAuditRecordResult | undefined> {
    if (!options.securityAudit) return undefined
    return options.securityAudit.record(event)
  }

  function trySaveState(notifyNode = true): { readonly ok: boolean; readonly error?: string } {
    try {
      saveState(notifyNode)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function withAuditDegraded(
    status: HubStatus,
    auditRes?: SecurityAuditRecordResult,
    extraWarning?: string
  ): HubStatus {
    const degraded = Boolean(auditRes?.auditDegraded || extraWarning)
    const warning = [auditRes?.warning, extraWarning].filter(Boolean).join('; ') || undefined
    return {
      ...status,
      ...(degraded ? { auditDegraded: true } : {}),
      ...(warning ? { warning } : {})
    }
  }

  function findPeer(id: unknown): StoredPeer | undefined {
    if (typeof id !== 'string') return undefined
    if (options.securityAudit?.isPeerRevoked(id)) return undefined
    return state.peers.find((p) => p.nodeId === id)
  }

  function deviceName(): string {
    return (
      state.name ||
      hostname()
        .replace(/\.local$/, '')
        .slice(0, 48) ||
      'Harbor Host'
    )
  }

  function isPublicHub(hubId: string): boolean {
    if (hubId === 'lan' || hubId === 'local') return false
    if (hubId === OFFICIAL_HUB_ID) return true
    const upstream = (state.upstreams ?? []).find((u) => u.hubId === hubId)
    if (!upstream) return true
    const hasSecret = Boolean(getUpstreamSecret(upstream))
    return !hasSecret && !upstream.requiresSecret
  }

  function publicSafeDisplayName(hubId: string): string {
    if (!isPublicHub(hubId)) return deviceName()
    // On public/official relays, never leak raw os.hostname(); use explicit user name or anonymous short ID.
    if (state.name && state.name.trim()) return state.name.trim()
    return `Host-${ensureIdentity().nodeId.slice(0, 8)}`
  }

  function canonicalHubKeyForHub(hubId: string): string {
    const id = ensureIdentity()
    if (hubId === 'lan' || hubId === 'local') {
      return deriveCanonicalHubKey({ isLan: true, hostNodeId: id.nodeId })
    }
    if (hubId === OFFICIAL_HUB_ID) {
      return deriveCanonicalHubKey({ url: resolveOfficialEndpoints().wsUrl })
    }
    const upstream = (state.upstreams ?? []).find((u) => u.hubId === hubId)
    if (upstream) {
      if (upstream.canonicalHubKey) return upstream.canonicalHubKey
      try {
        return deriveCanonicalHubKey({ url: upstream.url })
      } catch {
        return `hub:${upstream.hubId}`
      }
    }
    const conn = connectors.get(hubId)
    if (conn) {
      try {
        return deriveCanonicalHubKey({ url: conn.url, isLan: conn.isLan, hostNodeId: id.nodeId })
      } catch {
        return `hub:${hubId}`
      }
    }
    return `hub:${hubId}`
  }

  function getUpstreamSecret(upstream: HubUpstreamConfig): string | undefined {
    const byKey = upstream.canonicalHubKey ? secrets.upstreamSecrets[upstream.canonicalHubKey] : undefined
    const byId = secrets.upstreamSecrets[upstream.hubId]
    return byKey || byId || upstream.secret
  }

  function setUpstreamSecret(hubId: string, canonicalKey: string | undefined, secretValue: string | undefined): void {
    const next: Record<string, string> = { ...secrets.upstreamSecrets }
    delete next[hubId]
    if (canonicalKey) delete next[canonicalKey]
    if (secretValue && secretValue.length > 0) {
      next[hubId] = secretValue
      if (canonicalKey) next[canonicalKey] = secretValue
    }
    secrets = {
      version: 1,
      lanSecret: secrets.lanSecret,
      upstreamSecrets: next
    }
  }

  function stripSecretsForState(src: StoredNodesState): StoredNodesState {
    const cleanUpstreams: HubUpstreamConfig[] = (src.upstreams ?? []).map((u) => {
      const { secret: _drop, ...rest } = u
      let cKey = rest.canonicalHubKey
      if (!cKey) {
        try {
          cKey = deriveCanonicalHubKey({ url: rest.url })
        } catch {
          cKey = `hub:${rest.hubId}`
        }
      }
      const hadSecret = Boolean(getUpstreamSecret(u) || rest.requiresSecret)
      return {
        ...rest,
        canonicalHubKey: cKey,
        ...(hadSecret ? { requiresSecret: true } : {})
      }
    })
    const { lanSecret: _dropLan, ...restState } = src
    return {
      ...restState,
      version: 2,
      upstreams: cleanUpstreams
    }
  }

  function listLanInterfaces() {
    const result = new Map<string, string>()
    if (!isLanLoopback) {
      for (const [name, addresses] of Object.entries(networkInterfaces())) {
        for (const { family, address, internal } of addresses ?? []) {
          if (family === 'IPv4' && !internal && !result.has(address)) result.set(address, name)
        }
      }
    }
    result.set('127.0.0.1', 'loopback')
    return Array.from(result, ([address, name]) => ({ address, name }))
  }

  function listLanHosts(): string[] {
    const hosts = listLanInterfaces().map(i => i.address)
    // Keep automatic invitations on private addresses, even with public adapters.
    return hosts.filter(ip =>
      /^(10[.]|192[.]168[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|100[.](6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])[.]|127[.])/.test(ip)
    )
  }

  // Existing installations admit both kinds until the first explicit change.
  function accessAllowed(kind: 'node' | 'device') {
    return state.accessEnabled?.[kind] ?? true
  }

  function inviteInterfaces() {
    return listLanInterfaces().filter(i => !embeddedLanHub || embeddedLanBindHost === '0.0.0.0' || i.address === embeddedLanBindHost || state.lanBindHosts?.includes(i.address))
  }

  function invalidateLanInvites(kind: 'node' | 'device') {
    for (const [id, ticket] of invites) {
      if (ticket.kind === kind && ticket.hubId === 'lan') invites.delete(id)
    }
    if (kind === 'device') autoLanInvite = undefined
    syncAllHubPolicies()
  }

  function disconnectKind(kind: 'node' | 'device') {
    for (const [id, ticket] of invites) if (ticket.kind === kind) invites.delete(id)
    for (const [id, req] of pendingSas) {
      if (req.kind !== kind) continue
      pendingSas.delete(id)
      req.deny()
    }
    if (kind === 'device') {
      autoLanInvite = autoOfficialInvite = undefined
      for (const hubId of connectors.keys()) getBrowserE2ee()?.disconnectHub(hubId, 4004, true)
    } else {
      for (const hubId of connectors.keys()) peerHandshakes.dropHub(hubId)
    }
    syncAllHubPolicies()
  }

  function emitHubChanged(): void {
    options.onHubChanged?.()
  }

  function saveState(notifyNode = true): void {
    if (unavailable) {
      throw new Error('节点配置不可用，拒绝覆盖损坏的 state.json')
    }
    ensureSecurePrivateDir(dir)
    const cleanState = stripSecretsForState(state)
    state = cleanState
    writeNodeSecrets(dir, secrets)
    writePrivateJsonAtomic(statePath, cleanState)
    if (notifyNode) options.changed()
    emitHubChanged()
  }

  function persistenceDegradedMeta(): {
    readonly securityPersistenceDegraded?: boolean
    readonly securityPersistenceWarning?: string
  } {
    const auditStatus = options.securityAudit?.getStatus()
    if (!auditStatus?.securityPersistenceDegraded) return {}
    const warning =
      auditStatus.lastError
        ? `安全审计持久化已降级（${auditStatus.failedWriteCount} 次失败）：${auditStatus.lastError}`
        : `安全审计持久化已降级（${auditStatus.failedWriteCount} 次失败）`
    return {
      securityPersistenceDegraded: true,
      securityPersistenceWarning: warning
    }
  }

  function isTrustedPeerRecord(p?: StoredPeer): boolean {
    return Boolean(
      p &&
        !p.paused &&
        p.fullTrust === true &&
        (p.publicKey === undefined || (typeof p.publicKey === 'string' && p.publicKey.length === 64))
    )
  }

  function allowsTaskSync(peer?: StoredPeer): boolean {
    if (!peer || !isTrustedPeerRecord(peer) || options.securityAudit?.isPeerRevoked(peer.nodeId)) return false
    const mode = options.taskSyncMode?.()
    return mode !== 'disabled' && (peer.syncTasks ?? (mode === 'trusted'))
  }

  function isLedgerPeer(peer?: StoredPeer): boolean {
    if (!peer || !allowsTaskSync(peer)) return false
    const active = selectOptimalRoute(peer.nodeId)
    return Boolean(active?.workbench && active.syncTasks)
  }

  function localPermissions(peerNodeId: string): PeerPermissionsPayload {
    const p = findPeer(peerNodeId)
    const trusted = isTrustedPeerRecord(p)
    return {
      name: deviceName(),
      workbench: trusted,
      syncTasks: allowsTaskSync(p)
    }
  }

  function syncLiveWorkbenchChannels(peerNodeId: string): void {
    const p = findPeer(peerNodeId)
    const trusted = isTrustedPeerRecord(p)
    if (!trusted) {
      closeInboundWorkbenchChannels(peerNodeId)
      for (const route of onlineCandidateRoutes(peerNodeId)) {
        route.sendRelease()
      }
      return
    }
    const map = inboundWorkbenchChannels.get(peerNodeId)
    if (!map) return
    for (const ch of map.values()) {
      ch.updateAuthz?.({ trusted: true, syncTasks: allowsTaskSync(p) })
    }
  }

  function getHubDisplayName(hubId: string): string {
    if (hubId === 'lan') return '本机局域网'
    if (hubId === OFFICIAL_HUB_ID) return OFFICIAL_HUB_NAME
    return (state.upstreams ?? []).find((u) => u.hubId === hubId)?.name ?? hubId
  }

  function inviteMatchesHub(inv: InviteTicket, hubId: string): boolean {
    if (inv.hubId === hubId || (hubId === 'lan' && inv.hubId === 'local')) return true
    return inv.canonicalHubKey === canonicalHubKeyForHub(hubId)
  }

  function evictOldestInvitesIfNeeded(): void {
    while (invites.size >= MAX_ACTIVE_INVITES) {
      const oldestId = invites.keys().next().value
      if (oldestId === undefined) break
      invites.delete(oldestId)
      if (autoLanInvite?.inviteId === oldestId) autoLanInvite = undefined
      if (autoOfficialInvite?.inviteId === oldestId) autoOfficialInvite = undefined
    }
  }

  function registerInviteTicket(ticket: InviteTicket): void {
    evictOldestInvitesIfNeeded()
    invites.set(ticket.inviteId, ticket)
  }

  function sweepExpiredTickets(): void {
    const time = now()
    let dirty = false
    for (const [id, inv] of invites) {
      if (inv.expiresAtMs <= time) {
        invites.delete(id)
        if (autoLanInvite?.inviteId === id) autoLanInvite = undefined
        if (autoOfficialInvite?.inviteId === id) autoOfficialInvite = undefined
        dirty = true
      }
    }
    for (const [id, req] of pendingSas) {
      if (req.expiresAtMs <= time) {
        pendingSas.delete(id)
        dirty = true
      }
    }
    try {
      browserE2ee?.renewActiveDevices()
      options.devices?.sweep()
    } catch {
      // Never crash daemon on device sweep
    }
    if (dirty) {
      syncAllHubPolicies()
      emitHubChanged()
    }
  }

  function buildAllowedClients(targetHubId?: string): string[] {
    const peerIds = state.peers
      .filter((p) => isTrustedPeerRecord(p) && !options.securityAudit?.isPeerRevoked(p.nodeId))
      .map((p) => p.nodeId)
    const targetCanonicalKey = targetHubId ? canonicalHubKeyForHub(targetHubId) : undefined
    const allDevices = options.devices?.listHubDevices() ?? []
    const allowedDeviceSet = new Set(
      (options.devices?.allowedDeviceIds() ?? []).filter(
        (id) => !options.securityAudit?.isDeviceRevoked(id)
      )
    )
    const deviceIds: string[] = []
    if (targetCanonicalKey) {
      for (const dev of allDevices) {
        if (!allowedDeviceSet.has(dev.deviceId)) continue
        const devKey = dev.canonicalHubKey || (dev.hubId ? canonicalHubKeyForHub(dev.hubId) : undefined)
        if (devKey === targetCanonicalKey) {
          deviceIds.push(dev.deviceId)
        }
      }
      // Include devices that have allowedDeviceIds entries without metadata only for non-public hubs
      if (!targetHubId || !isPublicHub(targetHubId)) {
        const listed = new Set(allDevices.map((d) => d.deviceId))
        for (const id of allowedDeviceSet) {
          if (!listed.has(id)) deviceIds.push(id)
        }
      }
    } else {
      deviceIds.push(...allowedDeviceSet)
    }
    return [...new Set([...(accessAllowed('node') ? peerIds : []), ...(accessAllowed('device') ? deviceIds : [])])]
  }

  function buildActiveInvitesForHub(hubId: string): string[] {
    const time = now()
    const out: string[] = []
    for (const inv of invites.values()) {
      if (inv.expiresAtMs > time && inviteMatchesHub(inv, hubId)) {
        out.push(inv.inviteId)
      }
    }
    return out.length > MAX_ACTIVE_INVITES ? out.slice(-MAX_ACTIVE_INVITES) : out
  }

  function syncAllHubPolicies(): void {
    for (const connector of connectors.values()) {
      connector.syncPolicy()
    }
  }

  // Multipath optimal route selection with LAN preference, lowest RTT, and 15ms/30% hysteresis
  function selectOptimalRoute(peerNodeId: string): PeerRouteLink | undefined {
    const peerRecord = findPeer(peerNodeId)
    if (!isTrustedPeerRecord(peerRecord)) {
      selectedHubByPeer.delete(peerNodeId)
      return undefined
    }
    const hubMap = routesByPeer.get(peerNodeId)
    if (!hubMap || hubMap.size === 0) {
      selectedHubByPeer.delete(peerNodeId)
      return undefined
    }

    const candidates: {
      readonly hubId: string
      readonly link: PeerRouteLink
      readonly isLan: boolean
      readonly rttMs: number
      readonly measured: boolean
    }[] = []

    for (const [hubId, link] of hubMap) {
      const conn = connectors.get(hubId)
      if (!link.isReady() || !conn || !conn.isOnline()) continue
      const measuredRtt = conn.getRttMs()
      candidates.push({
        hubId,
        link,
        isLan: conn.isLan,
        rttMs: measuredRtt ?? (conn.isLan ? 1 : 9999),
        measured: measuredRtt !== undefined
      })
    }

    if (candidates.length === 0) {
      selectedHubByPeer.delete(peerNodeId)
      return undefined
    }

    candidates.sort((a, b) => {
      if (a.link.workbench !== b.link.workbench) return a.link.workbench ? -1 : 1
      if (a.isLan !== b.isLan) return a.isLan ? -1 : 1
      return a.rttMs - b.rttMs
    })

    const best = candidates[0]!
    const currentHubId = selectedHubByPeer.get(peerNodeId)
    const current = currentHubId ? candidates.find((c) => c.hubId === currentHubId) : undefined

    if (!current) {
      selectedHubByPeer.set(peerNodeId, best.hubId)
      return best.link
    }

    if (best.hubId === current.hubId) {
      return current.link
    }

    // Hysteresis: upgrade to a workbench-ready route immediately, switch to LAN when healthy,
    // or switch when a workbench-equivalent new route is >= 15ms or >= 30% faster.
    const upgradeToWorkbench = best.link.workbench && !current.link.workbench
    const switchToLan =
      best.link.workbench === current.link.workbench && best.isLan && !current.isLan
    const significantlyFaster =
      best.link.workbench === current.link.workbench &&
      best.measured &&
      current.measured &&
      (current.rttMs - best.rttMs >= 15 || best.rttMs <= current.rttMs * 0.7)

    if (upgradeToWorkbench || switchToLan || significantlyFaster) {
      selectedHubByPeer.set(peerNodeId, best.hubId)
      return best.link
    }

    return current.link
  }

  function onlineCandidateRoutes(peerNodeId: string): PeerRouteLink[] {
    const hubMap = routesByPeer.get(peerNodeId)
    if (!hubMap) return []
    const out: PeerRouteLink[] = []
    for (const [hubId, link] of hubMap) {
      const conn = connectors.get(hubId)
      if (link.isReady() && conn?.isOnline()) out.push(link)
    }
    return out
  }

  function closeInboundWorkbenchChannels(peerNodeId: string, channelId?: string): void {
    const map = inboundWorkbenchChannels.get(peerNodeId)
    if (!map) return
    for (const [cid, ch] of [...map]) {
      if (!channelId || cid === channelId) {
        map.delete(cid)
        ch.close()
      }
    }
    if (map.size === 0) inboundWorkbenchChannels.delete(peerNodeId)
  }

  const peerHandshakes = createPeerHandshakeManager({
    get identity() {
      return ensureIdentity()
    },
    compatSteps: COMPAT_STEPS,
    now,
    getCanonicalHubKey: (hubId) => canonicalHubKeyForHub(hubId),
    isCanonicalHubKeyCompatible(hubId, remoteKey, peerNodeId) {
      // Allow LAN-host <-> LAN-peer interoperability when one side uses `lan:<hostNodeId>`
      // and the other dials the same private/loopback embedded LAN Hub via `ws://<lan-ip>:<port>/ws`.
      if (hubId === 'lan' || hubId === 'local') {
        try {
          const parsed = new URL(remoteKey)
          return (
            (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
            isPrivateOrLoopbackHostname(parsed.hostname)
          )
        } catch {
          return false
        }
      }
      const conn = connectors.get(hubId)
      if (conn && remoteKey === `lan:${peerNodeId.toLowerCase()}`) {
        try {
          const parsed = new URL(conn.url)
          return (
            (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
            isPrivateOrLoopbackHostname(parsed.hostname)
          )
        } catch {
          return false
        }
      }
      return false
    },
    sendRelay(hubId, toId, channelId, payload) {
      return connectors.get(hubId)?.sendRelay(toId, channelId, payload) ?? false
    },
    getRelayNegotiation: (hubId) => connectors.get(hubId)?.getNegotiation(),
    getKnownPeer: (nodeId) => findPeer(nodeId),
    getLocalPermissions: (peerNodeId) => localPermissions(peerNodeId),
    verifyAndConsumeInvite({ inviteId, hubId, peerNodeId, transcriptHash, inviteProof }) {
      sweepExpiredTickets()
      const inv = invites.get(inviteId)
      if (!inv || inv.consumed || inv.expiresAtMs <= now()) return false
      // Strictly reject browser 'device' invite tickets on the peer/node handshake endpoint!
      if (inv.kind !== 'node') return false
      if (!inviteMatchesHub(inv, hubId)) return false
      if (inv.boundPeerId) return false
      if (!verifyInviteProof(inviteProof, inv.oneTimeSecret, transcriptHash)) return false
      // Atomically claim & consume before any async boundary so concurrent attempts succeed only once.
      inv.boundPeerId = peerNodeId ?? 'claimed'
      inv.consumed = true
      invites.delete(inviteId)
      if (autoLanInvite?.inviteId === inviteId) autoLanInvite = undefined
      if (autoOfficialInvite?.inviteId === inviteId) autoOfficialInvite = undefined
      syncAllHubPolicies()
      return true
    },
    onOutgoingPairingChanged() {
      options.changed()
      emitHubChanged()
    },
    onAutoPairWithInvite(peerNodeId, peerPublicKey, peerName) {
      let existing = findPeer(peerNodeId)
      const previous = existing ? { ...existing } : undefined
      if (!existing) {
        existing = {
          nodeId: peerNodeId,
          publicKey: peerPublicKey,
          fullTrust: true,
          ...(peerName ? { name: peerName } : {})
        }
        state.peers = [...state.peers, existing]
      } else {
        existing.publicKey = existing.publicKey ?? peerPublicKey
        existing.fullTrust = true
        existing.paused = false
        if (peerName && !existing.name) existing.name = peerName
      }
      try {
        saveState(false)
      } catch (error) {
        state.peers = previous
          ? state.peers.map((peer) => (peer === existing ? previous : peer))
          : state.peers.filter((peer) => peer !== existing)
        throw error
      }
      options.securityAudit?.clearPeerRevoked(peerNodeId)
      syncAllHubPolicies()
    },
    onQueueSasApproval(pending) {
      if (!accessAllowed(pending.kind)) return pending.deny()
      pendingSas.set(pending.requestId, pending)
      emitHubChanged()
    },
    onRouteEstablished(route) {
      if (!accessAllowed('node')) {
        route.close()
        return
      }
      const peerRecord = findPeer(route.peerNodeId)
      if (peerRecord) {
        let mutated = false
        if (!peerRecord.publicKey) {
          peerRecord.publicKey = route.peerPublicKey
          mutated = true
        }
        if (route.name && route.name !== peerRecord.name) {
          peerRecord.name = route.name
          mutated = true
        }
        if (mutated) saveState(false)
      }
      let hubMap = routesByPeer.get(route.peerNodeId)
      if (!hubMap) {
        hubMap = new Map()
        routesByPeer.set(route.peerNodeId, hubMap)
      }
      const previous = hubMap.get(route.hubId)
      // close() synchronously calls onRouteClosed. Publish the replacement first
      // so the old route cannot remove the peer's last Hub or its workbench channels.
      hubMap.set(route.hubId, route)
      if (previous && previous !== route) {
        previous.close()
      }
      if (route.workbench || !lastPeerWorkbench.has(route.peerNodeId)) {
        lastPeerWorkbench.set(route.peerNodeId, route.workbench === true)
      }
      peerAuthErrors.delete(route.peerNodeId)
      selectOptimalRoute(route.peerNodeId)
      options.changed(route.peerNodeId)
      emitHubChanged()
    },
    onRouteUpdated(route, topic) {
      if (route.workbench || !lastPeerWorkbench.has(route.peerNodeId)) {
        lastPeerWorkbench.set(route.peerNodeId, route.workbench === true)
      }
      const peerRecord = findPeer(route.peerNodeId)
      if (peerRecord && route.name && route.name !== peerRecord.name) {
        peerRecord.name = route.name
        saveState(false)
      }
      const optimal = selectOptimalRoute(route.peerNodeId)
      if (!optimal?.workbench) {
        browserSubscribers.delete(route.peerNodeId)
      }
      options.changed(route.peerNodeId, topic)
    },
    onRouteClosed(route) {
      const hubMap = routesByPeer.get(route.peerNodeId)
      if (hubMap?.get(route.hubId) === route) {
        hubMap.delete(route.hubId)
        if (hubMap.size === 0) routesByPeer.delete(route.peerNodeId)
      }
      const prevSelected = selectedHubByPeer.get(route.peerNodeId)
      const nextOptimal = selectOptimalRoute(route.peerNodeId)
      if (!nextOptimal) {
        // All Hub routes to this peer went offline -> release browser stream mappings & inbound channels
        browserSubscribers.delete(route.peerNodeId)
        closeInboundWorkbenchChannels(route.peerNodeId)
        options.changed(route.peerNodeId)
      } else if (prevSelected !== nextOptimal.hubId) {
        // Instant <100ms multipath failover to backup Hub!
        options.changed(route.peerNodeId)
      }
      emitHubChanged()
    },
    async onExecuteRequest(peerNodeId, input) {
      const peerRecord = findPeer(peerNodeId)
      const active = selectOptimalRoute(peerNodeId)
      if (!isTrustedPeerRecord(peerRecord) || !active?.supportsControl || !active.workbench) {
        if (input.op === 'delegate' && input.action === 'start') {
          throw new DelegateStartRejected('未授权工作台控制')
        }
        throw new Error('未授权工作台控制')
      }
      if (input.op === 'taskSync' && !(allowsTaskSync(peerRecord) && active.syncTasks === true)) {
        throw new Error('未开启任务账本共享')
      }
      if (input.op === 'workbench') {
        // Do not expose the ledger through a workbench read while migration is pending.
        if (input.method.startsWith('task.') && !isLedgerPeer(peerRecord)) {
          throw new Error('未开启任务账本共享')
        }
        if (input.method === 'device.rename') {
          await manageNodes({ action: 'rename', name: input.params?.name })
          return { result: true }
        }
        const channelId = input.channel
        if (!channelId) throw new Error('Missing workbench channel')
        let peerChannels = inboundWorkbenchChannels.get(peerNodeId)
        if (!peerChannels) {
          peerChannels = new Map()
          inboundWorkbenchChannels.set(peerNodeId, peerChannels)
        }
        let wbChannel = peerChannels.get(channelId)
        if (!wbChannel) {
          if (peerChannels.size >= 64) throw new Error('Too many workbench channels')
          wbChannel = options.openWorkbench(
            peerNodeId,
            (streamData) => {
              const currentPeer = findPeer(peerNodeId)
              const liveRoute = selectOptimalRoute(peerNodeId)
              if (
                isTrustedPeerRecord(currentPeer) &&
                liveRoute &&
                inboundWorkbenchChannels.get(peerNodeId)?.get(channelId) === wbChannel
              ) {
                liveRoute.sendStream(channelId, streamData, () =>
                  isTrustedPeerRecord(findPeer(peerNodeId)) && selectOptimalRoute(peerNodeId) === liveRoute &&
                  inboundWorkbenchChannels.get(peerNodeId)?.get(channelId) === wbChannel)
              }
            },
            { trusted: true, syncTasks: allowsTaskSync(peerRecord) }
          )
          peerChannels.set(channelId, wbChannel)
        }
        const result = await wbChannel.call(input)
        if (input.method.startsWith('task.') && !isLedgerPeer(findPeer(peerNodeId))) {
          throw new Error('任务账本共享已关闭')
        }
        if (
          inboundWorkbenchChannels.get(peerNodeId)?.get(channelId) !== wbChannel ||
          !selectOptimalRoute(peerNodeId)
        ) {
          throw new Error('连接已断开')
        }
        return result
      }
      const result = await options.execute(input, {
        nodeId: peerRecord!.nodeId,
        name: peerRecord!.alias || peerRecord!.name,
        trusted: true,
        syncTasks: allowsTaskSync(peerRecord) && active.syncTasks === true
      })
      if (!selectOptimalRoute(peerNodeId)) {
        throw new Error('连接已断开')
      }
      return result
    },
    onStreamPacket(peerNodeId, channelId, data) {
      if (!data || typeof data !== 'object') return
      const browser = browserSubscribers.get(peerNodeId)?.get(channelId)
      if (!browser) return
      const packet = data as {
        kind: string
        sessionId: string
        data: string
        seq: number
        fgPgid: number
      }
      if (packet.kind === 'pty') {
        if (
          typeof packet.sessionId === 'string' &&
          typeof packet.data === 'string' &&
          Number.isSafeInteger(packet.seq) &&
          Number.isInteger(packet.fgPgid)
        ) {
          browser.sendPtyData(
            hostKey(peerNodeId, packet.sessionId),
            packet.seq,
            packet.fgPgid,
            Buffer.from(packet.data, 'base64')
          )
        }
        return
      }
      const event = data as ServerEvent
      if (['hub', 'node', 'settings'].includes(event.kind)) {
        browser.sendEvent({ kind: 'node', payload: { type: 'node.changed', host: peerNodeId, topic: 'settings' } })
        return
      }
      if (event.kind === 'quota') {
        if (!event.payload || event.payload.type !== 'quota.updated' || !event.payload.snapshot) return
        browser.sendEvent({
          kind: 'quota',
          payload: { ...event.payload, hostId: peerNodeId }
        })
        return
      }
      if (event.kind === 'queue') {
        if (
          !event.payload ||
          event.payload.type !== 'queue.updated' ||
          typeof event.payload.sessionId !== 'string' ||
          !event.payload.sessionId ||
          !event.payload.queue
        ) {
          return
        }
        const qualify = (id: string) => (resourceHost(id) ? id : hostKey(peerNodeId, id))
        browser.sendEvent({
          kind: 'queue',
          payload: {
            ...event.payload,
            sessionId: qualify(event.payload.sessionId)
          }
        })
        return
      }
      if (event.kind === 'session') {
        const fact = event.payload
        if (!fact || typeof fact.type !== 'string') return
        const qualify = (id: string) => (resourceHost(id) ? id : hostKey(peerNodeId, id))
        if ('session' in fact) {
          const s = fact.session
          if (!s || typeof s.sessionId !== 'string' || !s.sessionId || typeof s.workspaceId !== 'string' || !s.workspaceId) {
            return
          }
          const qualifiedSession: import('@harbor/contracts').SessionRecord = {
            ...s,
            sessionId: qualify(s.sessionId),
            workspaceId: qualify(s.workspaceId),
            ...(typeof s.botId === 'string' && s.botId ? { botId: qualify(s.botId) } : {}),
            ...(typeof s.createdBySessionId === 'string' && s.createdBySessionId
              ? { createdBySessionId: qualify(s.createdBySessionId) }
              : {}),
            ...(typeof s.createdByBotId === 'string' && s.createdByBotId
              ? { createdByBotId: qualify(s.createdByBotId) }
              : {}),
            ...(typeof s.sideOfSessionId === 'string' && s.sideOfSessionId
              ? { sideOfSessionId: qualify(s.sideOfSessionId) }
              : {}),
            ...(s.execution && typeof s.execution.sessionId === 'string'
              ? { execution: { ...s.execution, sessionId: qualify(s.execution.sessionId) } }
              : {})
          }
          browser.sendEvent({
            kind: 'session',
            payload: { ...fact, session: qualifiedSession }
          })
          return
        }
        if (
          (fact.type === 'session.exited' || fact.type === 'session.removed') &&
          typeof fact.sessionId === 'string' &&
          fact.sessionId
        ) {
          browser.sendEvent({
            kind: 'session',
            payload: { ...fact, sessionId: qualify(fact.sessionId) }
          })
        }
        return
      }
      if (event.kind !== 'agent' && event.kind !== 'agent.historyGap' && event.kind !== 'terminal') return
      if (!event.payload || typeof event.payload.sessionId !== 'string' || !event.payload.sessionId) return
      const sessionId = hostKey(peerNodeId, event.payload.sessionId)
      if (event.kind === 'agent') {
        if (typeof event.payload.workspaceId !== 'string' || !event.payload.event) return
        browser.sendEvent({
          kind: 'agent',
          payload: {
            ...event.payload,
            sessionId,
            workspaceId: hostKey(peerNodeId, event.payload.workspaceId)
          }
        })
      } else if (event.kind === 'terminal') {
        browser.sendEvent({ kind: 'terminal', payload: { ...event.payload, sessionId } })
      } else {
        browser.sendEvent({ kind: 'agent.historyGap', payload: { ...event.payload, sessionId } })
      }
    },
    onReleaseChannel(peerNodeId, channelId) {
      closeInboundWorkbenchChannels(peerNodeId, channelId)
    }
  })

  let directRevision = 0
  let browserE2ee: ReturnType<typeof createBrowserE2eeManager> | undefined

  function getBrowserE2ee(): ReturnType<typeof createBrowserE2eeManager> | undefined {
    if (browserE2ee) return browserE2ee
    const bridge = options.getBrowserBridge?.()
    if (!options.devices || !bridge || !options.authz) return undefined
    browserE2ee = createBrowserE2eeManager({
      workbenchEnabled: () => !!state.allowOfficial && accessAllowed('device') &&
        connectors.get(OFFICIAL_HUB_ID)?.url === OFFICIAL_HUB_URL,
      directFactory: async events => (await import('./direct-host.js')).hostDirect(events),
      allowDirect: hubId => hubId === OFFICIAL_HUB_ID && state.directEnabled === true && directAllowed(),
      allowPublicStun,
      identity: ensureIdentity(),
      devices: options.devices,
      bridge,
      authz: options.authz,
      securityAudit: options.securityAudit,
      getLocalName: deviceName,
      getHubName: getHubDisplayName,
      compatSteps: COMPAT_STEPS,
      getRelayNegotiation: (hubId) => connectors.get(hubId)?.getNegotiation(),
      getCanonicalHubKey: (hubId) => canonicalHubKeyForHub(hubId),
      now,
      verifyAndBindInvite({ inviteId, hubId, deviceId, transcriptHash, inviteProof }) {
        sweepExpiredTickets()
        const inv = invites.get(inviteId)
        if (!inv || inv.consumed || inv.expiresAtMs <= now()) return false
        // Strictly reject 'node' invite tickets on the browser 'device' handshake endpoint!
        if (inv.kind !== 'device') return false
        if (!inviteMatchesHub(inv, hubId)) return false
        if (inv.boundPeerId && inv.boundPeerId !== deviceId) return false
        if (!verifyInviteProof(inviteProof, inv.oneTimeSecret, transcriptHash)) return false
        inv.boundPeerId = deviceId
        return true
      },
      consumeInvite(inviteId) {
        const inv = invites.get(inviteId)
        if (inv) inv.consumed = true
        invites.delete(inviteId)
        if (autoLanInvite?.inviteId === inviteId) autoLanInvite = undefined
        if (autoOfficialInvite?.inviteId === inviteId) autoOfficialInvite = undefined
        syncAllHubPolicies()
      },
      sendRelay(hubId, toId, channelId, payload) {
        return connectors.get(hubId)?.sendRelay(toId, channelId, payload) ?? false
      },
      onQueueSasApproval(pending) {
        if (!accessAllowed(pending.kind)) return pending.deny()
        pendingSas.set(pending.requestId, pending)
        emitHubChanged()
      },
      onAuthPolicyChanged() {
        syncAllHubPolicies()
        emitHubChanged()
      }
    })
    return browserE2ee
  }

  function tryDialPairedPeersOnHub(hubId: string): void {
    if (!accessAllowed('node')) return
    const conn = connectors.get(hubId)
    if (!conn || !conn.isOnline()) return
    const myId = ensureIdentity().nodeId
    const visibleOnHub = new Set((directoriesByHub.get(hubId) ?? []).map((e) => e.nodeId))

    for (const p of state.peers) {
      if (!isTrustedPeerRecord(p) || p.nodeId === myId || options.securityAudit?.isPeerRevoked(p.nodeId)) continue
      const existing = routesByPeer.get(p.nodeId)?.get(hubId)
      // A registered link may still be waiting for its encrypted permission hello.
      // Closing removes it synchronously. Redialling now could replace an in-flight call.
      if (existing) continue
      const dialKey = `${hubId}:${p.nodeId}`
      if (dialingPeerHub.has(dialKey)) continue
      if (!visibleOnHub.has(p.nodeId)) continue
      // Deterministic tie-breaker when both see each other simultaneously
      if (myId > p.nodeId) continue

      dialingPeerHub.add(dialKey)
      void peerHandshakes
        .initiatePeerChannel({
          hubId,
          targetNodeId: p.nodeId,
          localName: deviceName(),
          timeoutMs: 5000
        })
        .catch(() => {})
        .finally(() => {
          dialingPeerHub.delete(dialKey)
        })
    }
  }

  function attachHubConnector(config: {
    readonly hubId: string
    readonly name: string
    readonly url: string
    readonly secret?: string
    readonly visibility: HubVisibility
    readonly isLan: boolean
    readonly tlsCa?: string | Buffer
  }): HubConnectorHandle {
    const prev = connectors.get(config.hubId)
    if (prev) prev.close()

    const connector = createHubConnector({
      hubId: config.hubId,
      name: config.name,
      url: config.url,
      secret: config.secret,
      isLan: config.isLan,
      ...(config.tlsCa ? { tlsCa: config.tlsCa } : {}),
      identity: ensureIdentity(),
      getPolicy: () => {
        const latestVisibility: HubVisibility =
          config.hubId === OFFICIAL_HUB_ID
            ? 'paired_only'
            : config.hubId === 'lan'
              ? state.discovery
                ? 'discoverable'
                : 'paired_only'
              : (state.upstreams ?? []).find((u) => u.hubId === config.hubId)?.visibility ?? config.visibility
        return {
          name: publicSafeDisplayName(config.hubId),
          visibility: accessAllowed('node') ? latestVisibility : 'paired_only',
          allowedClients: buildAllowedClients(config.hubId),
          activeInvites: buildActiveInvitesForHub(config.hubId)
        }
      },
      callbacks: {
        onStatusChange(hubId, online, lastErr, nextLinkState) {
          if (nextLinkState) {
            hubLinkStates.set(hubId, nextLinkState)
          } else {
            hubLinkStates.set(hubId, online ? 'connected' : 'reconnecting')
          }
          if (lastErr) {
            hubLastErrors.set(hubId, lastErr)
          } else if (online) {
            hubLastErrors.delete(hubId)
          }
          if (hubId === 'lan') {
            lanLinkState = nextLinkState ?? (online ? 'connected' : embeddedLanHub ? 'reconnecting' : 'disabled')
            lanLastError = online ? undefined : lastErr ?? lanLastError
          }
          if (!online) {
            directoriesByHub.delete(hubId)
            peerHandshakes.dropHub(hubId)
            getBrowserE2ee()?.disconnectHub(hubId, 1001, false, true)
          } else {
            tryDialPairedPeersOnHub(hubId)
          }
          options.changed()
          emitHubChanged()
        },
        onRttUpdate(hubId) {
          // Re-evaluate multipath route preferences when RTT updates
          let switched = false
          for (const p of state.peers) {
            const before = selectedHubByPeer.get(p.nodeId)
            selectOptimalRoute(p.nodeId)
            if (selectedHubByPeer.get(p.nodeId) !== before) switched = true
          }
          if (switched) options.changed()
          emitHubChanged()
          void hubId
        },
        onDirectory(hubId, entries) {
          // This connector only requests full directories. A restarted peer may
          // disappear without a channel close, leaving a stale "ready" route
          // that prevents the designated dialer from reconnecting.
          const previous = directoriesByHub.get(hubId) ?? []
          const visible = new Set(entries.map(entry => entry.nodeId))
          directoriesByHub.set(hubId, entries)
          for (const { nodeId } of previous) {
            if (!visible.has(nodeId) && routesByPeer.get(nodeId)?.has(hubId)) {
              peerHandshakes.handlePeerOffline(hubId, nodeId)
            }
          }
          tryDialPairedPeersOnHub(hubId)
          options.changed()
          emitHubChanged()
        },
        onRelay(hubId, fromId, channelId, payload) {
          const isDeviceInit = payload.kind === 'e2ee.init' && payload.initiatorKind === 'device'
          if (payload.kind === 'e2ee.init' && !accessAllowed(isDeviceInit ? 'device' : 'node')) return
          const bMgr = accessAllowed('device') ? getBrowserE2ee() : undefined
          if (isDeviceInit && bMgr) {
            bMgr.handleRelay(hubId, fromId, channelId, payload)
            return
          }
          if (bMgr && bMgr.handleRelay(hubId, fromId, channelId, payload)) {
            return
          }
          if (accessAllowed('node')) peerHandshakes.handleRelay(hubId, fromId, channelId, payload)
        },
        onPeerOffline(hubId, targetId, channelId) {
          peerHandshakes.handlePeerOffline(hubId, targetId, channelId)
          getBrowserE2ee()?.handleClientOffline(hubId, targetId, channelId)
        }
      }
    })

    connectors.set(config.hubId, connector)
    return connector
  }

  function issueInviteInternal(
    hubId?: string,
    preferredHost?: string,
    kind: 'device' | 'node' = 'device'
  ): Result<HubInviteResult> {
    sweepExpiredTickets()
    const id = ensureIdentity()
    if (!accessAllowed(kind)) return err(createHarborError('CONFLICT', '该类型的接入已关闭'))
    const targetHubId = !hubId || hubId === 'local' ? 'lan' : hubId
    const time = now()
    const cKey = canonicalHubKeyForHub(targetHubId)

    if (targetHubId === 'lan') {
      if (!embeddedLanHub) {
        return err(createHarborError('CONFLICT', '请先开启「允许局域网设备连入本机」'))
      }
      const requested = preferredHost ?? state.inviteHosts?.[kind]
      if (requested && !inviteInterfaces().some(i => i.address === requested)) {
        return err(createHarborError('INVALID_ARGUMENT', '所选 IP 已不可用，请重新选择'))
      }
      if (!requested && state.lanBindHosts && !inviteInterfaces().some(i => i.address === embeddedLanBindHost)) {
        return err(createHarborError('INVALID_ARGUMENT', '所选 IP 已不可用，请重新选择'))
      }
      const chosenHost = requested ?? (embeddedLanBindHost !== '0.0.0.0'
        ? embeddedLanBindHost : listLanHosts()[0] ?? '127.0.0.1')
      if (kind === 'device' && autoLanInvite) {
        invites.delete(autoLanInvite.inviteId)
        autoLanInvite = undefined
      }
      const inviteId = `inv_${randomHex(12)}`
      const oneTimeSecret = randomHex(32)
      const expiresAtMs = time + INVITE_TTL_MS
      const httpProto = embeddedLanTlsActive ? 'https' : 'http'
      const wsProto = embeddedLanTlsActive ? 'wss' : 'ws'
      const baseUrl = `${httpProto}://${chosenHost}:${embeddedLanHub.port}`
      const wsUrl = `${wsProto}://${chosenHost}:${embeddedLanHub.port}/ws`
      // Never embed &hs=<lanSecret> in browser QR/device pairing URLs!
      // Only include hubSecret for node-to-node pairing links where the peer daemon needs LAN admission.
      const url = buildPairUrl({
        baseUrl,
        nodeId: id.nodeId,
        inviteId,
        oneTimeSecret,
        hubWsUrl: wsUrl,
        ...(kind === 'node' ? { hubSecret: secrets.lanSecret } : {})
      })
      const ticket: InviteTicket = {
        inviteId,
        kind,
        hubId: 'lan',
        canonicalHubKey: cKey,
        hubName: '本机局域网',
        oneTimeSecret,
        url,
        expiresAtMs
      }
      registerInviteTicket(ticket)
      if (kind === 'device') autoLanInvite = ticket
      syncAllHubPolicies()
      return ok({
        inviteId,
        kind,
        hubId: 'lan',
        canonicalHubKey: cKey,
        hubName: '本机局域网',
        url,
        expiresAtMs,
        ttlMs: INVITE_TTL_MS,
        serverTimeMs: time
      })
    }

    if (targetHubId === OFFICIAL_HUB_ID) {
      const conn = connectors.get(OFFICIAL_HUB_ID)
      if (!state.allowOfficial || !conn || !conn.isOnline()) {
        return err(createHarborError('UNAVAILABLE', '请先开启并连接官方云端中继 (relay.itharbors.com)'))
      }
      if (kind === 'device' && autoOfficialInvite) {
        invites.delete(autoOfficialInvite.inviteId)
        autoOfficialInvite = undefined
      }
      const officialEndpoints = resolveOfficialEndpoints()
      const isolated = kind === 'device' && officialEndpoints.wsUrl === OFFICIAL_HUB_URL
      const pairWeb = isolated ? {} : resolvePairWebBase()
      const pairWebWarning = pairWeb.url ? undefined : pairWeb.invalidError
      const inviteId = `inv_${randomHex(12)}`
      const oneTimeSecret = randomHex(32)
      const expiresAtMs = time + INVITE_TTL_MS
      const url = buildPairUrl({
        baseUrl: isolated ? officialBrowserOrigin(id.nodeId) : pairWeb.url ?? officialEndpoints.webUrl,
        nodeId: id.nodeId,
        inviteId,
        oneTimeSecret,
        ...(isolated ? {} : { hubWsUrl: officialEndpoints.wsUrl })
      })
      const ticket: InviteTicket = {
        inviteId,
        kind,
        hubId: OFFICIAL_HUB_ID,
        canonicalHubKey: cKey,
        hubName: OFFICIAL_HUB_NAME,
        oneTimeSecret,
        url,
        expiresAtMs
      }
      registerInviteTicket(ticket)
      if (kind === 'device') autoOfficialInvite = ticket
      syncAllHubPolicies()
      return ok({
        inviteId,
        kind,
        hubId: OFFICIAL_HUB_ID,
        canonicalHubKey: cKey,
        hubName: OFFICIAL_HUB_NAME,
        url,
        expiresAtMs,
        ttlMs: INVITE_TTL_MS,
        serverTimeMs: time,
        ...(pairWebWarning ? { pairWebWarning } : {})
      })
    }

    const upstream = (state.upstreams ?? []).find((u) => u.hubId === targetHubId)
    if (!upstream) {
      return err(createHarborError('NOT_FOUND', `未找到 Hub: ${targetHubId}`))
    }
    const conn = connectors.get(upstream.hubId)
    if (!conn || !conn.isOnline()) {
      return err(createHarborError('UNAVAILABLE', `Hub「${upstream.name}」当前未连接`))
    }
    const norm = normalizeWsUrl(upstream.url)
    if (!norm.ok) return norm

    const pairWeb = resolvePairWebBase()
    const pairWebWarning = pairWeb.url ? undefined : pairWeb.invalidError
    const inviteId = `inv_${randomHex(12)}`
    const oneTimeSecret = randomHex(32)
    const expiresAtMs = time + INVITE_TTL_MS
    const url = buildPairUrl({
      baseUrl: pairWeb.url ?? norm.value.httpOrigin,
      nodeId: id.nodeId,
      inviteId,
      oneTimeSecret,
      hubWsUrl: norm.value.wsUrl
    })
    const ticket: InviteTicket = {
      inviteId,
      kind,
      hubId: upstream.hubId,
      canonicalHubKey: cKey,
      hubName: upstream.name,
      oneTimeSecret,
      url,
      expiresAtMs
    }
    registerInviteTicket(ticket)
    syncAllHubPolicies()
    return ok({
      inviteId,
      kind,
      hubId: upstream.hubId,
      canonicalHubKey: cKey,
      hubName: upstream.name,
      url,
      expiresAtMs,
      ttlMs: INVITE_TTL_MS,
      serverTimeMs: time,
      ...(pairWebWarning ? { pairWebWarning } : {})
    })
  }

  async function startEmbeddedLanHub(): Promise<void> {
    if (embeddedLanHub) return
    ensureIdentity()
    lanLinkState = 'starting'
    lanLastError = undefined
    if (!secrets.lanSecret || secrets.lanSecret.length < HUB_SECRET_MIN_LENGTH) {
      secrets = {
        version: 1,
        lanSecret: randomHex(32),
        upstreamSecrets: { ...secrets.upstreamSecrets }
      }
    }
    const selected = state.lanBindHosts
    const candidates = listLanHosts()
    if (selected && (!selected.length || selected.some(host => !candidates.includes(host)))) {
      lanLinkState = 'config_invalid'
      lanLastError = '所选局域网地址已不可用，请重新选择'
      throw new Error(lanLastError)
    }
    const bindHost = isLanLoopback ? '127.0.0.1' : selected?.[0] ?? '0.0.0.0'
    const additionalHosts = isLanLoopback ? [] : selected?.slice(1)
    const staticDir = resolveProductionFrontendDist(options.frontendDistDir)
    const desiredPort = isLanLoopback ? (state.port || 0) : (state.port || 8787)
    const tlsCertPath = options.lanTlsCertPath ?? process.env.HARBOR_LAN_TLS_CERT
    const tlsKeyPath = options.lanTlsKeyPath ?? process.env.HARBOR_LAN_TLS_KEY

    let tls: { readonly cert: Buffer; readonly key: Buffer } | undefined
    try {
      tls = loadValidatedLanTls(tlsCertPath, tlsKeyPath)
    } catch (error) {
      lanLinkState = 'failed'
      lanLastError = error instanceof Error ? error.message : String(error)
      emitHubChanged()
      throw error
    }

    let hub: HubServerHandle
    try {
      hub = await createHubServer({
        host: bindHost, additionalHosts,
        port: desiredPort,
        secret: secrets.lanSecret,
        staticDir,
        ...(tls ? { tls } : {})
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || desiredPort === 0) {
        lanLinkState = 'failed'
        lanLastError = error instanceof Error ? error.message : String(error)
        emitHubChanged()
        throw error
      }
      try {
        hub = await createHubServer({
          host: bindHost, additionalHosts,
          port: 0,
          secret: secrets.lanSecret,
          staticDir,
          ...(tls ? { tls } : {})
        })
      } catch (retryError) {
        lanLinkState = 'failed'
        lanLastError = retryError instanceof Error ? retryError.message : String(retryError)
        emitHubChanged()
        throw retryError
      }
    }

    embeddedLanHub = hub
    embeddedLanBindHost = bindHost
    embeddedLanTlsActive = Boolean(tls)
    state.port = hub.port
    state.enabled = true
    state.allowLan = true
    restoreError = undefined

    const selfConnectHost = bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost
    const selfWsScheme = tls ? 'wss' : 'ws'
    const lanConn = attachHubConnector({
      hubId: 'lan',
      name: '本机局域网',
      url: `${selfWsScheme}://${selfConnectHost}:${hub.port}/ws`,
      secret: secrets.lanSecret,
      visibility: state.discovery ? 'discoverable' : 'paired_only',
      isLan: true,
      ...(tls ? { tlsCa: tls.cert } : {})
    })
    const selfConnected = await lanConn.waitUntilConnected(3000)
    if (!selfConnected) {
      const failMsg = lanConn.getLastError() || 'Embedded LAN Hub failed self-connect'
      connectors.delete('lan')
      lanConn.close()
      embeddedLanHub = null
      embeddedLanTlsActive = false
      state.allowLan = false
      state.enabled = Boolean(state.allowOfficial) || (state.upstreams ?? []).some((u) => u.enabled)
      lanLinkState = 'failed'
      lanLastError = failMsg
      await hub.close(1001).catch(() => {})
      emitHubChanged()
      throw new Error(failMsg)
    }

    lanLinkState = 'connected'
    lanLastError = undefined
    if (!autoLanInvite || autoLanInvite.expiresAtMs <= now()) {
      issueInviteInternal('lan')
    }
    ensureSweepTimer()
    saveState()
  }

  async function stopEmbeddedLanHub(): Promise<{ readonly saveError?: string }> {
    options.securityAudit?.markSwitchDisabled('allowLan')
    const oldHub = embeddedLanHub
    embeddedLanHub = null
    embeddedLanTlsActive = false
    lanLinkState = 'disabled'
    lanLastError = undefined
    hubLinkStates.delete('lan')
    hubLastErrors.delete('lan')
    autoLanInvite = undefined
    for (const [id, inv] of [...invites]) {
      if (inv.hubId === 'lan') invites.delete(id)
    }
    for (const [id, req] of [...pendingSas]) {
      if (req.hubId === 'lan') pendingSas.delete(id)
    }
    getBrowserE2ee()?.disconnectHub('lan', 4004, true)
    peerHandshakes.dropHub('lan')
    const lanConn = connectors.get('lan')
    if (lanConn) {
      connectors.delete('lan')
      lanConn.close()
    }
    directoriesByHub.delete('lan')
    if (oldHub) {
      await oldHub.close(4004)
    }
    state.allowLan = false
    state.enabled = Boolean(state.allowOfficial) || (state.upstreams ?? []).some((u) => u.enabled)
    const saved = trySaveState()
    if (!saved.ok) {
      options.changed()
      emitHubChanged()
      return { saveError: saved.error }
    }
    return {}
  }

  function startEnabledUpstreams(): void {
    ensureIdentity()
    ensureSweepTimer()
    const desiredIds = new Set<string>(embeddedLanHub ? ['lan'] : [])
    if (state.allowOfficial) {
      desiredIds.add(OFFICIAL_HUB_ID)
      const officialEndpoints = resolveOfficialEndpoints()
      const existingOfficial = connectors.get(OFFICIAL_HUB_ID)
      if (!existingOfficial || existingOfficial.url !== officialEndpoints.wsUrl) {
        attachHubConnector({
          hubId: OFFICIAL_HUB_ID,
          name: OFFICIAL_HUB_NAME,
          url: officialEndpoints.wsUrl,
          visibility: 'paired_only',
          isLan: false
        })
      }
    } else {
      autoOfficialInvite = undefined
    }
    for (const upstream of state.upstreams ?? []) {
      if (!upstream.enabled) continue
      const norm = normalizeWsUrl(upstream.url)
      if (!norm.ok) continue
      const resolvedSecret = getUpstreamSecret(upstream)
      // Fail-safe: NEVER silently downgrade a private upstream to public mode if its secret is missing!
      if (upstream.requiresSecret && !resolvedSecret) {
        hubLinkStates.set(upstream.hubId, 'config_invalid')
        hubLastErrors.set(upstream.hubId, '缺少该私有 Hub 的准入密钥（请检查 data/nodes/secrets.json 或重新录入密钥）')
        continue
      }
      desiredIds.add(upstream.hubId)
      const existing = connectors.get(upstream.hubId)
      if (existing && existing.url === norm.value.wsUrl) continue
      attachHubConnector({
        hubId: upstream.hubId,
        name: upstream.name,
        url: norm.value.wsUrl,
        ...(resolvedSecret ? { secret: resolvedSecret } : {}),
        visibility: resolvedSecret ? upstream.visibility : 'paired_only',
        isLan: false
      })
    }
    for (const [hubId, conn] of [...connectors]) {
      if (!desiredIds.has(hubId)) {
        connectors.delete(hubId)
        directoriesByHub.delete(hubId)
        peerHandshakes.dropHub(hubId)
        getBrowserE2ee()?.disconnectHub(hubId, 1001, false)
        conn.close()
      }
    }
    state.enabled =
      Boolean(embeddedLanHub) ||
      Boolean(state.allowOfficial) ||
      (state.upstreams ?? []).some((u) => u.enabled)
  }

  function ensureSweepTimer(): void {
    if (sweepTimer) return
    let interfaces = JSON.stringify(listLanInterfaces())
    sweepTimer = setInterval(() => {
      if (closed) return
      const available = inviteInterfaces()
      const next = JSON.stringify(listLanInterfaces())
      if (next !== interfaces) {
        interfaces = next
        for (const kind of ['node', 'device'] as const) {
          const selected = state.inviteHosts?.[kind]
          if (!selected || !available.some(i => i.address === selected)) invalidateLanInvites(kind)
        }
        emitHubChanged()
        options.changed()
      }
      sweepExpiredTickets()
      for (const hubId of connectors.keys()) {
        tryDialPairedPeersOnHub(hubId)
      }
    }, 2000)
    sweepTimer.unref()
  }

  function buildDiscoverableHosts(): NodeDiscoverableHost[] {
    const myId = ensureIdentity().nodeId
    const pairedSet = new Set(state.peers.map((p) => p.nodeId))
    const seen = new Map<string, NodeDiscoverableHost>()
    for (const [hubId, entries] of directoriesByHub) {
      const hubName = getHubDisplayName(hubId)
      for (const entry of entries) {
        if (entry.nodeId === myId || pairedSet.has(entry.nodeId) || seen.has(entry.nodeId)) continue
        seen.set(entry.nodeId, {
          nodeId: entry.nodeId,
          publicKey: entry.publicKey,
          ...(entry.name ? { name: entry.name } : {}),
          hubId,
          hubName
        })
      }
    }
    return [...seen.values()]
  }

  function resolvePeerLinkState(peerRec: StoredPeer, optimal: PeerRouteLink | undefined): PeerLinkState {
    if (unavailable) return 'unknown'
    if (peerRec.paused) return 'paused'
    for (const req of pendingSas.values()) {
      if (req.kind === 'node' && req.peerId === peerRec.nodeId) return 'pending_sas'
    }
    if (optimal) return 'connected'
    for (const key of dialingPeerHub) {
      if (key.endsWith(`:${peerRec.nodeId}`)) return 'handshaking'
    }
    if (peerAuthErrors.has(peerRec.nodeId)) return 'auth_failed'
    return 'offline'
  }

  function resolveNodeLinkState(): HubLinkState {
    if (unavailable) return 'unknown'
    if (embeddedLanHub && lanLinkState === 'connected') return 'connected'
    const allStates = [...connectors.values()].map((c) => c.getLinkState())
    if (allStates.includes('connected')) return 'connected'
    if (lanLinkState === 'failed') return 'failed'
    if (allStates.includes('config_invalid')) return 'config_invalid'
    if (allStates.includes('auth_failed')) return 'auth_failed'
    if (allStates.includes('reconnecting') || lanLinkState === 'reconnecting') return 'reconnecting'
    if (allStates.includes('authenticating')) return 'authenticating'
    if (allStates.includes('connecting')) return 'connecting'
    if (lanLinkState === 'starting') return 'starting'
    return 'disabled'
  }

  function buildNodeStatus(): NodeStatus {
    const id = ensureIdentity()
    const persistence = persistenceDegradedMeta()
    if (unavailable) {
      return {
        pairingVersion: 3,
        name: deviceName(),
        publicKey: id.publicKey,
        enabled: false,
        linkState: 'unknown',
        lastError: restoreError || '节点配置不可用，请检查 data/nodes/state.json',
        ...persistence,
        nodeId: id.nodeId,
        discovery: false,
        port: 0,
        hosts: listLanHosts(),
        nearby: [],
        discoverable: [],
        peers: []
      }
    }
    const discoverable = buildDiscoverableHosts()
    const hasActiveHub = Boolean(embeddedLanHub) || [...connectors.values()].some((c) => c.isOnline())
    const outgoingPairings: NodeOutgoingPairing[] = peerHandshakes.getOutgoingPairings().map((item) => ({
      targetNodeId: item.targetNodeId,
      hubId: item.hubId,
      hubName: getHubDisplayName(item.hubId),
      sasCode: item.sasCode,
      state: item.state,
      ...(item.expiresAtMs !== undefined ? { expiresAtMs: item.expiresAtMs } : {})
    }))
    return {
      pairingVersion: 3,
      defaultHost: state.defaultHost,
      name: deviceName(),
      publicKey: id.publicKey,
      enabled: state.enabled || hasActiveHub,
      linkState: resolveNodeLinkState(),
      ...(lanLastError ? { lastError: lanLastError } : {}),
      ...persistence,
      nodeId: id.nodeId,
      discovery: state.discovery,
      port: embeddedLanHub?.port ?? state.port,
      ...(options.taskSyncMode ? { taskSyncMode: options.taskSyncMode() } : {}),
      ...(options.getLocalTaskCount ? { localTaskCount: options.getLocalTaskCount() } : {}),
      hosts: listLanHosts(),
      nearby: discoverable.map((d) => ({
        nodeId: d.nodeId,
        host: '127.0.0.1',
        port: embeddedLanHub?.port ?? state.port
      })),
      discoverable,
      ...(outgoingPairings.length > 0 ? { outgoingPairings } : {}),
      peers: state.peers.map((peerRec) => {
        const { nodeId, publicKey, name, alias, paused } = peerRec
        const trusted = isTrustedPeerRecord(peerRec)
        const optimal = selectOptimalRoute(nodeId)
        const candidates = onlineCandidateRoutes(nodeId)
        const activeConn = optimal ? connectors.get(optimal.hubId) : undefined
        const activeHubName = optimal ? getHubDisplayName(optimal.hubId) : undefined
        const linkState = resolvePeerLinkState(peerRec, optimal)
        const peerError = peerAuthErrors.get(nodeId)
        return {
          nodeId,
          ...(publicKey ? { publicKey } : {}),
          name,
          alias,
          paused: Boolean(paused),
          allowWorkbench: trusted,
          // Keep workbench authorization config separate from online linkState so
          // frontend retainedOffline() preserves offline peer context cleanly.
          workbench: optimal ? optimal.workbench === true : (lastPeerWorkbench.get(nodeId) ?? trusted),
          syncTasks: allowsTaskSync(peerRec),
          peerSyncTasks: optimal?.syncTasks === true,
          ...(clockDrifts.get(nodeId) ? { syncClockDriftMs: clockDrifts.get(nodeId) } : {}),
          supportsControl: optimal ? optimal.supportsControl : true,
          online: Boolean(optimal),
          linkState,
          ...(peerError ? { lastError: peerError } : {}),
          ...(optimal ? { activeHubId: optimal.hubId } : {}),
          ...(activeHubName ? { activeHubName } : {}),
          ...(activeConn?.getRttMs() !== undefined ? { rttMs: activeConn.getRttMs() } : {}),
          ...(candidates.length > 0 ? { candidateHubCount: candidates.length } : {}),
          ...(activeHubName
            ? {
                address:
                  optimal?.hubId === 'lan' && embeddedLanHub
                    ? `${embeddedLanBindHost === '0.0.0.0' ? listLanHosts()[0] ?? '127.0.0.1' : embeddedLanBindHost}:${embeddedLanHub.port}`
                    : activeHubName
              }
            : {})
        }
      })
    }
  }

  function buildHubStatus(): HubStatus {
    sweepExpiredTickets()
    const id = ensureIdentity()
    const persistence = persistenceDegradedMeta()
    const officialEndpoints = resolveOfficialEndpoints()
    const officialWebUrl = officialEndpoints.wsUrl === OFFICIAL_HUB_URL
      ? officialBrowserOrigin(id.nodeId)
      : officialEndpoints.webUrl

    if (unavailable) {
      return {
        nodeId: id.nodeId,
        publicKey: id.publicKey,
        name: deviceName(),
        serverTimeMs: now(),
        allowLan: false,
        lanLinkState: 'unknown',
        lanLastError: restoreError || '节点配置不可用，请检查 data/nodes/state.json',
        lanUrls: [],
        allowOfficial: false,
        officialUrl: officialEndpoints.wsUrl,
        officialWebUrl,
        officialOnline: false,
        officialLinkState: 'unknown',
        restoreError: restoreError || '节点配置不可用，请检查 data/nodes/state.json',
        ...persistence,
        upstreams: [],
        pending: [],
        devices: options.devices?.listHubDevices() ?? []
      }
    }

    const lanHosts = listLanHosts()
    const lanPort = embeddedLanHub?.port
    const lanScheme = embeddedLanTlsActive ? 'https' : 'http'
    const lanWsScheme = embeddedLanTlsActive ? 'wss' : 'ws'
    const lanUrls =
      embeddedLanHub && lanPort
        ? (embeddedLanBindHost !== '0.0.0.0' ? inviteInterfaces().map(i => i.address) : lanHosts).map(
            (h) => `${lanScheme}://${h}:${lanPort}`
          )
        : []
    const primaryHost = embeddedLanBindHost !== '0.0.0.0' ? embeddedLanBindHost : lanHosts[0] ?? '127.0.0.1'

    const time = now()
    if (embeddedLanHub && (!autoLanInvite || autoLanInvite.expiresAtMs <= time)) {
      issueInviteInternal('lan')
    }

    const officialConn = connectors.get(OFFICIAL_HUB_ID)
    const officialOnline = Boolean(state.allowOfficial && officialConn?.isOnline())
    if (officialOnline && (!autoOfficialInvite || autoOfficialInvite.expiresAtMs <= time)) {
      issueInviteInternal(OFFICIAL_HUB_ID)
    }
    const officialLinkState: HubLinkState = !state.allowOfficial
      ? 'disabled'
      : officialConn
        ? officialConn.getLinkState()
        : (hubLinkStates.get(OFFICIAL_HUB_ID) ?? 'connecting')

    const effectiveLanLinkState: HubLinkState = embeddedLanHub
      ? (connectors.get('lan')?.getLinkState() ?? lanLinkState)
      : lanLinkState === 'failed' || lanLinkState === 'starting' || lanLinkState === 'unknown' || lanLinkState === 'config_invalid'
        ? lanLinkState
        : 'disabled'

    const upstreams: HubUpstreamStatus[] = (state.upstreams ?? []).map((u) => {
      const conn = connectors.get(u.hubId)
      const resolvedSecret = getUpstreamSecret(u)
      const cKey = u.canonicalHubKey || canonicalHubKeyForHub(u.hubId)
      const upstreamLinkState: HubLinkState = !u.enabled
        ? 'disabled'
        : u.requiresSecret && !resolvedSecret
          ? 'config_invalid'
          : conn
            ? conn.getLinkState()
            : (hubLinkStates.get(u.hubId) ?? 'connecting')
      return {
        hubId: u.hubId,
        canonicalHubKey: cKey,
        name: u.name,
        url: u.url,
        isPublic: !resolvedSecret && !u.requiresSecret,
        enabled: u.enabled,
        visibility: resolvedSecret ? u.visibility : 'paired_only',
        online: Boolean(conn?.isOnline()),
        linkState: upstreamLinkState,
        ...(conn?.getRttMs() !== undefined ? { rttMs: conn.getRttMs() } : {}),
        ...(conn?.getLastError()
          ? { lastError: conn.getLastError() }
          : hubLastErrors.get(u.hubId)
            ? { lastError: hubLastErrors.get(u.hubId) }
            : {})
      }
    })

    const pending: HubPendingPairing[] = [...pendingSas.values()].map((item) => ({
      requestId: item.requestId,
      kind: item.kind,
      peerId: item.peerId,
      publicKey: item.publicKey,
      name: item.name,
      hubId: item.hubId,
      canonicalHubKey: item.canonicalHubKey ?? canonicalHubKeyForHub(item.hubId),
      hubName: getHubDisplayName(item.hubId),
      code: item.code,
      expiresAtMs: item.expiresAtMs
    }))

    // Redact lanSecret and usable pairing URLs (#pair=... / oneTimeSecret) from routine hub.status!
    // One-time pairing links are returned ONLY via explicit hub.manage { action: 'createInvite' }.
    const pairWeb = resolvePairWebBase()
    const pairWebUrlWarning = pairWeb.invalidError
    return {
      nodeId: id.nodeId,
      publicKey: id.publicKey,
      name: deviceName(),
      serverTimeMs: now(),
      allowLan: Boolean(embeddedLanHub),
      accessEnabled: state.accessEnabled ?? { node: state.enabled, device: state.enabled },
      inviteHosts: { ...state.inviteHosts },
      lanBindHosts: state.lanBindHosts ?? null,
      lanCandidates: listLanInterfaces().filter(i => lanHosts.includes(i.address)),
      lanInterfaces: inviteInterfaces(),
      lanLinkState: effectiveLanLinkState,
      ...(lanLastError ? { lanLastError } : {}),
      ...(lanPort ? { lanPort } : {}),
      lanUrls,
      ...(embeddedLanHub && lanPort ? { lanWsUrl: `${lanWsScheme}://${primaryHost}:${lanPort}/ws` } : {}),
      lanCanonicalHubKey: canonicalHubKeyForHub('lan'),
      hasLanSecret: Boolean(secrets.lanSecret),
      ...(embeddedLanHub && autoLanInvite ? { lanInviteExpiresAtMs: autoLanInvite.expiresAtMs } : {}),
      allowOfficial: Boolean(state.allowOfficial),
      ...(officialEndpoints.wsUrl === OFFICIAL_HUB_URL ? {
        directEnabled: !!state.directEnabled,
        publicStunEnabled: allowPublicStun()
      } : {}),
      officialUrl: officialEndpoints.wsUrl,
      officialCanonicalHubKey: canonicalHubKeyForHub(OFFICIAL_HUB_ID),
      officialWebUrl,
      officialOnline,
      officialLinkState,
      ...(officialConn?.getRttMs() !== undefined ? { officialRttMs: officialConn.getRttMs() } : {}),
      ...(state.allowOfficial && officialConn?.getLastError() ? { officialLastError: officialConn.getLastError() } : {}),
      ...(officialOnline && autoOfficialInvite
        ? {
            officialInviteExpiresAtMs: autoOfficialInvite.expiresAtMs
          }
        : {}),
      ...(pairWeb.url ? { pairWebBaseUrl: pairWeb.url } : {}),
      ...(pairWebUrlWarning ? { pairWebUrlWarning } : {}),
      ...(restoreError ? { restoreError } : {}),
      ...persistence,
      upstreams,
      pending,
      devices: options.devices?.listHubDevices() ?? []
    }
  }

  let changingAccess = false
  async function manageHub(rawParams: unknown, stillAuthorized: () => boolean = () => true): Promise<Result<HubStatus & { readonly invite?: HubInviteResult }>> {
    if (closed) return err(createHarborError('UNAVAILABLE', 'Daemon is stopping'))
    if (unavailable) {
      return err(
        createHarborError(
          'CONFLICT',
          restoreError || '节点配置不可用，已拒绝写入以防覆盖损坏的 state.json'
        )
      )
    }
    const parsed = HubManageParamsSchema.safeParse(rawParams)
    if (!parsed.success) {
      return err(createHarborError('INVALID_ARGUMENT', '无效的 hub.manage 参数'))
    }
    const input: HubManageParams = parsed.data

    const recordManagedAudit: typeof recordAudit = async (entry) => {
      const result = await recordAudit(entry)
      if (entry.actionClass === 'privilege_increase' && !stillAuthorized()) {
        throw new Error('Device authorization revoked')
      }
      return result
    }
    if (!stillAuthorized()) return err(createHarborError('UNAUTHORIZED', 'Device authorization revoked'))
    try {
      switch (input.action) {
        case 'setInviteHost': {
          if (input.host && !inviteInterfaces().some(i => i.address === input.host)) {
            return err(createHarborError('INVALID_ARGUMENT', '请选择有效的本机地址'))
          }
          const previous = state.inviteHosts
          state.inviteHosts = { ...previous, [input.kind]: input.host ?? undefined }
          try {
            saveState()
          } catch (error) {
            state.inviteHosts = previous
            throw error
          }
          invalidateLanInvites(input.kind)
          const result = buildHubStatus()
          emitHubChanged()
          return ok(result)
        }
        case 'setAccess': {
          if (changingAccess) return err(createHarborError('CONFLICT', '接入设置正在更新，请稍后重试'))
          changingAccess = true
          try {
            const { enabled, kind } = input
            const change = {
              category: 'hub' as const, action: 'hub.setAccess.' + kind,
              outcome: 'allowed' as const, subject: 'local:admin', target: 'switch:' + kind
            }
            if (enabled) {
              const audit = await recordManagedAudit({ ...change, actionClass: 'privilege_increase' })
              if (audit && !audit.ok) return err(createHarborError('UNAVAILABLE', '接入审计写入失败'))
            }
            const previous = state.accessEnabled
            state.accessEnabled = {
              ...(state.accessEnabled ?? { node: state.enabled, device: state.enabled }),
              [kind]: enabled
            }
            if (enabled) {
              try {
                if (!embeddedLanHub && !input.preserveLan) {
                  options.securityAudit?.clearSwitchDisabled('allowLan')
                  await startEmbeddedLanHub()
                } else saveState()
              } catch (error) {
                state.accessEnabled = previous
                if (!previous?.[kind]) disconnectKind(kind)
                throw error
              }
              syncAllHubPolicies()
              if (kind === 'node') for (const id of connectors.keys()) tryDialPairedPeersOnHub(id)
            } else {
              disconnectKind(kind)
              if (kind === 'device') stopDirect()
              const stopped = !input.preserveLan && !state.accessEnabled.node && !state.accessEnabled.device && embeddedLanHub
                ? await stopEmbeddedLanHub() : undefined
              const saved = stopped ? undefined : trySaveState()
              const failure = stopped?.saveError ?? (saved && !saved.ok ? saved.error : undefined)
              const audit = await recordManagedAudit({ ...change, actionClass: 'privilege_reduction' })
              options.changed()
              emitHubChanged()
              return ok(withAuditDegraded(buildHubStatus(), audit, failure))
            }
            options.changed()
            emitHubChanged()
            return ok(buildHubStatus())
          } finally {
            changingAccess = false
          }
        }
        case 'setLan': {
          if (changingAccess) return err(createHarborError('CONFLICT', '接入设置正在更新，请稍后重试'))
          changingAccess = true
          try {
            if (input.enabled) {
              const hosts = input.hosts ?? (input.host ? [input.host] : state.lanBindHosts)
              const candidates = listLanHosts()
              if ((input.host && input.hosts) || hosts?.some(host => !candidates.includes(host))) {
                return err(createHarborError('INVALID_ARGUMENT', '请选择有效的本机局域网地址'))
              }
              const auditRes = await recordManagedAudit({
                actionClass: 'privilege_increase',
                category: 'hub',
                action: 'hub.setLan.enable',
                outcome: 'allowed',
                subject: 'local:admin',
                target: 'switch:allowLan',
                meta: { host: hosts?.join(',') ?? 'auto' }
              })
              if (auditRes && !auditRes.ok) {
                return err(
                  createHarborError(
                    'UNAVAILABLE',
                    `安全审计写入失败，已拒绝开启局域网访问：${auditRes.error ?? 'audit write failed'}`
                  )
                )
              }
              const next = hosts && [...new Set(hosts)]
              if (input.hosts && !state.accessEnabled) {
                state.accessEnabled = { node: state.enabled, device: state.enabled }
              }
              if (next && JSON.stringify(next) !== JSON.stringify(state.lanBindHosts)) {
                // Persist the reduced scope while stopped. Never fall back to a wildcard on error.
                const stopped = await stopEmbeddedLanHub()
                if (stopped.saveError) throw new Error(stopped.saveError)
                state.lanBindHosts = next
                saveState()
                if (!stillAuthorized()) throw new Error('Device authorization revoked')
              }
              options.securityAudit?.clearSwitchDisabled('allowLan')
              try {
                await startEmbeddedLanHub()
              } catch (error) {
                if (embeddedLanHub) await stopEmbeddedLanHub()
                emitHubChanged()
                throw error
              }
              return ok(buildHubStatus())
            } else {
              const stopped = await stopEmbeddedLanHub()
              const auditRes = await recordManagedAudit({
                actionClass: 'privilege_reduction',
                category: 'hub',
                action: 'hub.setLan.disable',
                outcome: stopped.saveError ? 'degraded' : 'allowed',
                subject: 'local:admin',
                target: 'switch:allowLan',
                ...(stopped.saveError ? { reason: `state save failed: ${stopped.saveError}` } : {})
              })
              return ok(
                withAuditDegraded(
                  buildHubStatus(),
                  auditRes,
                  stopped.saveError ? `state persistence failed: ${stopped.saveError}` : undefined
                )
              )
            }
          } finally {
            changingAccess = false
          }
        }
        case 'setDirect': {
          const revision = ++directRevision
          if (input.enabled) {
            if (!directAllowed() || changingAccess) {
              return err(createHarborError('CONFLICT','Official relay required'))
            }
            const audit = await recordManagedAudit({
              actionClass: 'privilege_increase', category: 'hub',
              action: 'hub.direct.publicStun.enable',
              outcome: 'allowed', subject: 'local:admin', target: 'switch:directEnabled'
            })
            if (!directAllowed() || changingAccess || !stillAuthorized() || (audit && !audit.ok) || revision !== directRevision) {
              return err(createHarborError('UNAVAILABLE', 'Direct access unavailable'))
            }
          }
          try {
            if (input.enabled) {
              const nonce = randomHex(16)
              writePrivateJsonAtomic(consentPath, { nonce })
              state.directConsent = nonce
              state.directEnabled = true
            } else stopDirect()
            saveState()
          } catch {
            stopDirect()
            // Consent writes can fail independently. Persist the revocation in state.json too.
            if (!trySaveState().ok) emitHubChanged()
            return err(createHarborError('UNAVAILABLE', 'Direct access stopped. Save failed. Check settings before restarting.'))
          }
          if (input.enabled) browserE2ee?.updateDirect(true)
          return ok(buildHubStatus())
        }
        case 'setOfficial': {
          if (input.enabled) {
            const auditRes = await recordManagedAudit({
              actionClass: 'privilege_increase',
              category: 'hub',
              action: 'hub.setOfficial.enable',
              outcome: 'allowed',
              subject: 'local:admin',
              target: 'switch:allowOfficial'
            })
            if (auditRes && !auditRes.ok) {
              return err(
                createHarborError(
                  'UNAVAILABLE',
                  `安全审计写入失败，已拒绝开启官方云端中继：${auditRes.error ?? 'audit write failed'}`
                )
              )
            }
            options.securityAudit?.clearSwitchDisabled('allowOfficial')
            state.allowOfficial = true
            startEnabledUpstreams()
            saveState()
            await connectors.get(OFFICIAL_HUB_ID)?.waitUntilConnected(1500)
            return ok(buildHubStatus())
          }
          options.securityAudit?.markSwitchDisabled('allowOfficial')
          // Terminate on the authenticated path before disabling RTC can replay
          // unacknowledged traffic to the now-disallowed transport.
          browserE2ee?.disconnectHub(OFFICIAL_HUB_ID, 4004, true)
          stopDirect()
          state.allowOfficial = false
          autoOfficialInvite = undefined
          for (const [invId, inv] of [...invites]) {
            if (inv.hubId === OFFICIAL_HUB_ID) invites.delete(invId)
          }
          for (const [reqId, req] of [...pendingSas]) {
            if (req.hubId === OFFICIAL_HUB_ID) pendingSas.delete(reqId)
          }
          startEnabledUpstreams()
          const saved = trySaveState()
          if (!saved.ok) {
            options.changed()
            emitHubChanged()
          }
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'hub',
            action: 'hub.setOfficial.disable',
            outcome: saved.ok ? 'allowed' : 'degraded',
            subject: 'local:admin',
            target: 'switch:allowOfficial',
            ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
          })
          return ok(
            withAuditDegraded(
              buildHubStatus(),
              auditRes,
              saved.error ? `state persistence failed: ${saved.error}` : undefined
            )
          )
        }
        case 'setPairWebBaseUrl': {
          const raw = input.url?.trim() ?? ''
          let nextUrl: string | undefined
          if (raw) {
            const validated = validatePairWebBaseUrl(raw)
            if (!validated.ok) return validated
            nextUrl = validated.value
          }
          if (nextUrl) {
            state.pairWebBaseUrl = nextUrl
          } else {
            delete state.pairWebBaseUrl
          }
          const saved = trySaveState()
          if (!saved.ok) {
            options.changed()
            emitHubChanged()
          }
          const auditRes = await recordManagedAudit({
            actionClass: 'informational',
            category: 'hub',
            action: nextUrl ? 'hub.setPairWebBaseUrl' : 'hub.clearPairWebBaseUrl',
            outcome: saved.ok ? 'allowed' : 'degraded',
            subject: 'local:admin',
            target: 'setting:pairWebBaseUrl',
            ...(nextUrl ? { meta: { pairWebBaseUrl: nextUrl } } : {}),
            ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
          })
          return ok(
            withAuditDegraded(
              buildHubStatus(),
              auditRes,
              saved.error ? `state persistence failed: ${saved.error}` : undefined
            )
          )
        }
        case 'addUpstream': {
          const norm = normalizeWsUrl(input.url)
          if (!norm.ok) return norm
          if (isPublicPlaintextWsUrl(norm.value.wsUrl)) {
            return err(createHarborError('INVALID_ARGUMENT', '拒绝通过明文 ws:// 连接公网 Hub，请使用 wss://'))
          }
          if (isLanLoopback && !norm.value.wsUrl.includes('127.0.0.1') && !norm.value.wsUrl.includes('localhost')) {
            return err(createHarborError('INVALID_ARGUMENT', '测试回环模式仅允许连接本机回环 Hub'))
          }
          const cKey = deriveCanonicalHubKey({ url: norm.value.wsUrl })
          const list = state.upstreams ?? []
          if (
            list.some((u) => {
              if (u.canonicalHubKey === cKey) return true
              try {
                return deriveCanonicalHubKey({ url: u.url }) === cKey
              } catch {
                return false
              }
            })
          ) {
            return err(createHarborError('CONFLICT', '该 Hub 地址已存在'))
          }
          const cleanSecret = input.secret?.trim() || undefined
          const visibility = cleanSecret ? (input.visibility ?? 'paired_only') : 'paired_only'
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_increase',
            category: 'hub',
            action: 'hub.upstream.add',
            outcome: 'allowed',
            subject: 'local:admin',
            target: cKey,
            meta: { name: input.name.trim(), visibility, hasSecret: Boolean(cleanSecret) }
          })
          if (auditRes && !auditRes.ok) {
            return err(
              createHarborError(
                'UNAVAILABLE',
                `安全审计写入失败，已拒绝添加 Hub：${auditRes.error ?? 'audit write failed'}`
              )
            )
          }
          const newHubId = `hub_${randomHex(6)}`
          const created: HubUpstreamConfig = {
            hubId: newHubId,
            canonicalHubKey: cKey,
            name: input.name.trim(),
            url: norm.value.wsUrl,
            ...(cleanSecret ? { requiresSecret: true } : {}),
            enabled: true,
            visibility
          }
          setUpstreamSecret(newHubId, cKey, cleanSecret)
          state.upstreams = [...list, created]
          startEnabledUpstreams()
          saveState()
          await connectors.get(created.hubId)?.waitUntilConnected(1500)
          return ok(buildHubStatus())
        }
        case 'updateUpstream': {
          const list = state.upstreams ?? []
          const idx = list.findIndex((u) => u.hubId === input.hubId)
          if (idx === -1) return err(createHarborError('NOT_FOUND', '未找到指定 Hub'))
          const current = list[idx]!
          let nextUrl = current.url
          if (input.url !== undefined) {
            const norm = normalizeWsUrl(input.url)
            if (!norm.ok) return norm
            if (isPublicPlaintextWsUrl(norm.value.wsUrl)) {
              return err(createHarborError('INVALID_ARGUMENT', '拒绝通过明文 ws:// 连接公网 Hub，请使用 wss://'))
            }
            nextUrl = norm.value.wsUrl
          }
          const nextCanonicalKey = deriveCanonicalHubKey({ url: nextUrl })
          const currentSecret = getUpstreamSecret(current)
          const nextSecret =
            input.secret !== undefined ? input.secret.trim() || undefined : currentSecret
          const updated: HubUpstreamConfig = {
            hubId: current.hubId,
            canonicalHubKey: nextCanonicalKey,
            name: input.name !== undefined ? input.name.trim() : current.name,
            url: nextUrl,
            ...(nextSecret ? { requiresSecret: true } : {}),
            enabled: input.enabled !== undefined ? input.enabled : current.enabled,
            visibility: nextSecret
              ? input.visibility !== undefined
                ? input.visibility
                : current.visibility
              : 'paired_only'
          }
          const urlOrSecretChanged = updated.url !== current.url || nextSecret !== currentSecret
          const isPrivilegeIncrease =
            (!current.enabled && updated.enabled) ||
            urlOrSecretChanged ||
            (current.visibility !== 'discoverable' && updated.visibility === 'discoverable')
          if (isPrivilegeIncrease) {
            const auditRes = await recordManagedAudit({
              actionClass: 'privilege_increase',
              category: 'hub',
              action: 'hub.upstream.update',
              outcome: 'allowed',
              subject: 'local:admin',
              target: formatAuditTarget('hub', current.hubId),
              meta: {
                url: updated.url,
                canonicalHubKey: nextCanonicalKey,
                enabled: updated.enabled,
                visibility: updated.visibility,
                secretChanged: nextSecret !== currentSecret
              }
            })
            if (auditRes && !auditRes.ok) {
              return err(
                createHarborError(
                  'UNAVAILABLE',
                  `安全审计写入失败，已拒绝修改 Hub 配置：${auditRes.error ?? 'audit write failed'}`
                )
              )
            }
          }
          if (urlOrSecretChanged) {
            const oldConn = connectors.get(updated.hubId)
            if (oldConn) {
              connectors.delete(updated.hubId)
              oldConn.close()
            }
          }
          setUpstreamSecret(current.hubId, current.canonicalHubKey, undefined)
          setUpstreamSecret(updated.hubId, nextCanonicalKey, nextSecret)
          state.upstreams = list.map((item, i) => (i === idx ? updated : item))
          startEnabledUpstreams()
          syncAllHubPolicies()
          if (isPrivilegeIncrease) {
            saveState()
            return ok(buildHubStatus())
          }
          const saved = trySaveState()
          if (!saved.ok) {
            options.changed()
            emitHubChanged()
          }
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'hub',
            action: 'hub.upstream.update',
            outcome: saved.ok ? 'allowed' : 'degraded',
            subject: 'local:admin',
            target: formatAuditTarget('hub', current.hubId),
            meta: { enabled: updated.enabled, visibility: updated.visibility },
            ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
          })
          return ok(
            withAuditDegraded(
              buildHubStatus(),
              auditRes,
              saved.error ? `state persistence failed: ${saved.error}` : undefined
            )
          )
        }
        case 'removeUpstream': {
          const list = state.upstreams ?? []
          const removed = list.find((u) => u.hubId === input.hubId)
          if (!removed) {
            return err(createHarborError('NOT_FOUND', '未找到指定 Hub'))
          }
          state.upstreams = list.filter((u) => u.hubId !== input.hubId)
          setUpstreamSecret(removed.hubId, removed.canonicalHubKey, undefined)
          for (const [invId, inv] of [...invites]) {
            if (inv.hubId === input.hubId) invites.delete(invId)
          }
          for (const [reqId, req] of [...pendingSas]) {
            if (req.hubId === input.hubId) pendingSas.delete(reqId)
          }
          startEnabledUpstreams()
          const saved = trySaveState()
          if (!saved.ok) {
            options.changed()
            emitHubChanged()
          }
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'hub',
            action: 'hub.upstream.remove',
            outcome: saved.ok ? 'allowed' : 'degraded',
            subject: 'local:admin',
            target: formatAuditTarget('hub', input.hubId),
            ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
          })
          return ok(
            withAuditDegraded(
              buildHubStatus(),
              auditRes,
              saved.error ? `state persistence failed: ${saved.error}` : undefined
            )
          )
        }
        case 'createInvite': {
          const invited = issueInviteInternal(input.hubId, input.host, input.kind ?? 'device')
          if (!invited.ok) return invited
          emitHubChanged()
          return ok({ ...buildHubStatus(), invite: invited.value })
        }
        case 'decidePairing': {
          sweepExpiredTickets()
          const item = pendingSas.get(input.requestId)
          if (!item) {
            return err(createHarborError('NOT_FOUND', '配对请求不存在或已过期'))
          }
          if (input.allow) {
            const auditRes = await recordManagedAudit({
              actionClass: 'privilege_increase',
              category: 'pairing',
              action: item.kind === 'device' ? 'device.approve' : 'peer.approve',
              outcome: 'allowed',
              subject: 'local:admin',
              target: formatAuditTarget(item.kind, item.peerId),
              meta: {
                requestId: item.requestId,
                hubId: item.hubId,
                publicKey: item.publicKey,
                ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {})
              }
            })
            if (auditRes && !auditRes.ok) {
              return err(
                createHarborError(
                  'UNAVAILABLE',
                  `安全审计写入失败，已拒绝批准配对：${auditRes.error ?? 'audit write failed'}`
                )
              )
            }
            pendingSas.delete(input.requestId)
            if (!accessAllowed(item.kind) || now() > item.expiresAtMs) {
              item.deny()
              return err(createHarborError('CONFLICT', '配对请求已过期，请重新生成'))
            }
            let approvedOk = false
            const wasRevoked = item.kind === 'device'
              ? options.securityAudit?.isDeviceRevoked(item.peerId) === true
              : options.securityAudit?.isPeerRevoked(item.peerId) === true
            const restoreRevocation = () => {
              if (!wasRevoked) return
              if (item.kind === 'device') options.securityAudit?.markDeviceRevoked(item.peerId)
              else options.securityAudit?.markPeerRevoked(item.peerId)
            }
            try {
              if (item.kind === 'device') {
                options.securityAudit?.clearDeviceRevoked(item.peerId)
                approvedOk = item.approve(input.expiresInDays)
              } else {
                options.securityAudit?.clearPeerRevoked(item.peerId)
                approvedOk = item.approve()
              }
            } catch (error) {
              restoreRevocation()
              throw error
            }
            if (!approvedOk) {
              restoreRevocation()
              return err(createHarborError('CONFLICT', '配对请求已过期，请重新生成'))
            }
            options.changed()
            emitHubChanged()
            return ok(buildHubStatus())
          }
          pendingSas.delete(input.requestId)
          item.deny()
          options.changed()
          emitHubChanged()
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'pairing',
            action: item.kind === 'device' ? 'device.deny' : 'peer.deny',
            outcome: 'allowed',
            subject: 'local:admin',
            target: formatAuditTarget(item.kind, item.peerId),
            meta: { requestId: item.requestId, hubId: item.hubId }
          })
          return ok(withAuditDegraded(buildHubStatus(), auditRes))
        }
        case 'setDeviceExpiry': {
          const existing = options.devices?.listHubDevices().find(d => d.deviceId === input.deviceId)
          if (!existing) return err(createHarborError('NOT_FOUND', '未找到已授权浏览设备'))
          if (!options.devices?.setDeviceExpiry) return err(createHarborError('UNAVAILABLE', '设备期限设置不可用'))
          const nextExpiry = input.expiresInDays === undefined ? 8_640_000_000_000_000 : now() + input.expiresInDays * 86_400_000
          const increase = nextExpiry > existing.expiresAtMs
          const audit = async () => recordManagedAudit({
            actionClass: increase ? 'privilege_increase' : 'privilege_reduction', category: 'device',
            action: 'device.setExpiry', outcome: 'allowed', subject: 'local:admin',
            target: formatAuditTarget('device', input.deviceId), meta: { expiresAtMs: nextExpiry }
          })
          if (increase) {
            const result = await audit()
            if (result && !result.ok) return err(createHarborError('UNAVAILABLE', '安全审计写入失败，已拒绝延长设备期限'))
          }
          if (!options.devices.setDeviceExpiry(input.deviceId, input.expiresInDays)) {
            getBrowserE2ee()?.disconnectDevice(input.deviceId, 4003)
            return err(createHarborError('CONFLICT', '设备已过期或撤销'))
          }
          if (
            nextExpiry <= now() ||
            (existing.publicKey && !options.devices.authorizePublicKey(existing.publicKey))
          ) {
            getBrowserE2ee()?.disconnectDevice(input.deviceId, 4003)
            syncAllHubPolicies()
          }
          emitHubChanged()
          const reductionAuditRes = !increase ? await audit() : undefined
          return ok(withAuditDegraded(buildHubStatus(), reductionAuditRes))
        }
        case 'revokeDevice': {
          options.securityAudit?.markDeviceRevoked(input.deviceId)
          options.onDeviceRevoked?.(input.deviceId)
          getBrowserE2ee()?.disconnectDevice(input.deviceId, 4003)
          let dbError: string | undefined
          let revoked = false
          try {
            revoked = options.devices?.revoke(input.deviceId) ?? false
          } catch (cause) {
            dbError = cause instanceof Error ? cause.message : String(cause)
          }
          syncAllHubPolicies()
          emitHubChanged()
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'device',
            action: 'device.revoke',
            outcome: dbError ? 'degraded' : 'allowed',
            subject: 'local:admin',
            target: formatAuditTarget('device', input.deviceId),
            meta: { revokedInStore: revoked },
            ...(dbError ? { reason: `device db write failed: ${dbError}` } : {})
          })
          if (!revoked && !dbError && !auditRes?.auditDegraded) {
            return err(createHarborError('NOT_FOUND', '未找到已授权浏览设备'))
          }
          return ok(
            withAuditDegraded(
              buildHubStatus(),
              auditRes,
              dbError ? `device persistence failed: ${dbError}` : undefined
            )
          )
        }
      }
    } catch (error) {
      return err(
        createHarborError('UNAVAILABLE', error instanceof Error ? error.message : 'Hub 操作失败')
      )
    }
  }

  async function pairNodeWithLink(
    rawLink: string,
    expectedNearby?: unknown,
    pairOptions?: { readonly confirmNewHub?: boolean; readonly stillAuthorized?: () => boolean }
  ): Promise<NodeStatus> {
    const parsed = parsePairUrl(rawLink)
    if (!parsed.ok) {
      throw new Error('邀请无效')
    }
    const { nodeId: targetNodeId, inviteId, oneTimeSecret, hubWsUrl, hubSecret } = parsed.value
    if (parsed.value.httpOrigin === officialBrowserOrigin(targetNodeId)) throw new Error('请使用主机间连接邀请')
    const myId = ensureIdentity().nodeId
    if (targetNodeId === myId) {
      throw new Error('不能与本机自身配对')
    }
    if (expectedNearby !== undefined) {
      const discoverable = buildDiscoverableHosts().find((d) => d.nodeId === expectedNearby)
      if (!discoverable || discoverable.nodeId !== targetNodeId) {
        throw new Error('附近节点身份不匹配')
      }
    }

    // Match existing connected Hub by canonicalHubKey (so different local hubIds or URL formatting match!).
    let targetHubId: string | undefined
    if (hubWsUrl) {
      if (isPublicPlaintextWsUrl(hubWsUrl)) {
        throw new Error('拒绝通过明文 ws:// 连接公网 Hub，请使用 wss://')
      }
      const norm = normalizeWsUrl(hubWsUrl)
      if (!norm.ok) {
        throw new Error(norm.error.message)
      }
      const linkCanonicalKey = deriveCanonicalHubKey({ url: norm.value.wsUrl })
      for (const [hid, conn] of connectors) {
        if (conn.isOnline() && canonicalHubKeyForHub(hid) === linkCanonicalKey) {
          targetHubId = hid
          break
        }
      }
      if (!targetHubId) {
        const list = state.upstreams ?? []
        let upstream = list.find((u) => {
          if (u.canonicalHubKey === linkCanonicalKey) return true
          try {
            return deriveCanonicalHubKey({ url: u.url }) === linkCanonicalKey
          } catch {
            return false
          }
        })
        if (!upstream) {
          if (!pairOptions?.confirmNewHub) {
            throw new Error(`配对链接指向未配置的新外部 Hub（${linkCanonicalKey}），请显式确认（confirmNewHub: true）后再添加连接`)
          }
          const newHubId = `hub_${randomHex(6)}`
          upstream = {
            hubId: newHubId,
            canonicalHubKey: linkCanonicalKey,
            name: `节点 Hub (${new URL(norm.value.wsUrl).host})`,
            url: norm.value.wsUrl,
            ...(hubSecret ? { requiresSecret: true } : {}),
            enabled: true,
            visibility: hubSecret && state.discovery ? 'discoverable' : 'paired_only'
          }
          if (hubSecret) setUpstreamSecret(newHubId, linkCanonicalKey, hubSecret)
          state.upstreams = [...list, upstream]
        } else if (!upstream.enabled || (hubSecret && getUpstreamSecret(upstream) !== hubSecret)) {
          if (hubSecret) setUpstreamSecret(upstream.hubId, linkCanonicalKey, hubSecret)
          upstream = {
            ...upstream,
            canonicalHubKey: linkCanonicalKey,
            ...(hubSecret ? { requiresSecret: true } : {}),
            enabled: true
          }
          state.upstreams = list.map((u) => (u.hubId === upstream!.hubId ? upstream! : u))
        }
        startEnabledUpstreams()
        saveState(false)
        const okConn = await connectors.get(upstream.hubId)?.waitUntilConnected(5000)
        if (!okConn) {
          throw new Error('无法连接配对链接指向的 Hub')
        }
        targetHubId = upstream.hubId
      }
    }

    if (!targetHubId) {
      // Try first online Hub
      const firstOnline = [...connectors.values()].find((c) => c.isOnline())
      if (!firstOnline) {
        throw new Error('当前无已连接的 Hub，请先添加并连接共同的 Hub')
      }
      targetHubId = firstOnline.hubId
    }

    const dialKey = `${targetHubId}:${targetNodeId}`
    dialingPeerHub.add(dialKey)
    try {
      await peerHandshakes.initiatePeerChannel({
        hubId: targetHubId,
        targetNodeId,
        localName: publicSafeDisplayName(targetHubId),
        inviteId,
        oneTimeSecret,
        allowNewPairing: true,
        stillAuthorized: () => accessAllowed('node') && (pairOptions?.stillAuthorized?.() ?? true),
        timeoutMs: 125_000
      })
    } finally {
      dialingPeerHub.delete(dialKey)
    }

    return buildNodeStatus()
  }

  async function manageNodes(p: Record<string, unknown>, stillAuthorized: () => boolean = () => true): Promise<NodeStatus | NodeInviteResult | string> {
    ensureIdentity()
    if (!stillAuthorized()) throw new Error('Device authorization revoked')
    const recordManagedAudit: typeof recordAudit = async (entry) => {
      const result = await recordAudit(entry)
      if (entry.actionClass === 'privilege_increase' && !stillAuthorized()) throw new Error('Device authorization revoked')
      return result
    }

    if (p.action === 'defaultHost') {
      if (
        typeof p.nodeId !== 'string' ||
        (p.nodeId && !selectOptimalRoute(p.nodeId)?.workbench)
      ) {
        throw new Error('主机未连接')
      }
      state.defaultHost = p.nodeId
      saveState()
      return buildNodeStatus()
    }

    if (p.action === 'rename') {
      if (
        typeof p.name !== 'string' ||
        !p.name.trim() ||
        p.name.trim().length > 48 ||
        /[\p{Cc}\p{Cf}]/u.test(p.name)
      ) {
        throw new Error('请输入 1 至 48 个字符的设备名称')
      }
      state.name = p.name.trim()
      saveState()
      syncAllHubPolicies()
      for (const peerRec of state.peers) {
        const perms = localPermissions(peerRec.nodeId)
        for (const route of onlineCandidateRoutes(peerRec.nodeId)) {
          route.sendPermissions('changed', perms)
        }
      }
      return buildNodeStatus()
    }

    if (changingAccess && (p.action === 'enable' || p.action === 'disable')) {
      throw new Error('接入设置正在更新，请稍后重试')
    }
    if (p.action === 'enable' || p.action === 'disable') {
      changingAccess = true
      try {
        if (p.action === 'enable') {
          const auditRes = await recordManagedAudit({
            actionClass: 'privilege_increase',
            category: 'node',
            action: 'node.enable',
            outcome: 'allowed',
            subject: 'local:admin',
            target: 'switch:allowLan'
          })
          if (auditRes && !auditRes.ok) {
            throw new Error(`安全审计写入失败，已拒绝开启远程接入：${auditRes.error ?? 'audit write failed'}`)
          }
          options.securityAudit?.clearSwitchDisabled('allowLan')
          await startEmbeddedLanHub()
          startEnabledUpstreams()
          return buildNodeStatus()
        }

        if (p.action === 'disable') {
          const stopped = await stopEmbeddedLanHub()
          await recordManagedAudit({
            actionClass: 'privilege_reduction',
            category: 'node',
            action: 'node.disable',
            outcome: stopped.saveError ? 'degraded' : 'allowed',
            subject: 'local:admin',
            target: 'switch:allowLan',
            ...(stopped.saveError ? { reason: `state save failed: ${stopped.saveError}` } : {})
          })
          return buildNodeStatus()
        }
      } finally {
        changingAccess = false
      }
    }

    if (p.action === 'discover') {
      state.discovery = p.enabled === true
      for (const u of state.upstreams ?? []) {
        if (u.name.startsWith('节点 Hub (')) {
          ;(u as { visibility: HubVisibility }).visibility = state.discovery ? 'discoverable' : 'paired_only'
        }
      }
      saveState()
      syncAllHubPolicies()
      for (const conn of connectors.values()) conn.queryDirectory()
      return buildNodeStatus()
    }

    if (p.action === 'invite') {
      const host = typeof p.host === 'string' ? p.host : undefined
      if (host !== undefined && !hostPattern.test(host)) {
        throw new Error('请输入 IP 或主机名')
      }
      const targetHub = typeof p.hubId === 'string' ? p.hubId : embeddedLanHub ? 'lan' : [...connectors.keys()][0]
      if (!targetHub) {
        throw new Error('请先开启局域网接入或连接外部 Hub')
      }
      const res = issueInviteInternal(targetHub, host, 'node')
      if (!res.ok) throw new Error(res.error.message)
      return {
        inviteId: res.value.inviteId,
        hubId: res.value.hubId,
        hubName: res.value.hubName,
        url: res.value.url,
        link: res.value.url,
        expiresAtMs: res.value.expiresAtMs,
        ttlMs: res.value.ttlMs ?? INVITE_TTL_MS,
        serverTimeMs: res.value.serverTimeMs ?? now()
      }
    }

    if ((p.action === 'pair' || p.action === 'requestPeer') && !accessAllowed('node')) {
      throw new Error('请先开启 Harbors 互联')
    }
    if (p.action === 'pair') {
      if (typeof p.link !== 'string' || !p.link.trim()) {
        throw new Error('邀请无效')
      }
      const auditRes = await recordManagedAudit({
        actionClass: 'privilege_increase',
        category: 'peer',
        action: 'peer.pair',
        outcome: 'allowed',
        subject: 'local:admin',
        target: 'peer:invitation'
      })
      if (auditRes && !auditRes.ok) throw new Error('安全审计写入失败，已拒绝发起主机配对')
      return pairNodeWithLink(p.link, p.nearby, {
        confirmNewHub: p.confirmNewHub === true,
        stillAuthorized
      })
    }

    if (p.action === 'requestPeer') {
      if (typeof p.link === 'string' && p.link.trim()) {
        const auditRes = await recordManagedAudit({
          actionClass: 'privilege_increase',
          category: 'peer',
          action: 'peer.pair',
          outcome: 'allowed',
          subject: 'local:admin',
          target: 'peer:invitation'
        })
        if (auditRes && !auditRes.ok) throw new Error('安全审计写入失败，已拒绝发起主机配对')
        return pairNodeWithLink(p.link, p.nearby, {
          confirmNewHub: p.confirmNewHub === true,
          stillAuthorized
        })
      }
      const targetNodeId = typeof p.nodeId === 'string' ? p.nodeId.trim() : ''
      if (!/^[a-f0-9]{64}$/.test(targetNodeId) || targetNodeId === ensureIdentity().nodeId) {
        throw new Error('无效的目标主机节点 ID')
      }
      const requestedHubId = typeof p.hubId === 'string' ? p.hubId : undefined
      const discoverable = buildDiscoverableHosts().find(
        (d) => d.nodeId === targetNodeId && (!requestedHubId || d.hubId === requestedHubId)
      )
      const hubId = requestedHubId ?? discoverable?.hubId ?? [...connectors.keys()][0]
      if (!hubId || !connectors.get(hubId)?.isOnline()) {
        throw new Error('未找到与目标主机共同在线的 Hub')
      }
      const auditRes = await recordManagedAudit({
        actionClass: 'privilege_increase',
        category: 'peer',
        action: 'peer.pair',
        outcome: 'allowed',
        subject: 'local:admin',
        target: formatAuditTarget('peer', targetNodeId)
      })
      if (auditRes && !auditRes.ok) throw new Error('安全审计写入失败，已拒绝发起主机配对')
      const dialKey = `${hubId}:${targetNodeId}`
      dialingPeerHub.add(dialKey)
      try {
        await peerHandshakes.initiatePeerChannel({
          hubId,
          targetNodeId,
          localName: deviceName(),
          allowNewPairing: true,
          stillAuthorized: () => accessAllowed('node') && stillAuthorized(),
          timeoutMs: 125_000
        })
      } finally {
        dialingPeerHub.delete(dialKey)
      }
      return buildNodeStatus()
    }

    const record = findPeer(p.nodeId)
    if (!record) throw new Error('未知节点')
    const active = selectOptimalRoute(record.nodeId)

    if (p.action === 'pause' && typeof p.paused === 'boolean') {
      if (!p.paused) {
        const auditRes = await recordManagedAudit({
          actionClass: 'privilege_increase',
          category: 'peer',
          action: 'peer.resume',
          outcome: 'allowed',
          subject: 'local:admin',
          target: formatAuditTarget('peer', record.nodeId)
        })
        if (auditRes && !auditRes.ok) {
          throw new Error(`安全审计写入失败，已拒绝恢复节点连接：${auditRes.error ?? 'audit write failed'}`)
        }
        record.paused = false
        saveState()
        syncAllHubPolicies()
        for (const hubId of connectors.keys()) tryDialPairedPeersOnHub(hubId)
        return buildNodeStatus()
      }
      record.paused = true
      routesByPeer.delete(record.nodeId)
      selectedHubByPeer.delete(record.nodeId)
      browserSubscribers.delete(record.nodeId)
      closeInboundWorkbenchChannels(record.nodeId)
      peerHandshakes.closePeer(record.nodeId)
      const saved = trySaveState()
      if (!saved.ok) {
        options.changed()
        emitHubChanged()
      }
      syncAllHubPolicies()
      await recordManagedAudit({
        actionClass: 'privilege_reduction',
        category: 'peer',
        action: 'peer.pause',
        outcome: saved.ok ? 'allowed' : 'degraded',
        subject: 'local:admin',
        target: formatAuditTarget('peer', record.nodeId),
        ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
      })
      return buildNodeStatus()
    }

    if (p.action === 'syncTasks' && typeof p.enabled === 'boolean') {
      const enable = p.enabled
      if (enable && (!isTrustedPeerRecord(record) || !active?.supportsControl || !active?.workbench)) {
        throw new Error('请确认两台主机已配对并在线')
      }
      if (enable) {
        const auditRes = await recordManagedAudit({
          actionClass: 'privilege_increase',
          category: 'peer',
          action: 'peer.syncTasks.enable',
          outcome: 'allowed',
          subject: 'local:admin',
          target: formatAuditTarget('peer', record.nodeId)
        })
        if (auditRes && !auditRes.ok) {
          throw new Error(`安全审计写入失败，已拒绝开启任务账本共享：${auditRes.error ?? 'audit write failed'}`)
        }
        if (options.taskSyncMode?.() === 'disabled' || findPeer(record.nodeId) !== record ||
            !isTrustedPeerRecord(record) || selectOptimalRoute(record.nodeId) !== active) {
          throw new Error('任务模块已停用或连接已变化，请刷新后重试')
        }
        const previous = record.syncTasks
        record.syncTasks = true
        try {
          saveState()
        } catch (error) {
          record.syncTasks = previous
          throw error
        }
        syncLiveWorkbenchChannels(record.nodeId)
        const perms = localPermissions(record.nodeId)
        for (const route of onlineCandidateRoutes(record.nodeId)) {
          route.sendPermissions('changed', perms, 'tasks')
        }
        return buildNodeStatus()
      }
      record.syncTasks = false
      clockDrifts.delete(record.nodeId)
      syncLiveWorkbenchChannels(record.nodeId)
      const perms = localPermissions(record.nodeId)
      for (const route of onlineCandidateRoutes(record.nodeId)) {
        route.sendPermissions('changed', perms, 'tasks')
      }
      const saved = trySaveState()
      if (!saved.ok) {
        options.changed()
        emitHubChanged()
      }
      await recordManagedAudit({
        actionClass: 'privilege_reduction',
        category: 'peer',
        action: 'peer.syncTasks.disable',
        outcome: saved.ok ? 'allowed' : 'degraded',
        subject: 'local:admin',
        target: formatAuditTarget('peer', record.nodeId),
        ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
      })
      return buildNodeStatus()
    }

    if (p.action === 'revoke') {
      options.securityAudit?.markPeerRevoked(record.nodeId)
      browserSubscribers.delete(record.nodeId)
      clockDrifts.delete(record.nodeId)
      closeInboundWorkbenchChannels(record.nodeId)
      if (state.defaultHost === record.nodeId) state.defaultHost = ''
      state.peers = state.peers.filter((item) => item !== record)
      routesByPeer.delete(record.nodeId)
      selectedHubByPeer.delete(record.nodeId)
      peerHandshakes.closePeer(record.nodeId)
      const saved = trySaveState()
      if (!saved.ok) {
        options.changed()
        emitHubChanged()
      }
      syncAllHubPolicies()
      await recordManagedAudit({
        actionClass: 'privilege_reduction',
        category: 'peer',
        action: 'peer.revoke',
        outcome: saved.ok ? 'allowed' : 'degraded',
        subject: 'local:admin',
        target: formatAuditTarget('peer', record.nodeId),
        ...(saved.error ? { reason: `state save failed: ${saved.error}` } : {})
      })
      return buildNodeStatus()
    }

    throw new Error('未知操作')
  }

  let managing = false

  return {
    listeningPorts(): readonly number[] {
      return embeddedLanHub ? [embeddedLanHub.port] : []
    },
    async restore(): Promise<void> {
      ensureIdentity()
      const secretsFileExists = (() => {
        try {
          lstatSync(join(dir, 'secrets.json'))
          return true
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== 'ENOENT'
        }
      })()
      if (!existsSync(statePath)) {
        if (secretsFileExists) {
          try {
            const loadedSecrets = readNodeSecrets(dir)
            if (loadedSecrets) secrets = loadedSecrets
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'secrets.json 损坏'
            unavailable = true
            restoreError = `密钥存储损坏（拒绝降级为公开模式）：${msg}`
            lanLinkState = 'unknown'
            lanLastError = restoreError
            throw new Error(restoreError)
          }
        }
        return
      }
      unavailable = true
      let saved: StoredNodesState
      try {
        saved = readPrivateJsonFile<StoredNodesState>(statePath)
        if (
          !saved ||
          typeof saved !== 'object' ||
          !Array.isArray(saved.peers) ||
          typeof saved.enabled !== 'boolean' ||
          (saved.accessEnabled !== undefined &&
            (typeof saved.accessEnabled?.node !== 'boolean' || typeof saved.accessEnabled?.device !== 'boolean')) ||
          (saved.lanBindHosts !== undefined && (!Array.isArray(saved.lanBindHosts) || !saved.lanBindHosts.length ||
            saved.lanBindHosts.some(host => typeof host !== 'string' || !host || host === '0.0.0.0'))) ||
          (saved.inviteHosts !== undefined && (!saved.inviteHosts || typeof saved.inviteHosts !== 'object' ||
            Object.values(saved.inviteHosts).some(host => typeof host !== 'string'))) ||
          !saved.peers.every((p) => {
            if (!p || typeof p !== 'object' || typeof p.nodeId !== 'string') return false
            const legacyGrant = (p as { readonly grant?: unknown }).grant
            return legacyGrant === undefined || legacyGrant === 'none' || legacyGrant === 'read' || legacyGrant === 'write'
          })
        ) {
          throw new Error('节点配置损坏')
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : '节点配置损坏'
        restoreError = `节点配置损坏（拒绝覆盖 state.json）：${msg}`
        lanLinkState = 'unknown'
        lanLastError = restoreError
        throw new Error(restoreError)
      }

      // Load secrets.json safely first. If corrupted or symlinked, fail closed (never downgrade to public!).
      let loadedSecrets: NodeSecrets | null = null
      try {
        loadedSecrets = readNodeSecrets(dir)
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'secrets.json 损坏'
        restoreError = `密钥存储损坏（拒绝降级为公开模式或覆盖 secrets.json）：${msg}`
        lanLinkState = 'unknown'
        lanLastError = restoreError
        throw new Error(restoreError)
      }

      const legacyHasLanSecret = typeof saved.lanSecret === 'string' && saved.lanSecret.length > 0
      const legacyUpstreams = Array.isArray(saved.upstreams) ? saved.upstreams : []
      const legacyHasUpstreamSecrets = legacyUpstreams.some(
        (u) => typeof u.secret === 'string' && u.secret.length > 0
      )
      const needsMigration = legacyHasLanSecret || legacyHasUpstreamSecrets || (saved.version ?? 1) < 2

      // Merge: if BOTH secrets.json and legacy inline secrets exist (crash between step 1 & step 2),
      // secrets.json wins for already-present keys and fills any missing entries from state.json.
      const mergedUpstreamSecrets: Record<string, string> = {
        ...(loadedSecrets?.upstreamSecrets ?? {})
      }
      for (const u of legacyUpstreams) {
        let cKey = u.canonicalHubKey
        if (!cKey) {
          try {
            cKey = deriveCanonicalHubKey({ url: u.url })
          } catch {
            cKey = `hub:${u.hubId}`
          }
        }
        if (typeof u.secret === 'string' && u.secret.length > 0) {
          if (!mergedUpstreamSecrets[u.hubId]) mergedUpstreamSecrets[u.hubId] = u.secret
          if (!mergedUpstreamSecrets[cKey]) mergedUpstreamSecrets[cKey] = u.secret
        }
      }
      const mergedLanSecret =
        loadedSecrets?.lanSecret ||
        (legacyHasLanSecret && saved.lanSecret!.length >= HUB_SECRET_MIN_LENGTH
          ? saved.lanSecret!
          : randomHex(32))

      secrets = {
        version: 1,
        lanSecret: mergedLanSecret,
        upstreamSecrets: mergedUpstreamSecrets
      }

      const rawPeersCount = saved.peers.length
      const trustedPeers: StoredPeer[] = []
      let strippedLegacyPeerFields = false
      for (const rawPeer of saved.peers as Array<StoredPeer & Record<string, unknown>>) {
        if (
          rawPeer.fullTrust !== true ||
          (rawPeer.publicKey !== undefined &&
            (typeof rawPeer.publicKey !== 'string' || rawPeer.publicKey.length !== 64))
        ) {
          // Security: NEVER silently promote historical pre-ADR-0021 half-trusted peers (fullTrust !== true).
          continue
        }
        if (
          'grant' in rawPeer ||
          'allowWorkbench' in rawPeer ||
          'taskRead' in rawPeer ||
          'taskWrite' in rawPeer ||
          'taskExecute' in rawPeer ||
          'delegatedCapCeiling' in rawPeer
        ) {
          strippedLegacyPeerFields = true
        }
        trustedPeers.push({
          nodeId: rawPeer.nodeId,
          ...(typeof rawPeer.publicKey === 'string' ? { publicKey: rawPeer.publicKey } : {}),
          fullTrust: true,
          ...(rawPeer.name ? { name: rawPeer.name } : {}),
          ...(rawPeer.alias ? { alias: rawPeer.alias } : {}),
          ...(rawPeer.paused ? { paused: true } : {}),
          ...(typeof rawPeer.syncTasks === 'boolean' ? { syncTasks: rawPeer.syncTasks } : {})
        })
      }
      const purgedHalfTrustedPeers = trustedPeers.length !== rawPeersCount || strippedLegacyPeerFields
      saved.peers = trustedPeers
      delete saved.publicStunEnabled

      state = stripSecretsForState({
        ...saved,
        allowOfficial: Boolean(saved.allowOfficial),
        ...restoreDirectConsent(saved),
        upstreams: legacyUpstreams
      })

      // One-way idempotent split migration:
      // 1. Atomically write secrets.json first (0o600, O_EXCL temp, fsync, rename).
      // 2. Only AFTER secrets.json succeeds, rewrite stripped state.json (version: 2).
      if (needsMigration || purgedHalfTrustedPeers) {
        writeNodeSecrets(dir, secrets)
        writePrivateJsonAtomic(statePath, state)
      } else if (!loadedSecrets && (state.allowLan || state.upstreams?.some((u) => u.requiresSecret))) {
        restoreError = '缺少 data/nodes/secrets.json，已拒绝静默降级为无密钥公开模式；请恢复密钥文件或重新配置'
        lanLinkState = 'unknown'
        lanLastError = restoreError
      }

      unavailable = false
      if (state.allowLan || (state.enabled && !state.allowOfficial && (state.upstreams?.length ?? 0) === 0)) {
        if (!loadedSecrets && !legacyHasLanSecret && (saved.version ?? 1) >= 2) {
          // Do not silently rotate lanSecret when secrets.json was deleted on a v2 state.
          restoreError = '缺少 data/nodes/secrets.json，已阻止局域网 Hub 使用新密钥静默重启'
          lanLinkState = 'config_invalid'
          lanLastError = restoreError
        } else {
          try {
            await startEmbeddedLanHub()
          } catch (error) {
            restoreError = error instanceof Error ? error.message : 'Unable to start LAN Hub'
          }
        }
      }
      startEnabledUpstreams()
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      if (sweepTimer) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      invites.clear()
      pendingSas.clear()
      browserE2ee?.closeAll()
      peerHandshakes.closeAll()
      for (const conn of connectors.values()) {
        conn.close()
      }
      connectors.clear()
      directoriesByHub.clear()
      routesByPeer.clear()
      selectedHubByPeer.clear()
      browserSubscribers.clear()
      for (const peerId of [...inboundWorkbenchChannels.keys()]) {
        closeInboundWorkbenchChannels(peerId)
      }
      const oldLan = embeddedLanHub
      embeddedLanHub = null
      embeddedLanTlsActive = false
      if (oldLan) {
        await oldLan.close(1001).catch(() => {})
      }
    },

    nodeId: () => ensureIdentity().nodeId,
    connected: () => state.peers.some((p) => Boolean(selectOptimalRoute(p.nodeId))),
    isLedgerPeer: (nodeId: string) => isLedgerPeer(findPeer(nodeId)),
    ledgerPeers: () =>
      state.peers
        .filter(isLedgerPeer)
        .map((p) => ({ nodeId: p.nodeId, name: p.alias || p.name || p.nodeId.slice(0, 8) })),
    setClockDrift: (nodeId: string, driftMs?: number) => {
      if (driftMs && driftMs > 0) clockDrifts.set(nodeId, driftMs)
      else clockDrifts.delete(nodeId)
    },
    clockDrifts: () =>
      [...clockDrifts.entries()].map(([peerNodeId, driftMs]) => ({ peerNodeId, driftMs })),
    refreshTaskPermissions() {
      for (const { nodeId } of state.peers) {
        syncLiveWorkbenchChannels(nodeId)
        const perms = localPermissions(nodeId)
        for (const route of onlineCandidateRoutes(nodeId)) route.sendPermissions('changed', perms, 'tasks')
      }
    },
    disableTaskSyncPeer(nodeId: string) {
      const record = findPeer(nodeId)
      if (!record || record.syncTasks === false) return
      record.syncTasks = false
      clockDrifts.delete(nodeId)
      saveState()
      syncLiveWorkbenchChannels(nodeId)
      const perms = localPermissions(nodeId)
      for (const route of onlineCandidateRoutes(nodeId)) {
        route.sendPermissions('changed', perms, 'tasks')
      }
    },
    nodeStatus: () => buildNodeStatus(),
    hubStatus: () => buildHubStatus(),
    manageHub,

    disconnectDevice(deviceId: string): void {
      options.securityAudit?.markDeviceRevoked(deviceId)
      options.onDeviceRevoked?.(deviceId)
      getBrowserE2ee()?.disconnectDevice(deviceId, 4003)
      syncAllHubPolicies()
      void recordAudit({
        actionClass: 'privilege_reduction',
        category: 'device',
        action: 'device.disconnect',
        outcome: 'allowed',
        subject: 'system:nodes',
        target: formatAuditTarget('device', deviceId)
      })
    },

    async callPeer(nodeId: string, rawInput: NodeOperation) {
      if (unavailable) throw new Error('节点不可用')
      const parsed = NodeOperation.safeParse(rawInput)
      if (!parsed.success) {
        if (rawInput.op === 'delegate' && rawInput.action === 'start') {
          throw new DelegateStartRejected('无效的委派启动参数')
        }
        throw parsed.error
      }
      const input = parsed.data
      const myId = ensureIdentity().nodeId
      if (nodeId === myId) {
        return options.execute(input, { nodeId, name: state.name, isLocalSelf: true })
      }
      const peerRecord = findPeer(nodeId)
      const active = selectOptimalRoute(nodeId)
      if (!active || !isTrustedPeerRecord(peerRecord)) throw new Error('节点离线')
      if (!active.workbench) throw new Error('请在对方设备上确认连接')
      if (input.op === 'taskSync' && !(allowsTaskSync(peerRecord) && active.syncTasks === true)) {
        throw new Error('未开启任务账本共享')
      }
      const result = await active.call(input)
      const after = selectOptimalRoute(nodeId)
      if (!after || !after.workbench) throw new Error('访问权限已变化')
      if (input.op === 'list') return NodeSnapshot.parse(result)
      if (input.op === 'progress') return NodeProgress.parse(result)
      if (input.op === 'delegate') return NodeDelegateResult.parse(result)
      if (input.op === 'taskSync') return TaskSyncDeltaSchema.parse(result)
      return result
    },

    publish(topic: 'tasks' | 'settings' | 'catalog') {
      for (const p of state.peers) {
        if (!isTrustedPeerRecord(p)) continue
        const optimal = selectOptimalRoute(p.nodeId)
        if (!optimal) continue
        if (topic === 'tasks' && !(allowsTaskSync(p) && optimal.syncTasks)) continue
        const perms = localPermissions(p.nodeId)
        for (const route of onlineCandidateRoutes(p.nodeId)) {
          route.sendPermissions('changed', perms, topic)
        }
      }
    },

    disconnect(connId: string) {
      for (const [peerId, clients] of browserSubscribers) {
        if (clients.delete(connId)) {
          selectOptimalRoute(peerId)?.sendRelease(connId)
        }
      }
    },

    async request(method: string, p: Record<string, unknown>, conn: BrowserSubscriber) {
      if (unavailable) {
        if (method === 'node.status') return buildNodeStatus()
        throw new Error('节点配置不可用，请检查 data/nodes/state.json')
      }
      if (conn.trusted === false) {
        throw new Error('设备授权已失效或已被吊销')
      }
      if (method === 'node.status') {
        return buildNodeStatus()
      }
      if (method === 'node.manage') {
        if (managing) throw new Error('正在管理节点')
        managing = true
        try {
          return await manageNodes(
            p,
            () =>
              conn.trusted !== false &&
              (!conn.deviceId || !options.securityAudit?.isDeviceRevoked(conn.deviceId))
          )
        } finally {
          managing = false
        }
      }
      if (method !== 'node.call' || typeof p.nodeId !== 'string') {
        throw new Error('节点不可用')
      }
      if (conn.id.startsWith('peer-')) {
        throw new Error('不支持跨主机多跳转发请求')
      }
      const input = NodeOperation.parse(p.input)
      if (input.op === 'taskSync') throw new Error('任务账本同步仅限内部节点通道')
      const myId = ensureIdentity().nodeId
      if (p.nodeId === myId) return options.execute(input, { nodeId: myId, name: state.name, isLocalSelf: true })
      const active = selectOptimalRoute(p.nodeId)
      if (!active) throw new Error('节点离线')
      if (!active.workbench) throw new Error('请在对方设备上确认连接')
      if (input.op === 'workbench') {
        let clients = browserSubscribers.get(p.nodeId)
        if (!clients) browserSubscribers.set(p.nodeId, (clients = new Map()))
        clients.set(conn.id, conn)
        const result = await active.call({
          ...input,
          channel: conn.id
        })
        const after = selectOptimalRoute(p.nodeId)
        if (!after || !after.workbench) throw new Error('访问权限已变化')
        return result
      }
      const result = await active.call(input)
      const after = selectOptimalRoute(p.nodeId)
      if (!after || !after.workbench) throw new Error('访问权限已变化')
      if (input.op === 'list') return NodeSnapshot.parse(result)
      if (input.op === 'progress') return NodeProgress.parse(result)
      if (input.op === 'delegate') return NodeDelegateResult.parse(result)
      return true
    }
  }
}
