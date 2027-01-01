import { ResourcePool } from './resource-pool.js'
import { portSocket } from './port.js'
import { validWorkbenchBootId, isRoutedHistoryRead, targetHost, hostParams, hostReply, ptyBase64 } from './host.js'
import {
  consumeLastHubCompatError,
  createHubE2eeSocket,
  getLastHubBuildMismatch,
  hubBrowserAccess,
  isHubClient,
  resolveHubEndpointConfig,
  type HubCompatRuntimeOptions,
  type SocketLike
} from './hub-e2ee.js'
import { workbenchGrantKey, workbenchMeta } from './local-browser.js'
import {
  attachmentMethod,
  encodeRelayRpc,
  unpackAttachment,
  decodeHistoryResponse,
  CHAT_ATTACHMENT_LIMITS,
  randomUuid,
  resourceHost,
  checkCompatChainRange,
  CONTINUITY, DIRECT_PUBLIC, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS, DIRECT, CLIENT_CAPABILITIES, validateHelloResult, requiredRpcCapability, intersectCapabilities,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION,
  COMPAT_STEPS,
  createProtocolCompatError,
  FRAME_KIND,
  FrameDecoder,
  negotiateProtocol,
  normalizeBuildId,
  ProtocolCompatErrorSchema,
  RPC_METHOD,
  RPC_POLICIES,
  runCompatDown,
  runCompatUp,
  WS_CLOSE_CODES,
  createHarborError,
  decodeJsonPayload,
  decodePtyDataPayload,
  encodeFrame,
  encodePtyFencedWritePayload,
  encodePtyFlowPayload,
  encodePtyWritePayload,
  err,
  ok,
  type ChatAttachmentMeta,
  type ChatAttachmentRef,
  type CompatStep,
  type FrameKind,
  type HarborError,
  type LanAccess,
  type ProtocolCompatError,
  type Result,
  validateRpcParams,
  type RequestParams,
  type RequestResults,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type ServerEvent,
  type SessionId,
  type TraceContext
} from '@harbor/contracts'
import { clientTrace, notify, recordClientDiagnostic, recordDelivery } from './diagnostics.js'

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'host_offline'
  | 'revoked'
  | 'auth_failed'
  | 'error'
  | 'unknown'

export interface ProtocolClientConfig {
  readonly wsUrl: string
  readonly token: string
  readonly protocolVersion?: number
  readonly compatSteps?: readonly CompatStep<any, any>[]
  readonly localBuildId?: string
  readonly relayCapabilityRequirements?: Readonly<Record<string, readonly string[]>>
}

export interface ConnectOptions extends Partial<ProtocolClientConfig> {
  readonly reconnecting?: boolean
  readonly force?: boolean
  readonly manual?: boolean
}

export interface HarborHostBridge {
  readonly kind?: string
  readonly getConnectionConfig?: () => Partial<ProtocolClientConfig> | null
  readonly openExternal?: (url: string) => void
}

declare global {
  interface Window {
    __HARBOR_HOST__?: HarborHostBridge
  }
}

interface FetchOptions {
  readonly signal?: AbortSignal
}

export type LocalImageFetchOptions = FetchOptions

export interface ConnectionSnapshot {
  readonly relayQuota?: boolean
  /** Direct WebSocket entries only. Hub paths are reported per authenticated browser. */
  readonly endpointKind?: 'loopback' | 'lan' | 'ws'
  readonly needsLaunch?: boolean
  readonly revoked?: boolean
  readonly lanStopped?: boolean
  readonly hostOffline?: boolean
  readonly authFailed?: boolean
  readonly versionMismatch?: boolean
  readonly compatError?: ProtocolCompatError | null
  readonly buildMismatch?: boolean
  readonly state: ConnectionState
  readonly wsUrl: string
  readonly error: string | null
  readonly serverInfo: Readonly<Record<string, unknown>> | null
}

/**
 * Extracts only validated structured ProtocolCompatError payloads.
 * Never infers version mismatch or upgrade targets from bare close code 4002
 * or error message regexes.
 */
export function extractStructuredCompatError(
  error: Pick<HarborError, 'details'> | null | undefined
): ProtocolCompatError | null {
  const candidate = error?.details?.compatError
  if (!candidate || typeof candidate !== 'object') return null
  const parsed = ProtocolCompatErrorSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export function readLocalBuildId(): string | undefined {
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="harbor-build-id"]')?.getAttribute('content')
    const normalized = normalizeBuildId(meta)
    if (normalized) return normalized
  }
  const injected = (globalThis as { __HARBOR_BUILD_ID__?: unknown }).__HARBOR_BUILD_ID__
  return normalizeBuildId(injected)
}

export function isSameOriginDeploymentWs(wsUrl: string, hubMode: boolean): boolean {
  if (hubMode) return false
  if (workbenchMeta()) return true
  if (typeof location === 'undefined' || !location.host) return false
  try {
    const parsed = new URL(wsUrl)
    return parsed.host.toLowerCase() === location.host.toLowerCase()
  } catch {
    return false
  }
}

export interface PtyDataMessage {
  readonly sessionId: SessionId
  readonly seq: number
  readonly fgPgid: number
  readonly data: Uint8Array
}

export interface RpcCallOptions {
  readonly parent?: TraceContext
  /** Only reads can cancel a pending wait or request a single retry. */
  readonly signal?: AbortSignal
  readonly retry?: boolean
}

interface PendingRpc {
  method: unknown
  finish(result: Result<unknown>, lost?: boolean, responseTrace?: TraceContext): void
}

function policy(method: string) {
  return Object.hasOwn(RPC_POLICIES, method) ? RPC_POLICIES[method as RpcMethod] : undefined
}

const STORAGE_WS_KEY = 'harbor.wsUrl'
const STORAGE_TOKEN_KEY = 'harbor.token'
const DEFAULT_WS_URL = 'ws://127.0.0.1:4311/ws'
const DEFAULT_RPC_TIMEOUT_MS = 15_000

const textEncoder = new TextEncoder()

export function getHostBridge(): HarborHostBridge | undefined {
  return typeof window !== 'undefined' ? window.__HARBOR_HOST__ : undefined
}

export function isLanClient(): boolean {
  if (isHubClient()) return true
  return typeof document !== 'undefined' && !!document.querySelector('meta[name="harbor-access"][content="lan"]')
}

function parseIPv4(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower === '[::1]') return true
  const ipv4 = parseIPv4(lower)
  return ipv4 !== null && ipv4[0] === 127
}

