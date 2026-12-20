import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const MANAGED_TOKEN_PREFIX = 'hmt_'
export const MANAGED_TOKEN_BYTES = 32
export const DEFAULT_MANAGED_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

export interface IssueManagedTokenContext {
  readonly sessionId: string
  readonly botId?: string | null
  readonly workerOwner?: string | null
  readonly delegatedBy?: string | null
  readonly ttlMs?: number
}

export interface ManagedTokenClaims {
  readonly sessionId: string
  readonly botId?: string
  readonly workerOwner?: string
  readonly delegatedBy?: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
}

export interface IssuedManagedToken extends ManagedTokenClaims {
  readonly token: string
}

export interface ManagedTokenRegistryOptions {
  readonly defaultTtlMs?: number
  readonly now?: () => number
}

export interface ManagedTokenRegistry {
  issue(ctx: IssueManagedTokenContext): IssuedManagedToken
  verify(candidate: string): ManagedTokenClaims | null
  extendSession(sessionId: string, ttlMs?: number): boolean
  listSessionIds(): readonly string[]
  renew(
    sessionId: string,
    override?: {
      readonly botId?: string | null
      readonly workerOwner?: string | null
      readonly delegatedBy?: string | null
      readonly ttlMs?: number
    }
  ): IssuedManagedToken | null
  revokeSession(sessionId: string): boolean
  revokeAll(): void
  size(): number
}

interface StoredManagedTokenEntry extends Omit<ManagedTokenClaims, 'expiresAtMs'> {
  readonly hash: Buffer
  expiresAtMs: number
}

