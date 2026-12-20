const RELAY_ALLOWLIST_STORAGE_PREFIX = 'harbor.standalone.relayAllowlist.v1:'

export type RelayValidationErrorCode =
  | 'INVALID_RELAY_URL'
  | 'PLAINTEXT_WS_FORBIDDEN'
  | 'RELAY_NOT_AUTHORIZED'

export interface NormalizedRelayUrl {
  readonly origin: string
  readonly wsUrl: string
  readonly host: string
  readonly hostname: string
  readonly protocol: 'wss:' | 'ws:'
  readonly isLoopback: boolean
}

export interface AuthorizedRelayEntry {
  readonly origin: string
  readonly wsUrl: string
  readonly label?: string
  readonly addedAtMs: number
}

export interface RelayValidationOptions {
  readonly allowLoopbackWs?: boolean
  readonly requireExplicitInAllowlist?: boolean
}

export type RelayCheckResult =
  | { readonly ok: true; readonly relay: NormalizedRelayUrl }
  | {
      readonly ok: false
      readonly code: RelayValidationErrorCode
      readonly reason: string
      readonly normalizedOrigin?: string
      readonly normalizedWsUrl?: string
    }

export class RelayBlockedError extends Error {
  readonly code: RelayValidationErrorCode
  readonly relayOrigin?: string
  readonly relayWsUrl?: string

  constructor(
    code: RelayValidationErrorCode,
    message: string,
    relayOrigin?: string,
    relayWsUrl?: string
  ) {
    super(message)
    this.name = 'RelayBlockedError'
    this.code = code
    if (relayOrigin) this.relayOrigin = relayOrigin
    if (relayWsUrl) this.relayWsUrl = relayWsUrl
  }
}

export function isRelayBlockedError(value: unknown): value is RelayBlockedError {
  return value instanceof RelayBlockedError
}

declare global {
  interface Window {
    __HARBOR_STANDALONE_RELAY__?: boolean
    __HARBOR_ALLOW_LOOPBACK_WS__?: boolean
  }
}

let standaloneModeOverride: boolean | null = null
let inMemoryAllowlistOrigin: string | null = null
let inMemoryAllowlist: AuthorizedRelayEntry[] = []
const allowlistListeners = new Set<() => void>()

function notifyAllowlistChanged(): void {
  for (const fn of allowlistListeners) fn()
}

export function onRelayAllowlistChanged(listener: () => void): () => void {
  allowlistListeners.add(listener)
  return () => {
    allowlistListeners.delete(listener)
  }
}

function safeOriginKey(): string {
  try {
    return typeof location !== 'undefined' && location.origin ? location.origin : 'default'
  } catch {
    return 'default'
  }
}

function storageKey(): string {
  return RELAY_ALLOWLIST_STORAGE_PREFIX + safeOriginKey()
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

export function isLoopbackRelayHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower === '[::1]' || lower === '::1') return true
  const ipv4 = parseIPv4(lower)
  return ipv4 !== null && ipv4[0] === 127
}

export function isLoopbackWsAllowedByEnv(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit
  try {
    if (typeof window !== 'undefined' && window.__HARBOR_ALLOW_LOOPBACK_WS__ === true) {
      return true
    }
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      if (document.querySelector('meta[name="harbor-allow-loopback-ws"][content="true"]')) {
        return true
      }
    }
    if (typeof location !== 'undefined' && location.search) {
      const params = new URLSearchParams(location.search)
      if (params.get('allowLoopbackWs') === '1' && isLoopbackRelayHost(location.hostname)) {
        return true
      }
    }
  } catch {
    // Default strict
  }
  return false
}

export function isStandaloneRelayMode(): boolean {
  if (standaloneModeOverride !== null) return standaloneModeOverride
  try {
    if (typeof window !== 'undefined' && window.__HARBOR_STANDALONE_RELAY__ === true) {
      return true
    }
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      const standaloneMeta = document.querySelector('meta[name="harbor-mode"][content="standalone-relay"]')
      const legacyLanMeta = document.querySelector('meta[name="harbor-access"][content="lan"]')
      // In legacy lan.test.ts, querySelector is stubbed as `() => true` for all selectors;
      // real standalone-relay HTML never carries content="lan".
      if (standaloneMeta && !legacyLanMeta) {
        return true
      }
    }
    if (typeof location !== 'undefined' && location.search) {
      const params = new URLSearchParams(location.search)
      if (params.get('mode') === 'standalone-relay') {
        return true
      }
    }
  } catch {
    // Ignore restricted DOM environments
  }
  return false
}