function isPrivateOrCgnatHost(hostname: string): boolean {
  const ipv4 = parseIPv4(hostname)
  if (!ipv4) return false
  const [a, b] = ipv4
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

type EndpointValidation =
  | { readonly ok: true; readonly loopback: boolean }
  | { readonly ok: false; readonly code: 'INVALID_ARGUMENT' | 'UNAUTHORIZED'; readonly reason: string }

function validateEndpoint(url: string): EndpointValidation {
  const trimmed = url.trim()
  if (!trimmed) {
    return { ok: false, code: 'INVALID_ARGUMENT', reason: 'WebSocket URL is required' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, code: 'INVALID_ARGUMENT', reason: 'Invalid WebSocket URL' }
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return { ok: false, code: 'INVALID_ARGUMENT', reason: 'WebSocket URL must use ws:// or wss://' }
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      reason: 'WebSocket URL must not contain embedded credentials'
    }
  }
  if (!parsed.hostname) {
    return { ok: false, code: 'INVALID_ARGUMENT', reason: 'WebSocket URL must include a host' }
  }
  const loopback = isLoopbackHost(parsed.hostname)
  if (parsed.protocol === 'ws:' && !loopback && !isPrivateOrCgnatHost(parsed.hostname)) {
    return {
      ok: false,
      code: 'UNAUTHORIZED',
      reason:
        'Remote WebSocket endpoints must use wss:// (ws:// is only allowed for loopback and private network addresses)'
    }
  }
  return { ok: true, loopback }
}

export function isAllowedEndpoint(url: string): boolean {
  return validateEndpoint(url).ok
}

function isAllowedQueryWsEndpoint(url: string): boolean {
  const res = validateEndpoint(url)
  if (!res.ok) return false
  if (res.loopback) return true
  if (typeof window === 'undefined' || !window.location?.host) return false
  try {
    const parsed = new URL(url.trim())
    const sameHost = parsed.host.toLowerCase() === window.location.host.toLowerCase()
    if (!sameHost) return false
    if (window.location.protocol === 'https:') {
      return parsed.protocol === 'wss:'
    }
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:'
  } catch {
    return false
  }
}

export async function lanAccess(action: 'status' | 'request', name?: string, options?: HubCompatRuntimeOptions): Promise<LanAccess> {
  if (isHubClient()) {
    return hubBrowserAccess(action, name, options)
  }
  if (!isLanClient() || !window.isSecureContext || location.protocol !== 'https:') {
    throw new Error('Trusted HTTPS required')
  }
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 8000)
  try {
    const res = await fetch('/api/access', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: abort.signal,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, name })
    })
    if (!res.ok) throw new Error('Access status unavailable (' + res.status + ')')
    const status = await res.json() as LanAccess
    if (!['unpaired', 'pending', 'authorized', 'denied', 'expired'].includes(status?.state)) {
      throw new Error('Invalid pairing response')
    }
    return status
  } finally {
    clearTimeout(timer)
  }
}

export function readInitialConnectionConfig(): ProtocolClientConfig {
  if (isHubClient()) {
    const endpoint = resolveHubEndpointConfig()
    return { wsUrl: endpoint.hubWsUrl, token: 'e2ee-paired-browser' }
  }
  if (isLanClient()) return { wsUrl: 'wss://' + location.host + '/ws', token: 'paired-browser' }
  const local = workbenchMeta()
  if (local) {
    const key = workbenchGrantKey()
    if (local.content) {
      window.history.replaceState(null, '', '/' + (window.location.hash || ''))
      if (key) {
        if (local.dataset.browser) {
          localStorage.setItem(key + '.browser', local.dataset.browser)
          delete local.dataset.browser
        }
        localStorage.setItem(key, local.content)
      } else sessionStorage.setItem('harbor.local', local.content)
      local.content = ''
    }
    const token = (key ? localStorage.getItem(key) : sessionStorage.getItem('harbor.local')) ?? ''
    // Keep the plugin runtime's tab-local grant in sync.
    if (key) sessionStorage.setItem('harbor.local', token)
    return { wsUrl: 'ws://' + location.host + '/ws', token }
  }
  const hostConfig = getHostBridge()?.getConnectionConfig?.() ?? null
  const hostWs = hostConfig?.wsUrl?.trim()
  const hostToken = hostConfig?.token?.trim()
  const hostHasValidWs = Boolean(hostWs && isAllowedEndpoint(hostWs))
  if (hostHasValidWs && hostToken) {
    return { wsUrl: hostWs!, token: hostToken }
  }

  let wsUrl = DEFAULT_WS_URL
  let token = ''
  if (typeof localStorage !== 'undefined') {
    const storedWs = localStorage.getItem(STORAGE_WS_KEY)
    if (storedWs && isAllowedEndpoint(storedWs)) wsUrl = storedWs
    token = localStorage.getItem(STORAGE_TOKEN_KEY) ?? ''
  }
  let queryChangedWs = false
  if (typeof window !== 'undefined' && window.location) {
    const params = new URLSearchParams(window.location.search)
    const queryWs = params.get('ws')
    const queryToken = params.get('token')
    const queryWsAllowed = Boolean(queryWs && isAllowedQueryWsEndpoint(queryWs))
    // Never forward saved administrator credentials to a target supplied by a link,
    // and never allow URL ?ws= to redirect to non-same-origin / non-loopback hosts.
    if (queryWs && queryWs !== wsUrl && queryWsAllowed) {
      wsUrl = queryWs
      token = ''
      queryChangedWs = true
    }
    if (queryToken && (!queryWs || queryWsAllowed)) {
      token = queryToken
      saveConnectionConfig({ wsUrl, token })
      params.delete('token')
      window.history.replaceState(null, '', window.location.pathname + (params.size ? '?' + params : '') + window.location.hash)
    }
  }
  if (hostHasValidWs) {
    if (hostWs !== wsUrl) token = ''
    wsUrl = hostWs!
  }
  if (hostToken && (hostHasValidWs || (!hostWs && !queryChangedWs))) {
    token = hostToken
  }
  return { wsUrl, token }
}

export function saveConnectionConfig(config: ProtocolClientConfig): void {
  if (isLanClient() || !isAllowedEndpoint(config.wsUrl) || typeof localStorage === 'undefined') return
  localStorage.setItem(STORAGE_WS_KEY, config.wsUrl)
  localStorage.setItem(STORAGE_TOKEN_KEY, config.token)
}

type AttachmentResult = Result<{ blob: Blob; contentType: string; filename?: string }>

export class HarborProtocolClient {
  private readonly attachments = new ResourcePool<AttachmentResult>()
  private resourceLifetime = new AbortController()
  get resourceSignal() { return this.resourceLifetime.signal }

  private resetResources() {
    this.attachments.clear()
    this.resourceLifetime.abort()
    this.resourceLifetime = new AbortController()
  }

  private config: ProtocolClientConfig
  private socket: SocketLike | null = null
  private hubModeActive = false
  private capabilities: readonly string[] = []
  private wireVersion: number
  private readonly localVersion: number
  private readonly compatSteps: readonly CompatStep<any, any>[]
  private readonly decoder = new FrameDecoder()
  private cancelConnect?: () => void
  private inFlightConnect: Promise<Result<ConnectionSnapshot>> | null = null
  private nextRpcId = 1
  private readonly pending = new Map<string, PendingRpc>()
  private readonly ptyListeners = new Set<(msg: PtyDataMessage) => void>()
  private readonly eventListeners = new Set<(event: ServerEvent) => void>()
  private readonly stateListeners = new Set<(snapshot: ConnectionSnapshot) => void>()
  private readonly manualConnectListeners = new Set<() => void>()
  private snapshot: ConnectionSnapshot

