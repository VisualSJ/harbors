import type {
  AgentCatalogEntry,
  AgentKind,
  AgentQuotaSnapshot,
  AgentQuotaWindow,
  IAgentAdapter,
  IAgentRegistry
} from '@harbor/contracts'

export const DEFAULT_QUOTA_TTL_MS = 60_000
export const DEFAULT_QUOTA_ERROR_COOLDOWN_MS = 15_000
export const DEFAULT_QUOTA_QUERY_TIMEOUT_MS = 8_000

export interface QuotaTrackerOptions {
  readonly agentRegistry: IAgentRegistry
  readonly ttlMs?: number
  readonly errorCooldownMs?: number
  readonly queryTimeoutMs?: number
  readonly now?: () => number
  readonly onUpdated?: (snapshot: AgentQuotaSnapshot) => void
}

export interface QueryAgentQuotaInput {
  readonly agentKind?: AgentKind
  readonly refresh?: boolean
}

export interface AgentQuotaTracker {
  recordPassive(
    agentKind: AgentKind,
    snapshot: AgentQuotaSnapshot,
    mergeWindows?: boolean
  ): AgentQuotaSnapshot
  peek(agentKind: AgentKind): AgentQuotaSnapshot | undefined
  query(input?: QueryAgentQuotaInput): Promise<readonly AgentQuotaSnapshot[]>
  clearKind(agentKind: AgentKind): void
  clear(): void
}

interface CachedQuotaEntry {
  readonly snapshot: AgentQuotaSnapshot
  readonly cachedAtMs: number
  readonly isError: boolean
  readonly lastGood?: AgentQuotaSnapshot
}

function mergeQuotaWindows(
  existing: readonly AgentQuotaWindow[],
  incoming: readonly AgentQuotaWindow[]
): readonly AgentQuotaWindow[] {
  if (existing.length === 0) return incoming
  if (incoming.length === 0) return existing
  const byId = new Map<string, AgentQuotaWindow>()
  const order: string[] = []
  for (const win of existing) {
    byId.set(win.id, win)
    order.push(win.id)
  }
  for (const win of incoming) {
    if (!byId.has(win.id)) {
      order.push(win.id)
    }
    byId.set(win.id, win)
  }
  return order.map((id) => byId.get(id)!)
}