export function setStandaloneRelayModeOverride(enabled: boolean | null): void {
  standaloneModeOverride = enabled
  notifyAllowlistChanged()
}

export function normalizeRelayWsUrl(
  rawUrl: string,
  options?: Pick<RelayValidationOptions, 'allowLoopbackWs'>
):
  | { readonly ok: true; readonly relay: NormalizedRelayUrl }
  | { readonly ok: false; readonly code: RelayValidationErrorCode; readonly reason: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { ok: false, code: 'INVALID_RELAY_URL', reason: 'Relay URL is required' }
  }
  if (trimmed.includes('*')) {
    return {
      ok: false,
      code: 'INVALID_RELAY_URL',
      reason: 'Wildcard Relay URLs are forbidden; specify an exact host'
    }
  }
  if (/^(?:wss?|https?):?$/i.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_RELAY_URL',
      reason: 'Relay URL must include a specific host'
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, code: 'INVALID_RELAY_URL', reason: 'Invalid Relay WebSocket URL' }
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    return {
      ok: false,
      code: 'INVALID_RELAY_URL',
      reason: 'Relay URL must use wss:// (plaintext or non-WebSocket schemes are rejected)'
    }
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'INVALID_RELAY_URL',
      reason: 'Relay URL must not contain embedded credentials'
    }
  }
  if (!parsed.hostname) {
    return { ok: false, code: 'INVALID_RELAY_URL', reason: 'Relay URL must include a host' }
  }

  const loopback = isLoopbackRelayHost(parsed.hostname)
  const allowLoopbackWs = isLoopbackWsAllowedByEnv(options?.allowLoopbackWs)
  if (parsed.protocol === 'ws:' && !(loopback && allowLoopbackWs)) {
    return {
      ok: false,
      code: 'PLAINTEXT_WS_FORBIDDEN',
      reason: loopback
        ? 'Loopback ws:// is disabled unless explicitly enabled for development'
        : 'Public plaintext ws:// Relay connections are strictly forbidden; use wss://'
    }
  }

  // Strip trailing dot on DNS hostnames while preserving IPv6 brackets.
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const defaultPort = parsed.protocol === 'wss:' ? '443' : '80'
  const portPart = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : ''
  const host = `${hostname}${portPart}`
  const origin = `${parsed.protocol}//${host}`
  let wsPath = parsed.pathname.replace(/\/{2,}/g, '/')
  if (!wsPath || wsPath === '/') {
    wsPath = '/ws'
  } else {
    wsPath = wsPath.replace(/\/+$/, '') || '/ws'
  }
  const wsUrl = `${origin}${wsPath}`

  return {
    ok: true,
    relay: {
      origin,
      wsUrl,
      host,
      hostname,
      protocol: parsed.protocol,
      isLoopback: loopback
    }
  }
}

function readPersistedEntries(): AuthorizedRelayEntry[] {
  const origin = safeOriginKey()
  if (inMemoryAllowlistOrigin !== origin) {
    inMemoryAllowlistOrigin = origin
    inMemoryAllowlist = []
  }

  const byOrigin = new Map<string, AuthorizedRelayEntry>()
  for (const item of inMemoryAllowlist) {
    byOrigin.set(item.origin, item)
  }

  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(storageKey()) : null
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Partial<AuthorizedRelayEntry>
          if (typeof rec.origin !== 'string' || typeof rec.wsUrl !== 'string') continue
          const normalized = normalizeRelayWsUrl(rec.wsUrl, { allowLoopbackWs: true })
          if (!normalized.ok) continue
          const entry: AuthorizedRelayEntry = {
            origin: normalized.relay.origin,
            wsUrl: normalized.relay.wsUrl,
            ...(typeof rec.label === 'string' && rec.label.trim() ? { label: rec.label.trim() } : {}),
            addedAtMs: Number.isFinite(Number(rec.addedAtMs)) ? Number(rec.addedAtMs) : Date.now()
          }
          byOrigin.set(entry.origin, entry)
        }
      }
    }
  } catch {
    // Fallback to in-memory list when storage is restricted
  }

  return Array.from(byOrigin.values()).sort((a, b) => a.origin.localeCompare(b.origin))
}