  constructor(initialConfig?: Partial<ProtocolClientConfig>, private readonly workbench = false) {
    const defaults = readInitialConnectionConfig()
    this.localVersion = initialConfig?.protocolVersion ?? COMPAT_PROTOCOL_VERSION
    this.capabilities = []
    this.wireVersion = this.localVersion
    this.compatSteps = initialConfig?.compatSteps ?? COMPAT_STEPS
    this.config = {
      wsUrl: initialConfig?.wsUrl ?? defaults.wsUrl,
      token: initialConfig?.token ?? defaults.token,
      ...(initialConfig?.protocolVersion !== undefined ? { protocolVersion: initialConfig.protocolVersion } : {}),
      ...(initialConfig?.compatSteps !== undefined ? { compatSteps: initialConfig.compatSteps } : {}),
      ...(initialConfig?.localBuildId !== undefined ? { localBuildId: initialConfig.localBuildId } : {}),
      ...(initialConfig?.relayCapabilityRequirements !== undefined
        ? { relayCapabilityRequirements: initialConfig.relayCapabilityRequirements }
        : {})
    }
    this.snapshot = {
      state: 'disconnected',
      wsUrl: this.config.wsUrl,
      error: null,
      serverInfo: null
    }
  }

  canUseFinder() {
    if (isLanClient() || typeof navigator === 'undefined' || !/Macintosh/.test(navigator.userAgent)) return false
    try { return isLoopbackHost(new URL(this.getConfig().wsUrl).hostname) } catch { return false }
  }

  async localResource(params: Record<string, string>) {
    if (!this.canUseFinder()) throw Error('Local macOS only')
    try {
      await daemonFetch(this.getConfig(), '/api/local-resource', { method: 'POST', body: new URLSearchParams(params) })
    } catch (error) {
      if (error instanceof Response) {
        let message = ''
        try {
          const data = (await error.json()) as { error?: unknown }
          if (typeof data?.error === 'string' && data.error.trim()) message = data.error.trim()
        } catch {
          // Non-JSON error body
        }
        throw Error(message || `请求失败 (${error.status})`)
      }
      throw error
    }
  }

  getConfig(): ProtocolClientConfig {
    return this.config
  }

  getConnectionSnapshot(): ConnectionSnapshot {
    return this.snapshot
  }

  onManualConnect(listener: () => void): () => void {
    this.manualConnectListeners.add(listener)
    return () => {
      this.manualConnectListeners.delete(listener)
    }
  }