export function createAgentQuotaTracker(options: QuotaTrackerOptions): AgentQuotaTracker {
  const { agentRegistry } = options
  const ttlMs = Math.max(1000, options.ttlMs ?? DEFAULT_QUOTA_TTL_MS)
  const errorCooldownMs = Math.max(500, options.errorCooldownMs ?? DEFAULT_QUOTA_ERROR_COOLDOWN_MS)
  const queryTimeoutMs = Math.max(200, options.queryTimeoutMs ?? DEFAULT_QUOTA_QUERY_TIMEOUT_MS)
  const now = options.now ?? (() => Date.now())

  const cache = new Map<AgentKind, CachedQuotaEntry>()
  const inFlight = new Map<AgentKind, Promise<AgentQuotaSnapshot>>()

  function enrichSnapshot(
    kind: AgentKind,
    snapshot: AgentQuotaSnapshot,
    adapter?: IAgentAdapter,
    displayNameFallback?: string
  ): AgentQuotaSnapshot {
    const resolvedAdapter = adapter ?? agentRegistry.getAdapter(kind)
    const displayName =
      resolvedAdapter?.manifest.displayName ?? snapshot.displayName ?? displayNameFallback ?? kind
    const supportsActiveRefresh =
      resolvedAdapter !== undefined
        ? typeof resolvedAdapter.getQuota === 'function'
        : snapshot.supportsActiveRefresh
    return {
      ...snapshot,
      agentKind: kind,
      displayName,
      supportsActiveRefresh
    }
  }

  function recordPassive(
    agentKind: AgentKind,
    snapshot: AgentQuotaSnapshot,
    mergeWindows = false
  ): AgentQuotaSnapshot {
    const prev = cache.get(agentKind)
    const baseWindows = mergeWindows && prev ? mergeQuotaWindows(prev.snapshot.windows, snapshot.windows) : snapshot.windows
    const enriched = enrichSnapshot(agentKind, {
      ...snapshot,
      windows: baseWindows,
      stale: false
    })
    cache.set(agentKind, {
      snapshot: enriched,
      cachedAtMs: now(),
      isError: false,
      lastGood: enriched.status === 'available' ? enriched : prev?.lastGood
    })
    options.onUpdated?.(enriched)
    return enriched
  }

  async function runActiveQuery(
    kind: AgentKind,
    adapter: IAgentAdapter,
    displayName: string
  ): Promise<AgentQuotaSnapshot> {
    const existing = inFlight.get(kind)
    if (existing) return existing

    const promise = (async (): Promise<AgentQuotaSnapshot> => {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new Error(`Quota query for "${kind}" timed out after ${queryTimeoutMs}ms`))
          }, queryTimeoutMs)
          timer.unref?.()
        })

        const res = await Promise.race([
          adapter.getQuota!({ signal: controller.signal }),
          timeoutPromise
        ])

        if (res.ok && res.value.status !== 'unavailable') {
          const enriched = enrichSnapshot(
            kind,
            { ...res.value, stale: false },
            adapter,
            displayName
          )
          const prev = cache.get(kind)
          cache.set(kind, {
            snapshot: enriched,
            cachedAtMs: now(),
            isError: false,
            lastGood: enriched.status === 'available' ? enriched : prev?.lastGood
          })
          options.onUpdated?.(enriched)
          return enriched
        }

        const reason = res.ok
          ? res.value.reason ?? 'Quota unavailable'
          : res.error.message
        return buildFallbackOrError(kind, adapter, displayName, reason)
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause)
        return buildFallbackOrError(kind, adapter, displayName, reason)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        inFlight.delete(kind)
      }
    })()

    inFlight.set(kind, promise)
    return promise
  }

  function buildFallbackOrError(
    kind: AgentKind,
    adapter: IAgentAdapter,
    displayName: string,
    reason: string
  ): AgentQuotaSnapshot {
    const prev = cache.get(kind)
    if (prev?.lastGood) {
      const staleSnapshot: AgentQuotaSnapshot = {
        ...prev.lastGood,
        displayName,
        supportsActiveRefresh: typeof adapter.getQuota === 'function',
        stale: true,
        reason
      }
      cache.set(kind, {
        snapshot: staleSnapshot,
        cachedAtMs: now(),
        isError: true,
        lastGood: prev.lastGood
      })
      return staleSnapshot
    }
    const unavailable: AgentQuotaSnapshot = {
      agentKind: kind,
      displayName,
      source: 'active',
      supportsActiveRefresh: typeof adapter.getQuota === 'function',
      status: 'unavailable',
      windows: [],
      updatedAtMs: now(),
      reason
    }
    cache.set(kind, {
      snapshot: unavailable,
      cachedAtMs: now(),
      isError: true
    })
    return unavailable
  }

  async function resolveAdapterQuota(
    entry: AgentCatalogEntry,
    adapter: IAgentAdapter,
    refresh: boolean
  ): Promise<AgentQuotaSnapshot> {
    const kind = entry.kind
    const supportsActive = typeof adapter.getQuota === 'function'
    const cached = cache.get(kind)

    if (!supportsActive) {
      if (cached) {
        return enrichSnapshot(kind, cached.snapshot, adapter, entry.displayName)
      }
      if (!entry.installed) {
        return {
          agentKind: kind,
          displayName: entry.displayName,
          source: 'passive',
          supportsActiveRefresh: false,
          status: 'unavailable',
          windows: [],
          updatedAtMs: now(),
          reason: 'CLI not installed'
        }
      }
      return {
        agentKind: kind,
        displayName: entry.displayName,
        source: 'passive',
        supportsActiveRefresh: false,
        status: 'awaiting_turn',
        windows: [],
        updatedAtMs: now(),
        reason: 'Send a message to capture quota from the session stream'
      }
    }

    if (!entry.installed && !cached?.lastGood) {
      return {
        agentKind: kind,
        displayName: entry.displayName,
        source: 'active',
        supportsActiveRefresh: true,
        status: 'unavailable',
        windows: [],
        updatedAtMs: now(),
        reason: 'CLI not installed'
      }
    }

    if (!refresh && cached) {
      const age = now() - cached.cachedAtMs
      if (!cached.isError && age < ttlMs) {
        return enrichSnapshot(kind, cached.snapshot, adapter, entry.displayName)
      }
      if (cached.isError && age < errorCooldownMs) {
        return enrichSnapshot(kind, cached.snapshot, adapter, entry.displayName)
      }
    }

    return runActiveQuery(kind, adapter, entry.displayName)
  }

  async function query(input: QueryAgentQuotaInput = {}): Promise<readonly AgentQuotaSnapshot[]> {
    const refresh = input.refresh === true
    const catalog = await agentRegistry.catalog()

    if (input.agentKind) {
      const entry = catalog.find((item) => item.kind === input.agentKind)
      const adapter = agentRegistry.getAdapter(input.agentKind)
      if (!entry || !adapter) {
        return [
          {
            agentKind: input.agentKind,
            displayName: input.agentKind,
            source: 'active',
            supportsActiveRefresh: false,
            status: 'unsupported',
            windows: [],
            updatedAtMs: now(),
            reason: `Agent adapter "${input.agentKind}" is not registered`
          }
        ]
      }
      const eligible =
        typeof adapter.getQuota === 'function' ||
        adapter.manifest.supportsQuota === true ||
        cache.has(adapter.kind)
      if (!eligible) {
        return [
          {
            agentKind: entry.kind,
            displayName: entry.displayName,
            source: 'active',
            supportsActiveRefresh: false,
            status: 'unsupported',
            windows: [],
            updatedAtMs: now(),
            reason: 'Adapter does not report quota'
          }
        ]
      }
      return [await resolveAdapterQuota(entry, adapter, refresh)]
    }

    const targets: Array<{ readonly entry: AgentCatalogEntry; readonly adapter: IAgentAdapter }> = []
    for (const entry of catalog) {
      const adapter = agentRegistry.getAdapter(entry.kind)
      if (!adapter) continue
      const eligible =
        typeof adapter.getQuota === 'function' ||
        adapter.manifest.supportsQuota === true ||
        cache.has(entry.kind)
      if (eligible) {
        targets.push({ entry, adapter })
      }
    }

    return Promise.all(
      targets.map(({ entry, adapter }) => resolveAdapterQuota(entry, adapter, refresh))
    )
  }

  return {
    recordPassive,
    peek(agentKind: AgentKind): AgentQuotaSnapshot | undefined {
      return cache.get(agentKind)?.snapshot
    },
    query,
    clearKind(agentKind: AgentKind): void {
      cache.delete(agentKind)
      inFlight.delete(agentKind)
    },
    clear(): void {
      cache.clear()
      inFlight.clear()
    }
  }
}