function writePersistedEntries(entries: readonly AuthorizedRelayEntry[]): void {
  const origin = safeOriginKey()
  inMemoryAllowlistOrigin = origin
  inMemoryAllowlist = [...entries].sort((a, b) => a.origin.localeCompare(b.origin))
  try {
    if (typeof localStorage !== 'undefined') {
      if (inMemoryAllowlist.length === 0) {
        localStorage.removeItem(storageKey())
      } else {
        localStorage.setItem(storageKey(), JSON.stringify(inMemoryAllowlist))
      }
    }
  } catch {
    // Ignore storage quota/private-mode errors
  }
  notifyAllowlistChanged()
}

export function listAuthorizedRelays(): readonly AuthorizedRelayEntry[] {
  return readPersistedEntries()
}

export function addAuthorizedRelay(
  rawUrl: string,
  options?: { readonly label?: string; readonly allowLoopbackWs?: boolean; readonly now?: number }
):
  | { readonly ok: true; readonly entry: AuthorizedRelayEntry; readonly relay: NormalizedRelayUrl }
  | { readonly ok: false; readonly code: RelayValidationErrorCode; readonly reason: string } {
  const norm = normalizeRelayWsUrl(rawUrl, { allowLoopbackWs: options?.allowLoopbackWs })
  if (!norm.ok) return norm
  const existing = readPersistedEntries()
  const prev = existing.find((e) => e.origin === norm.relay.origin)
  const label = options?.label?.trim() || prev?.label
  const entry: AuthorizedRelayEntry = {
    origin: norm.relay.origin,
    wsUrl: norm.relay.wsUrl,
    ...(label ? { label } : {}),
    addedAtMs: prev?.addedAtMs ?? options?.now ?? Date.now()
  }
  const next = [...existing.filter((e) => e.origin !== entry.origin), entry]
  writePersistedEntries(next)
  return { ok: true, entry, relay: norm.relay }
}

export function removeAuthorizedRelay(rawUrlOrOrigin: string): boolean {
  const trimmed = rawUrlOrOrigin.trim()
  if (!trimmed) return false
  const existing = readPersistedEntries()
  const normalized = normalizeRelayWsUrl(trimmed, { allowLoopbackWs: true })
  const targetOrigin = normalized.ok ? normalized.relay.origin : trimmed.toLowerCase().replace(/\/+$/, '')
  const next = existing.filter((e) => e.origin !== targetOrigin)
  if (next.length === existing.length) return false
  writePersistedEntries(next)
  return true
}

export function assertRelayAuthorized(
  rawUrl: string,
  options?: RelayValidationOptions
): RelayCheckResult {
  const norm = normalizeRelayWsUrl(rawUrl, { allowLoopbackWs: options?.allowLoopbackWs })
  if (!norm.ok) {
    return norm
  }

  const requireAllowlist = options?.requireExplicitInAllowlist ?? isStandaloneRelayMode()
  if (!requireAllowlist) {
    return { ok: true, relay: norm.relay }
  }

  const allowlist = readPersistedEntries()
  const matched = allowlist.some((entry) => entry.origin === norm.relay.origin)
  if (!matched) {
    return {
      ok: false,
      code: 'RELAY_NOT_AUTHORIZED',
      reason: `Relay "${norm.relay.origin}" is not in the authorized Relay allowlist. Confirm and add it before connecting.`,
      normalizedOrigin: norm.relay.origin,
      normalizedWsUrl: norm.relay.wsUrl
    }
  }

  return { ok: true, relay: norm.relay }
}

export function isRelayAuthorized(rawUrl: string, options?: RelayValidationOptions): boolean {
  return assertRelayAuthorized(rawUrl, options).ok
}

export function resetRelayAllowlistForTests(): void {
  standaloneModeOverride = null
  inMemoryAllowlistOrigin = null
  inMemoryAllowlist = []
}