  async connect(override?: ConnectOptions): Promise<Result<ConnectionSnapshot>> {
    const hubMode = isHubClient()
    const isReconnecting = override?.reconnecting === true
    const hasConfigOverride = Boolean(
      override &&
        (override.wsUrl !== undefined ||
          override.token !== undefined ||
          override.protocolVersion !== undefined ||
          override.compatSteps !== undefined ||
          override.localBuildId !== undefined ||
          override.relayCapabilityRequirements !== undefined)
    )
    let nextConfig = this.config
    if (hubMode) {
      nextConfig = readInitialConnectionConfig()
    } else if (isLanClient()) {
      nextConfig = readInitialConnectionConfig()
      if (location.protocol !== 'https:' || !window.isSecureContext) {
        return err(createHarborError('UNAUTHORIZED', 'Trusted HTTPS required'))
      }
    } else if (workbenchMeta()) {
      nextConfig = readInitialConnectionConfig()
    } else if (hasConfigOverride && override) {
      nextConfig = {
        ...this.config,
        wsUrl: override.wsUrl?.trim() || this.config.wsUrl,
        token: override.token ?? this.config.token,
        ...(override.protocolVersion !== undefined ? { protocolVersion: override.protocolVersion } : {}),
        ...(override.compatSteps !== undefined ? { compatSteps: override.compatSteps } : {}),
        ...(override.localBuildId !== undefined ? { localBuildId: override.localBuildId } : {}),
        ...(override.relayCapabilityRequirements !== undefined
          ? { relayCapabilityRequirements: override.relayCapabilityRequirements }
          : {})
      }
    }

    if (override?.manual) {
      for (const listener of [...this.manualConnectListeners]) {
        if (this.manualConnectListeners.has(listener)) {
          notify(listener as (value: undefined) => void, undefined, 'connection')
        }
      }
    }

    const configChanged =
      nextConfig.wsUrl !== this.config.wsUrl || nextConfig.token !== this.config.token
    if (this.inFlightConnect && !configChanged && !override?.force) {
      return this.inFlightConnect
    }

    this.config = nextConfig
    if (!hubMode && !isLanClient() && !workbenchMeta() && hasConfigOverride) {
      saveConnectionConfig(this.config)
    }

    this.closeSocket(false)

    let endpointKind: ConnectionSnapshot['endpointKind']
    if (!isLanClient()) {
      const endpoint = validateEndpoint(this.config.wsUrl)
      if (!endpoint.ok) {
        this.updateSnapshot({ state: 'error', wsUrl: '', error: endpoint.reason, serverInfo: null })
        return err(createHarborError(endpoint.code, endpoint.reason))
      }
      endpointKind = endpoint.loopback ? 'loopback' : 'ws'
    } else if (!hubMode) endpointKind = 'lan'
    if (!this.config.wsUrl) {
      const errorMsg = 'WebSocket URL is required'
      this.updateSnapshot({ state: 'error', wsUrl: '', error: errorMsg, serverInfo: null })
      return err(createHarborError('INVALID_ARGUMENT', errorMsg))
    }

    if (!this.config.token) {
      const errorMsg = 'Open the local workbench with harbor start'
      this.updateSnapshot({
        state: 'disconnected',
        needsLaunch: true,
        wsUrl: this.config.wsUrl,
        error: errorMsg,
        serverInfo: null
      })
      return err(createHarborError('UNAUTHORIZED', errorMsg))
    }

    const hubCompatOptions: HubCompatRuntimeOptions = {
      protocolVersion: this.localVersion,
      compatSteps: this.compatSteps,
      ...(this.config.localBuildId !== undefined ? { localBuildId: this.config.localBuildId } : {}),
      ...(this.config.relayCapabilityRequirements !== undefined
        ? { relayCapabilityRequirements: this.config.relayCapabilityRequirements }
        : {})
    }
    this.hubModeActive = hubMode
    this.capabilities = []
    this.wireVersion = this.localVersion
    let ws: SocketLike
    try {
      ws = hubMode
        ? portSocket() ?? createHubE2eeSocket(hubCompatOptions)
        : (new WebSocket(this.config.wsUrl) as unknown as SocketLike)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Failed to open WebSocket'
      this.updateSnapshot({
        state: 'error',
        wsUrl: this.config.wsUrl,
        error: message,
        serverInfo: null
      })
      return err(createHarborError('UNAVAILABLE', message))
    }

    ws.binaryType = 'arraybuffer'
    this.resetResources()
    this.socket = ws

    let resolveAttempt!: (result: Result<ConnectionSnapshot>) => void
    const attempt = new Promise<Result<ConnectionSnapshot>>((res) => {
      resolveAttempt = res
    })
    this.inFlightConnect = attempt

    // Before onopen there is no pending hello RPC to reject. Own the
    // connection attempt until it settles, including replacement and teardown.
    const cancel = () => settle(err(createHarborError('UNAVAILABLE', 'Connection closed')))
    const settle = (result: Result<ConnectionSnapshot>) => {
      if (this.cancelConnect !== cancel) return
      this.cancelConnect = undefined
      if (this.inFlightConnect === attempt) {
        this.inFlightConnect = null
      }
      clearTimeout(openTimer)
      resolveAttempt(result)
    }
    const openTimer = setTimeout(() => {
      if (this.socket !== ws) return
      const error = createHarborError('TIMEOUT', 'WebSocket connection timed out')
      settle(err(error))
      this.closeSocket(false)
      this.updateSnapshot({ state: 'error', wsUrl: this.config.wsUrl, error: error.message, serverInfo: null })
    }, DEFAULT_RPC_TIMEOUT_MS)
    this.cancelConnect = cancel

    ws.onopen = () => {
      if (this.socket !== ws) return
      clearTimeout(openTimer)
      this.updateSnapshot({
        state: isReconnecting ? 'reconnecting' : 'authenticating',
        wsUrl: this.config.wsUrl,
        error: null,
        serverInfo: null
      })

        if (this.socket !== ws) return
        const localBuildId = normalizeBuildId(this.config.localBuildId) ?? readLocalBuildId()
        const sameOriginDeployment = isSameOriginDeploymentWs(this.config.wsUrl, hubMode)
        const offered = ws.negotiated
          ? intersectCapabilities([...CLIENT_CAPABILITIES, DIRECT, CONTINUITY, DIRECT_PUBLIC, DIRECT_FULL, DIRECT_ROAM, DIRECT_MDNS], ws.negotiated.capabilities).filter(cap =>
            ws.negotiated?.wireVersion === this.localVersion || (cap !== 'attachment-bytes-v1' && cap !== 'history-keys-v1'))
          : [...CLIENT_CAPABILITIES]
        void this.sendRpcInternal<Record<string, unknown>>(
          RPC_METHOD.HELLO,
          {
            compatTag: COMPAT_PROTOCOL_TAG,
            protocolVersion: this.localVersion,
            token: this.config.token,
            clientKind: 'frontend',
            capabilities: offered,
            ...(localBuildId ? { buildId: localBuildId } : {})
          },
          DEFAULT_RPC_TIMEOUT_MS,
          true
        ).then(async (helloRes) => {
          if (this.socket !== ws) return
          if (!helloRes.ok) {
            const compatError = extractStructuredCompatError(helloRes.error)
            const msg = compatError?.message ?? (helloRes.error.message || 'Authentication failed')
            this.updateSnapshot({
              state: 'error',
              wsUrl: this.config.wsUrl,
              error: msg,
              compatError,
              buildMismatch: false,
              ...(compatError ? { versionMismatch: true } : {}),
              serverInfo: null
            })
            settle(err(helloRes.error))
            ws.close(
              compatError ? WS_CLOSE_CODES.PROTOCOL_ERROR : 4001,
              compatError ? 'protocol incompatible' : 'hello failed'
            )
            return
          }
          const checked = validateHelloResult(helloRes.value, this.localVersion, offered)
          if (!checked.ok || (ws.negotiated && (checked.value.wireVersion !== ws.negotiated.wireVersion ||
              (checked.value.maxFrameBytes ?? ws.negotiated.maxFrameBytes) > ws.negotiated.maxFrameBytes))) {
            const compatError = !checked.ok ? checked.error : createProtocolCompatError({
              code: 'INVALID_NEGOTIATION', layer: 'rpc', localVersion: this.localVersion,
              upgradeTarget: 'remote', message: 'RPC hello conflicts with the encrypted channel'
            })
            this.updateSnapshot({
              state: 'error', wsUrl: this.config.wsUrl, error: compatError.message, compatError,
              buildMismatch: false, versionMismatch: true, serverInfo: null
            })
            settle(err(createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })))
            ws.close(4002, 'invalid hello response')
            return
          }
          const serverInfo = helloRes.value
          const remoteBuildId = normalizeBuildId(checked.value.buildId)
          const { protocolVersion: remoteVersion, wireVersion: negotiatedWire } = checked.value
          if (!hubMode && this.localVersion > negotiatedWire) {
            const chainCheck = checkCompatChainRange(negotiatedWire, this.localVersion, this.compatSteps)
            if (!chainCheck.ok) {
              const compatError = createProtocolCompatError({
                code: 'COMPAT_STEP_MISSING',
                layer: 'rpc',
                localVersion: this.localVersion,
                remoteVersion,
                upgradeTarget: 'frontend',
                message: chainCheck.message,
                reason: `missing=${chainCheck.missingFrom}->${chainCheck.missingTo}`
              })
              this.updateSnapshot({
                state: 'error',
                wsUrl: this.config.wsUrl,
                error: compatError.message,
                compatError,
                buildMismatch: false,
                serverInfo: null
              })
              settle(err(createHarborError('INVALID_ARGUMENT', compatError.message, { compatError })))
              ws.close(4002, 'compat step missing')
              return
            }
          }
          this.capabilities = checked.value.capabilities
          this.wireVersion = negotiatedWire
          let buildMismatch = false
          if (hubMode) {
            // In Hub mode, ONLY compare the page buildId against the same-origin Hub
            // that served the page; remote Host B buildIds never trigger a reload prompt.
            buildMismatch = getLastHubBuildMismatch()
          } else if (sameOriginDeployment) {
            if (serverInfo?.buildIdMismatch === true) {
              buildMismatch = true
            } else if (localBuildId && remoteBuildId) {
              const check = negotiateProtocol({
                layer: 'rpc',
                localVersion: this.localVersion,
                remoteVersion,
                localBuildId,
                remoteBuildId,
                sameOriginDeployment: true
              })
              buildMismatch = check.ok && check.value.buildIdMismatch
            }
          }
          this.updateSnapshot({
            state: 'connected',
            endpointKind,
            wsUrl: this.config.wsUrl,
            error: null,
            compatError: null,
            buildMismatch,
            serverInfo
          })
          settle(ok(this.snapshot))
        })
      }

      ws.onmessage = (event) => {
        if (this.socket !== ws) return
        void this.handleIncomingMessage(event.data, ws)
      }

      ws.onerror = () => {
        if (this.socket !== ws) return
        const msg = `Unable to connect to ${this.config.wsUrl}`
        this.rejectAllPending(createHarborError('UNAVAILABLE', 'WebSocket error'))
        this.updateSnapshot({
          state: 'error',
          wsUrl: this.config.wsUrl,
          error: msg,
          compatError: null,
          buildMismatch: false,
          serverInfo: null
        })
        settle(err(createHarborError('UNAVAILABLE', msg)))
      }

      ws.onclose = (event) => {
        if (this.socket !== ws) return
        this.socket = null
        this.resetResources()
        this.decoder.reset()
        // Never infer protocol mismatch from bare close code 4002 or error text regexes.
        const structuredCompatError = hubMode ? consumeLastHubCompatError() : null
        const reason =
          structuredCompatError?.message ||
          event.reason ||
          (this.snapshot.error ?? `Disconnected (code ${event.code})`)
        this.rejectAllPending(createHarborError('UNAVAILABLE', reason))
        const isRevoked = event.code === WS_CLOSE_CODES.REVOKED
        const isLanStopped = event.code === WS_CLOSE_CODES.LAN_STOPPED
        const isHostOffline = event.code === WS_CLOSE_CODES.HOST_OFFLINE
        const isVersionMismatch =
          Boolean(structuredCompatError) ||
          Boolean(this.snapshot.versionMismatch)
        const isAuthFailed =
          !isVersionMismatch &&
          (event.code === WS_CLOSE_CODES.AUTH_FAILED ||
            event.code === WS_CLOSE_CODES.UNAUTHORIZED)
        const preservedCompatError =
          structuredCompatError ?? (isVersionMismatch ? (this.snapshot.compatError ?? null) : null)
        const preservedError = preservedCompatError
          ? (this.snapshot.error || preservedCompatError.message)
          : reason
        if (preservedCompatError) {
          this.updateSnapshot({
            state: 'error',
            wsUrl: this.config.wsUrl,
            error: preservedError,
            compatError: preservedCompatError,
            versionMismatch: true,
            buildMismatch: false,
            serverInfo: null
          })
        } else if (
          this.snapshot.state !== 'error' ||
          isRevoked ||
          isLanStopped ||
          isHostOffline ||
          isAuthFailed ||
          isVersionMismatch
        ) {
          const nextState: ConnectionState = isRevoked
            ? 'revoked'
            : isHostOffline
              ? 'host_offline'
              : isAuthFailed
                ? 'auth_failed'
                : isVersionMismatch
                  ? 'error'
                  : 'disconnected'
          this.updateSnapshot({
            state: nextState,
            wsUrl: this.config.wsUrl,
            needsLaunch: event.code === WS_CLOSE_CODES.UNAUTHORIZED && !!workbenchMeta(),
            revoked: isRevoked,
            lanStopped: isLanStopped,
            ...(event.code === 1008 && event.reason === 'Relay traffic quota exceeded' ? { relayQuota: true } : {}),
            hostOffline: isHostOffline,
            authFailed: isAuthFailed,
            compatError: null,
            buildMismatch: false,
            ...(isVersionMismatch ? { versionMismatch: true } : {}),
            error: (event as { wasClean?: boolean }).wasClean && !isVersionMismatch ? null : reason,
            serverInfo: null
          })
        }
        settle(err(createHarborError('UNAVAILABLE', reason)))
      }

      // Listeners may synchronously cancel or replace this connection.
      this.updateSnapshot({
        state: isReconnecting ? 'reconnecting' : 'connecting',
        wsUrl: this.config.wsUrl,
        error: null,
        compatError: null,
        buildMismatch: false,
        serverInfo: null
      })

      return attempt
    }

  private hasWriteIdentity() {
    const info = this.snapshot.serverInfo
    return !this.workbench || (this.snapshot.state === 'connected' && info?.authenticated === true &&
      validWorkbenchBootId(info.bootId))
  }

  get chatAttachmentsSupported(): boolean {
    return this.snapshot.state === 'connected' && this.snapshot.serverInfo?.chatAttachments === true
  }

  sendAgentTurn(sessionId: SessionId, content: string, options?: {
    interrupt?: boolean
    readonly questionReply?: import('@harbor/contracts').AgentQuestionReply
    enqueue?: boolean
    clientMessageId?: string
    attachments?: readonly ChatAttachmentRef[]
    parent?: TraceContext
  }) {
    return this.call(RPC_METHOD.AGENT_SEND_TURN, {
      sessionId,
      content,
      ...(options?.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
      ...(options?.questionReply ? { questionReply: options.questionReply } : {}),
      ...(options?.enqueue ? { enqueue: true } : {}),
      ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments.map(({ id }) => ({ id })) } : {})
    }, undefined, { parent: options?.parent })
  }

  async uploadChatAttachment(sessionId: SessionId, file: File, options?: FetchOptions): Promise<Result<ChatAttachmentMeta>> {
    if (!this.hasWriteIdentity()) return err(createHarborError('UNAVAILABLE', 'Host identity unavailable'))
    const owner = this.socket
    try {
      if (resourceHost(sessionId) || isHubClient()) {
        const id = randomUuid()
        const chunk = 256 * 1024
        for (let offset = 0; offset < file.size; offset += chunk) {
          const bytes = new Uint8Array(await file.slice(offset,offset+chunk).arrayBuffer())
          options?.signal?.throwIfAborted()
          if (owner !== this.socket) throw Error('Connection changed')
          const reply = await this.call<ChatAttachmentMeta | null>('attachment.upload', {
            sessionId, id, offset, data: this.hubModeActive && this.capabilities.includes('attachment-bytes-v1') ? bytes : ptyBase64(bytes), final:offset+chunk >= file.size,
            name:file.name, mimeType:file.type
          }, undefined, {signal:options?.signal})
          if (!reply.ok) return reply
          if (reply.value) return ok(reply.value)
        }
        throw Error()
      }
      const response = await daemonFetch(this.config, '/api/sessions/' + encodeURIComponent(sessionId) + '/attachments', {
        method: 'POST', body: file, signal: options?.signal,
        headers: {
          'X-Attachment-Name': encodeURIComponent(file.name),
          'Content-Type': file.type || 'application/octet-stream'
        }
      })
      const meta = await response.json() as ChatAttachmentMeta
      options?.signal?.throwIfAborted()
      return ok(meta)
    } catch (error) {
      const details = error instanceof Response ? { status: error.status } : undefined
      return err(createHarborError('UNAVAILABLE', 'Attachment upload failed', details))
    }
  }

  async fetchChatAttachment(sessionId: SessionId, attachmentId: string, options?: FetchOptions):
    Promise<AttachmentResult> {
    try {
      return await this.attachments.read(JSON.stringify([sessionId, attachmentId]), options?.signal,
        signal => this.readAttachment(sessionId, attachmentId, { signal }))
    } catch {
      return err(createHarborError('UNAVAILABLE', 'Attachment unavailable'))
    }
  }

  private async readAttachment(sessionId: SessionId, attachmentId: string, options: FetchOptions): Promise<AttachmentResult> {
    try {
      if (resourceHost(sessionId) || isHubClient()) {
        const chunks: BlobPart[] = []
        let offset = 0
        while (offset < CHAT_ATTACHMENT_LIMITS.file) {
          options?.signal?.throwIfAborted()
          const reply = await this.call<{meta:ChatAttachmentMeta;data:string | Uint8Array}>('attachment.read',
            {sessionId,id:attachmentId,offset},undefined,{signal:options?.signal})
          if (!reply.ok) return reply
          const {meta,data} = reply.value
          const bytes = typeof data === 'string' ? Uint8Array.from(atob(data), c=>c.charCodeAt(0)) : new Uint8Array(data)
          if (!bytes.length || meta.id!==attachmentId || meta.size>CHAT_ATTACHMENT_LIMITS.file) throw Error()
          chunks.push(bytes)
          offset += bytes.length
          if (offset === meta.size) return ok({blob:new Blob(chunks,{type:meta.mimeType}),
            contentType:meta.mimeType,filename:meta.name})
        }
        throw Error()
      }
      const path = '/api/sessions/' + encodeURIComponent(sessionId) + '/attachments/' + encodeURIComponent(attachmentId)
      const response = await daemonFetch(this.config, path, { method: 'GET', signal: options?.signal })
      const encoded = response.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
      const blob = await response.blob()
      options?.signal?.throwIfAborted()
      const contentType = response.headers.get('content-type') ?? blob.type
      return ok({ blob, contentType, filename: encoded ? decodeURIComponent(encoded) : undefined })
    } catch {
      return err(createHarborError('UNAVAILABLE', 'Attachment unavailable'))
    }
  }

  disconnect(): void {
    this.closeSocket(true)
  }

  /** Lightweight liveness check for foreground wakeup without interrupting a healthy socket. */
  async probe(timeoutMs = 5_000): Promise<boolean> {
    if (!this.isSocketWritable()) return false
    const socket = this.socket
    if (!socket) return false
    if (socket.probe) {
      const alive = await socket.probe(timeoutMs)
      return alive && this.socket === socket && this.isSocketWritable()
    }
    const res = await this.call(RPC_METHOD.WORKSPACE_LIST, undefined, timeoutMs)
    return res.ok && this.socket === socket
  }

  /** Migrated v1 methods bind the argument and response to the method name. */
  request<M extends keyof RequestResults>(
    method: M, params: RequestParams<M>, options?: RpcCallOptions & { timeoutMs?: number }
  ): Promise<Result<RequestResults[M]>> {
    if (!validateRpcParams(method, params)) {
      return Promise.resolve(err(createHarborError('INVALID_ARGUMENT', 'Invalid RPC parameters')))
    }
    const { timeoutMs, ...rest } = options ?? {}
    return this.call<RequestResults[M]>(method, params, timeoutMs, rest)
  }

  async callHost<T>(host:string, method:string, params?:unknown, timeoutMs?:number, options?:RpcCallOptions):Promise<Result<T>> {
    if(!host) return this.callDirect<T>(method,params,timeoutMs,options)
    let input
    try {
      input={op:'workbench',method,params:hostParams(host,params,method)}
    } catch {
      return err(createHarborError('INVALID_ARGUMENT','不能跨主机操作资源'))
    }
    // Only this wrapper knows the actual method. Raw node.call (including nested
    // calls) never inherits read semantics from caller-controlled payloads.
    const historyRead = isRoutedHistoryRead(host, method, input.params)
    const reply = await this.callDirect<RpcResponse>('node.call', { nodeId: host, input },
      timeoutMs ?? policy(method)?.timeoutMs, options, historyRead)
    if(!reply.ok)return reply
    if(reply.value?.error)return err(reply.value.error)
    if(!reply.value || !('result' in reply.value))return err(createHarborError('UNAVAILABLE','无效的主机响应'))
    return ok(hostReply(host,reply.value.result) as T)
  }

  async call<TResult = unknown>(
    method: RpcMethod | string,
    params?: unknown,
    timeoutMs = policy(method)?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    options?: RpcCallOptions
  ): Promise<Result<TResult>> {
    const host = targetHost(params, method)
    if (host) return this.callHost<TResult>(host, method, params, timeoutMs, options)
    return this.callDirect<TResult>(method, params, timeoutMs, options)
  }

  private async callDirect<TResult = unknown>(
    method: RpcMethod | string,
    params?: unknown,
    timeoutMs = policy(method)?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
    options?: RpcCallOptions,
    routedRead = false
  ): Promise<Result<TResult>> {
    const socket = this.socket
    const retry = options?.retry && (routedRead || policy(method)?.readonly) && method !== RPC_METHOD.DIAGNOSTICS_READ
    const parent = options?.parent ?? (retry ? clientTrace() : undefined)
    const send = () => this.sendRpcInternal<TResult>(method, params, timeoutMs, false, parent, options?.signal, routedRead)
    const first = await send()
    if (!first.ok && retry && !options?.signal?.aborted && this.socket === socket && this.isSocketWritable() &&
        (first.error.code === 'TIMEOUT' || first.error.code === 'UNAVAILABLE')) return send()
    return first
  }

  private sendPty(sessionId: SessionId, kind: FrameKind, name: string, payload: () => Uint8Array): Result<void> {
    if (!this.hasWriteIdentity() || !this.isSocketWritable()) {
      return err(createHarborError('UNAVAILABLE', 'WebSocket is not connected'))
    }
    if (!this.capabilities.includes('binary-frames') ||
        (kind === FRAME_KIND.PTY_FENCED_WRITE && !this.capabilities.includes('fenced-write'))) {
      return err(createHarborError('UNAVAILABLE', 'Terminal capability not negotiated'))
    }
    let framed
    try {
      framed = encodeFrame(kind, payload())
    } catch {
      return err(createHarborError('INVALID_ARGUMENT', 'Invalid PTY payload'))
    }
    if (!framed.ok) return framed
    try {
      this.socket!.send(framed.value)
    } catch {
      return err(createHarborError('UNAVAILABLE', 'Failed to enqueue PTY frame'))
    }
    recordClientDiagnostic({ source: 'client', target: 'server', name, phase: 'stream', sessionId })
    return ok(undefined)
  }

  private remoteInput(method:string, sessionId:string, params:Record<string,unknown>) {
    if(!this.hasWriteIdentity() || !this.isSocketWritable())return err(createHarborError('UNAVAILABLE','连接已断开'))
    void this.call(method,{sessionId,...params}).then(reply=>{
      if(!reply.ok)recordClientDiagnostic({source:'client',target:'server',name:method,phase:'failed',sessionId,code:reply.error.code})
    })
    return ok(undefined)
  }

  sendPtyWrite(sessionId: SessionId, data: Uint8Array | string): Result<void> {
    if(resourceHost(sessionId))return this.remoteInput('pty.write',sessionId,{data:ptyBase64(data)})
    return this.sendPty(sessionId, FRAME_KIND.PTY_WRITE, 'pty.write', () =>
      encodePtyWritePayload(sessionId, typeof data === 'string' ? textEncoder.encode(data) : data))
  }

  sendPtyFencedWrite(
    sessionId: SessionId,
    expectedFgPgid: number,
    data: Uint8Array | string
  ): Result<void> {
    if(resourceHost(sessionId))return this.remoteInput('pty.fencedWrite',sessionId,{expectedFgPgid,data:ptyBase64(data)})
    return this.sendPty(sessionId, FRAME_KIND.PTY_FENCED_WRITE, 'pty.fencedWrite', () =>
      encodePtyFencedWritePayload(sessionId, expectedFgPgid, typeof data === 'string' ? textEncoder.encode(data) : data))
  }

  sendPtyFlow(sessionId: SessionId, action: 'pause' | 'resume'): Result<void> {
    if(resourceHost(sessionId))return this.remoteInput('pty.flow',sessionId,{action})
    return this.sendPty(sessionId, FRAME_KIND.PTY_FLOW, 'pty.flow', () => encodePtyFlowPayload(sessionId, action))
  }

  onPtyData(listener: (msg: PtyDataMessage) => void): () => void {
    this.ptyListeners.add(listener)
    return () => {
      this.ptyListeners.delete(listener)
    }
  }

  onServerEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onConnectionState(listener: (snapshot: ConnectionSnapshot) => void): () => void {
    this.stateListeners.add(listener)
    notify(listener, this.snapshot, 'connection')
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  private isSocketWritable(): boolean {
    return (
      this.socket !== null &&
      this.socket.readyState === WebSocket.OPEN &&
      this.snapshot.state === 'connected'
    )
  }

  private sendRpcInternal<TResult>(
    method: string,
    params: unknown,
    timeoutMs: number,
    allowDuringAuth: boolean,
    parent?: TraceContext,
    signal?: AbortSignal,
    routedRead = false
  ): Promise<Result<TResult>> {
    const required = requiredRpcCapability(method, params)
    if (required && !this.capabilities.includes(required)) {
      return Promise.resolve(err(createHarborError('UNAVAILABLE', 'RPC capability not negotiated')))
    }
    const read = routedRead || policy(method)?.readonly === true
    if (!read && !this.hasWriteIdentity()) {
      return Promise.resolve(err(createHarborError('UNAVAILABLE', 'Host identity unavailable')))
    }
    const cancel = read ? signal : undefined
    const id = `rpc-${this.nextRpcId++}`
    const trace = method === RPC_METHOD.DIAGNOSTICS_READ ? undefined : clientTrace(parent)
    const start = Date.now()
    const record = (phase: 'request' | 'sent' | 'received' | 'completed' | 'failed', error?: HarborError,
      responseTrace?: TraceContext) => {
      if (!trace) return
      try {
        const keys = params as Record<string, unknown> | undefined
        recordClientDiagnostic({
          trace: responseTrace ?? trace, name: method, rpcId: id, phase,
          source: phase === 'received' ? 'server' : 'client',
          target: phase === 'received' ? 'client' : 'server',
          sessionId: typeof keys?.sessionId === 'string' ? keys.sessionId : undefined,
          workspaceId: typeof keys?.workspaceId === 'string' ? keys.workspaceId : undefined,
          approvalId: method === RPC_METHOD.AGENT_APPROVE && typeof keys?.requestId === 'string' ? keys.requestId : undefined,
          ...(phase === 'failed' || phase === 'completed' ? {
            durationMs: Date.now() - start, code: error?.code,
            outcome: !error ? 'ok' : error.code === 'OUTCOME_UNKNOWN' ? 'unknown' :
              error.code === 'CANCELLED' ? 'cancelled' : 'error'
          } : {})
        })
      } catch {
        // Application-supplied parameter accessors are not trusted observers.
      }
    }
    const reject = (error: HarborError) => {
      record('failed', error)
      return Promise.resolve(err(error))
    }
    record('request')
    if (cancel?.aborted) return reject(createHarborError('CANCELLED', 'Read cancelled'))
    const ws = this.socket
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return reject(createHarborError('UNAVAILABLE', 'Not connected to daemon'))
    }
    if (!allowDuringAuth && this.snapshot.state !== 'connected') {
      return reject(createHarborError('UNAVAILABLE', 'Daemon handshake not yet complete'))
    }

    const request: RpcRequest = { id, method, params, trace }
    let wirePayload: unknown = request
    if (!allowDuringAuth && !this.hubModeActive && this.localVersion > this.wireVersion) {
      try {
        wirePayload = runCompatDown<unknown>(request, this.localVersion, this.wireVersion, this.compatSteps)
      } catch (error) {
        const compatError = createProtocolCompatError({
          code: 'COMPAT_STEP_MISSING',
          layer: 'rpc',
          localVersion: this.localVersion,
          remoteVersion: this.wireVersion,
          upgradeTarget: 'frontend',
          message: error instanceof Error ? error.message : 'Outbound RPC compat transform failed'
        })
        return reject(createHarborError('INVALID_ARGUMENT', compatError.message, { compatError }))
      }
    }
    let encoded
    try {
      encoded = encodeRelayRpc(wirePayload, false, this.hubModeActive &&
        this.capabilities.includes('attachment-bytes-v1') && attachmentMethod(request) === 'attachment.upload')
    } catch {
      return reject(createHarborError('INVALID_ARGUMENT', 'RPC request is not serializable'))
    }
    if (!encoded.ok) return reject(encoded.error)

    return new Promise<Result<TResult>>((resolve) => {
      const finish: PendingRpc['finish'] = (result, lost, responseTrace) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        cancel?.removeEventListener('abort', abort)
        if (responseTrace) record('received', undefined, responseTrace)
        if (!result.ok && !read && (lost || result.error.code === 'TIMEOUT')) {
          result = err(createHarborError('OUTCOME_UNKNOWN',
            'Result unknown. Check the latest state before trying again.'))
        }
        if (result.ok) record('completed')
        else record('failed', result.error)
        resolve(result as Result<TResult>)
      }
      const abort = () => finish(err(createHarborError('CANCELLED', 'Read cancelled')))
      const timer = setTimeout(() => finish(err(createHarborError('TIMEOUT', `RPC ${method} timed out`)), true), timeoutMs)
      this.pending.set(id, { finish, method: attachmentMethod(request) })
      cancel?.addEventListener('abort', abort, { once: true })
      if (cancel?.aborted) return abort()

      try {
        ws.send(encoded.value)
        record('sent')
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : 'Failed to send RPC frame'
        finish(err(createHarborError(cause instanceof RangeError ? 'BACKPRESSURE' : 'UNAVAILABLE', message)))
      }
    })
  }

  private async handleIncomingMessage(raw: unknown, source: SocketLike): Promise<void> {
    let bytes: Uint8Array
    if (raw instanceof ArrayBuffer) {
      bytes = new Uint8Array(raw)
    } else if (raw instanceof Uint8Array) {
      bytes = raw
    } else if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      bytes = new Uint8Array(await raw.arrayBuffer())
    } else {
      return
    }

    if (this.socket !== source) return
    const decoded = this.decoder.push(bytes)
    if (!decoded.ok) {
      this.closeSocket(false, decoded.error)
      this.updateSnapshot({
        state: 'error',
        wsUrl: this.config.wsUrl,
        error: decoded.error.message,
        serverInfo: null
      })
      return
    }

    for (const frame of decoded.value) {
      if (this.socket !== source) break
      switch (frame.kind) {
        case FRAME_KIND.ATTACHMENT_RES:
        case FRAME_KIND.HISTORY_KEYS: {
          const attachment = frame.kind === FRAME_KIND.ATTACHMENT_RES
          try {
            if (!this.hubModeActive || !this.capabilities.includes(attachment ? 'attachment-bytes-v1' : 'history-keys-v1')) throw Error()
            const response = (attachment ? unpackAttachment(frame.payload, true, true)
              : decodeHistoryResponse(frame.payload, source.negotiated?.maxFrameBytes ?? 0)) as unknown as RpcResponse
            const pending = this.pending.get(response.id)
            if (!pending) break
            if (attachment ? pending.method !== 'attachment.read' :
                pending.method !== RPC_METHOD.AGENT_HISTORY && pending.method !== RPC_METHOD.AGENT_SUBSCRIBE) throw Error()
            pending.finish(ok(response.result), false, response.trace)
          } catch {
            this.closeSocket(false, createHarborError('INVALID_ARGUMENT', 'Invalid compact response'))
            this.updateSnapshot({ state: 'error', wsUrl: this.config.wsUrl, error: 'Invalid compact response', serverInfo: null })
            return
          }
          break
        }
        case FRAME_KIND.CTRL_RPC_RES: {
          const parsed = decodeJsonPayload<unknown>(frame.payload)
          if (!parsed.ok || !parsed.value) continue
          let upgraded: unknown = parsed.value
          if (!this.hubModeActive && this.localVersion > this.wireVersion) {
            try {
              upgraded = runCompatUp<unknown>(parsed.value, this.wireVersion, this.localVersion, this.compatSteps)
            } catch (error) {
              const compatError = createProtocolCompatError({
                code: 'COMPAT_STEP_MISSING',
                layer: 'rpc',
                localVersion: this.localVersion,
                remoteVersion: this.wireVersion,
                upgradeTarget: 'frontend',
                message: error instanceof Error ? error.message : 'Inbound RPC compat transform failed'
              })
              this.closeSocket(false, createHarborError('INVALID_ARGUMENT', compatError.message, { compatError }))
              this.updateSnapshot({
                state: 'error',
                wsUrl: this.config.wsUrl,
                error: compatError.message,
                compatError,
                buildMismatch: false,
                serverInfo: null
              })
              return
            }
          }
          const res = upgraded as RpcResponse
          if (typeof res.id !== 'string') continue
          const pending = this.pending.get(res.id)
          if (!pending) continue
          pending.finish(res.error ? err(res.error) : ok(res.result), false, res.trace)
          break
        }
        case FRAME_KIND.CTRL_EVENT: {
          const parsed = decodeJsonPayload<unknown>(frame.payload)
          if (!parsed.ok) continue
          let upgradedEvent: unknown = parsed.value
          if (!this.hubModeActive && this.localVersion > this.wireVersion) {
            try {
              upgradedEvent = runCompatUp<unknown>(parsed.value, this.wireVersion, this.localVersion, this.compatSteps)
            } catch (error) {
              const compatError = createProtocolCompatError({
                code: 'COMPAT_STEP_MISSING',
                layer: 'rpc',
                localVersion: this.localVersion,
                remoteVersion: this.wireVersion,
                upgradeTarget: 'frontend',
                message: error instanceof Error ? error.message : 'Inbound event compat transform failed'
              })
              this.closeSocket(false, createHarborError('INVALID_ARGUMENT', compatError.message, { compatError }))
              this.updateSnapshot({
                state: 'error',
                wsUrl: this.config.wsUrl,
                error: compatError.message,
                compatError,
                buildMismatch: false,
                serverInfo: null
              })
              return
            }
          }
          const event = upgradedEvent as ServerEvent
          recordDelivery(event)
          for (const listener of [...this.eventListeners]) {
            if (this.socket !== source) break
            if (this.eventListeners.has(listener)) notify(listener, event, 'event.listener', event?.trace)
          }
          break
        }
        case FRAME_KIND.PTY_DATA: {
          const parsed = decodePtyDataPayload(frame.payload)
          if (!parsed.ok) continue
          recordClientDiagnostic({
            source: 'server', target: 'client', name: 'pty.data', phase: 'stream',
            sessionId: parsed.value.sessionId, seq: parsed.value.seq
          })
          for (const listener of [...this.ptyListeners]) {
            if (this.socket !== source) break
            if (this.ptyListeners.has(listener)) notify(listener, parsed.value, 'pty.data')
          }
          break
        }
        default:
          break
      }
    }
  }

  private closeSocket(emitDisconnected: boolean, error?: HarborError): void {
    const prev = this.socket
    this.socket = null
    this.resetResources()
    this.inFlightConnect = null
    this.cancelConnect?.()
    this.decoder.reset()
    this.rejectAllPending(error ?? createHarborError('UNAVAILABLE', 'Connection closed'))
    if (prev && (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING)) {
      prev.close(1000, 'client disconnect')
    }
    if (emitDisconnected) {
      this.updateSnapshot({
        state: 'disconnected',
        wsUrl: this.config.wsUrl,
        error: null,
        serverInfo: null
      })
    }
  }

  private rejectAllPending(error: HarborError): void {
    for (const entry of [...this.pending.values()]) entry.finish(err(error), true)
  }

  private updateSnapshot(next: ConnectionSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.stateListeners]) {
      if (this.snapshot !== next) break
      if (this.stateListeners.has(listener)) notify(listener, next, 'connection')
    }
  }
}