export function isManagedTokenFormat(candidate: string): boolean {
  return typeof candidate === 'string' && candidate.startsWith(MANAGED_TOKEN_PREFIX)
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

function normalizeOptionalId(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Pure in-memory registry of per-session managed Agent bearer tokens (`hmt_<base64url>`).
 * Only SHA-256 digests are stored. Because state is strictly in-memory, a daemon restart
 * (new bootId) automatically invalidates every previously issued managed token (SEC-09).
 */
export function createManagedTokenRegistry(
  options: ManagedTokenRegistryOptions = {}
): ManagedTokenRegistry {
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_MANAGED_TOKEN_TTL_MS
  const now = options.now ?? (() => Date.now())

  const byHashHex = new Map<string, StoredManagedTokenEntry>()
  const bySessionId = new Map<string, string>()

  function deleteEntryBySession(sessionId: string): boolean {
    const existingHex = bySessionId.get(sessionId)
    if (!existingHex) return false
    bySessionId.delete(sessionId)
    byHashHex.delete(existingHex)
    return true
  }

  function issue(ctx: IssueManagedTokenContext): IssuedManagedToken {
    const sessionId = ctx.sessionId?.trim()
    if (!sessionId) {
      throw new Error('sessionId must not be empty when issuing a managed token')
    }
    const ttlMs = ctx.ttlMs ?? defaultTtlMs
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('ttlMs must be a positive finite number')
    }

    // Revoke any prior token bound to the same session so only one token is active per session.
    deleteEntryBySession(sessionId)

    const token = `${MANAGED_TOKEN_PREFIX}${randomBytes(MANAGED_TOKEN_BYTES).toString('base64url')}`
    const hash = hashToken(token)
    const hashHex = hash.toString('hex')
    const issuedAtMs = now()
    const expiresAtMs = issuedAtMs + ttlMs

    const botId = normalizeOptionalId(ctx.botId)
    const workerOwner = normalizeOptionalId(ctx.workerOwner)
    const delegatedBy = normalizeOptionalId(ctx.delegatedBy)

    const entry: StoredManagedTokenEntry = {
      hash,
      sessionId,
      ...(botId ? { botId } : {}),
      ...(workerOwner ? { workerOwner } : {}),
      ...(delegatedBy ? { delegatedBy } : {}),
      issuedAtMs,
      expiresAtMs
    }

    byHashHex.set(hashHex, entry)
    bySessionId.set(sessionId, hashHex)

    return {
      token,
      sessionId: entry.sessionId,
      ...(entry.botId ? { botId: entry.botId } : {}),
      ...(entry.workerOwner ? { workerOwner: entry.workerOwner } : {}),
      ...(entry.delegatedBy ? { delegatedBy: entry.delegatedBy } : {}),
      issuedAtMs: entry.issuedAtMs,
      expiresAtMs: entry.expiresAtMs
    }
  }

  function verify(candidate: string): ManagedTokenClaims | null {
    if (!isManagedTokenFormat(candidate)) {
      return null
    }
    const candidateHash = hashToken(candidate)
    const currentMs = now()
    let matched: StoredManagedTokenEntry | undefined
    const expiredSessions: string[] = []

    // Constant-time comparison across stored SHA-256 digests without short-circuiting.
    for (const entry of byHashHex.values()) {
      if (currentMs > entry.expiresAtMs) {
        expiredSessions.push(entry.sessionId)
      }
      if (
        entry.hash.byteLength === candidateHash.byteLength &&
        timingSafeEqual(entry.hash, candidateHash)
      ) {
        matched = entry
      }
    }

    for (const sid of expiredSessions) {
      deleteEntryBySession(sid)
    }

    if (!matched || currentMs > matched.expiresAtMs) {
      return null
    }

    // Sliding renewal on valid active use: keep the exact same token string/hash
    // so running child processes never lose CLI capability mid-turn.
    matched.expiresAtMs = currentMs + defaultTtlMs

    return {
      sessionId: matched.sessionId,
      ...(matched.botId ? { botId: matched.botId } : {}),
      ...(matched.workerOwner ? { workerOwner: matched.workerOwner } : {}),
      ...(matched.delegatedBy ? { delegatedBy: matched.delegatedBy } : {}),
      issuedAtMs: matched.issuedAtMs,
      expiresAtMs: matched.expiresAtMs
    }
  }

  /**
   * Extends an existing valid managed token's expiration in place without rotating
   * the token string (running child processes hold the token in env).
   * Expired or unknown tokens are never resurrected.
   */
  function extendSession(sessionId: string, ttlMs?: number): boolean {
    const trimmed = sessionId?.trim()
    if (!trimmed) return false
    const existingHex = bySessionId.get(trimmed)
    const existing = existingHex ? byHashHex.get(existingHex) : undefined
    if (!existing) return false
    const currentMs = now()
    if (currentMs > existing.expiresAtMs) {
      deleteEntryBySession(trimmed)
      return false
    }
    const effectiveTtlMs = ttlMs ?? defaultTtlMs
    if (!Number.isFinite(effectiveTtlMs) || effectiveTtlMs <= 0) {
      throw new Error('ttlMs must be a positive finite number')
    }
    existing.expiresAtMs = currentMs + effectiveTtlMs
    return true
  }

  function listSessionIds(): readonly string[] {
    return [...bySessionId.keys()]
  }

  function renew(
    sessionId: string,
    override?: {
      readonly botId?: string | null
      readonly workerOwner?: string | null
      readonly delegatedBy?: string | null
      readonly ttlMs?: number
    }
  ): IssuedManagedToken | null {
    const trimmed = sessionId?.trim()
    if (!trimmed) return null
    const existingHex = bySessionId.get(trimmed)
    const existing = existingHex ? byHashHex.get(existingHex) : undefined
    if (!existing) return null

    return issue({
      sessionId: existing.sessionId,
      botId: override && 'botId' in override ? override.botId : existing.botId,
      workerOwner:
        override && 'workerOwner' in override ? override.workerOwner : existing.workerOwner,
      delegatedBy:
        override && 'delegatedBy' in override ? override.delegatedBy : existing.delegatedBy,
      ttlMs: override?.ttlMs
    })
  }

  function revokeSession(sessionId: string): boolean {
    const trimmed = sessionId?.trim()
    if (!trimmed) return false
    return deleteEntryBySession(trimmed)
  }

  function revokeAll(): void {
    byHashHex.clear()
    bySessionId.clear()
  }

  return {
    issue,
    verify,
    extendSession,
    listSessionIds,
    renew,
    revokeSession,
    revokeAll,
    size: () => byHashHex.size
  }
}