export function buildLocalImagePreviewUrl(
  config: ProtocolClientConfig,
  localPath: string
): string | null {
  if (isHubClient()) return null
  const wsUrl = config.wsUrl.trim()
  const token = config.token.trim()
  const trimmedPath = localPath.trim()
  if (!wsUrl || !token || !trimmedPath) return null
  // Query ?token= auth is deprecated; non-LAN clients must use fetchLocalImageBlobUrl with Authorization: Bearer.
  if (!isLanClient()) return null
  try {
    const parsed = new URL(wsUrl)
    const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    const httpUrl = new URL('/api/local-image', `${protocol}//${parsed.host}`)
    httpUrl.searchParams.set('path', trimmedPath)
    if (httpUrl.origin !== location.origin) return null
    return httpUrl.toString()
  } catch {
    return null
  }
}

async function daemonFetch(
  config: ProtocolClientConfig, path: string, init: RequestInit & { headers?: Record<string, string> }
) {
  const wsUrl = config.wsUrl.trim()
  const token = config.token.trim()
  const lan = isLanClient()
  if (!token || (!lan && !isAllowedEndpoint(wsUrl))) throw new Error('Invalid daemon endpoint')
  const parsed = new URL(wsUrl)
  const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
  const url = new URL(path, protocol + '//' + parsed.host)
  if (lan && url.origin !== location.origin) throw new Error('Invalid LAN origin')
  init.signal?.throwIfAborted()
  const response = await fetch(url.toString(), {
    ...init, cache: 'no-store', redirect: 'error',
    ...(lan
      ? { credentials: 'same-origin' as const }
      : { headers: { ...init.headers, Authorization: 'Bearer ' + token } })
  })
  init.signal?.throwIfAborted()
  if (!response.ok) throw response
  return response
}

export async function fetchLocalImageBlobUrl(
  config: ProtocolClientConfig,
  localPath: string,
  options?: LocalImageFetchOptions
): Promise<string | null> {
  if (!localPath.trim() || isHubClient()) return null
  try {
    const query = new URLSearchParams({ path: localPath.trim() })
    const response = await daemonFetch(config, '/api/local-image?' + query, {
      method: 'GET', signal: options?.signal
    })
    const headerMime =
      response.headers?.get?.('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (headerMime && !headerMime.startsWith('image/')) return null
    const blob = await response.blob()
    if (options?.signal?.aborted) return null
    const blobMime = blob.type.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!headerMime && !blobMime.startsWith('image/')) return null
    if (blobMime && !blobMime.startsWith('image/')) return null
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

export function createProtocolClient(
  initialConfig?: Partial<ProtocolClientConfig>
): HarborProtocolClient {
  return new HarborProtocolClient(initialConfig)
}

export const sharedProtocolClient = new HarborProtocolClient(undefined, true)
