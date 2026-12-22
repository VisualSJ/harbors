export const UNCERTAIN_BACKOFF_BASE_MS = 1_500
export const UNCERTAIN_BACKOFF_MAX_MS = 30_000

export function createUncertainBackoff(now: () => number = Date.now) {
  const entries = new Map<string, { hostId: string; attempts: number; nextAtMs: number }>()
  return {
    shouldSkip(dispatchId: string, nowMs = now()): boolean {
      const entry = entries.get(dispatchId)
      return Boolean(entry && nowMs < entry.nextAtMs)
    },
    recordRunning(dispatchId: string, hostId: string, nowMs = now()): number {
      const attempts = (entries.get(dispatchId)?.attempts ?? 0) + 1
      const delayMs = Math.min(UNCERTAIN_BACKOFF_MAX_MS, UNCERTAIN_BACKOFF_BASE_MS * 2 ** (attempts - 1))
      entries.set(dispatchId, { hostId, attempts, nextAtMs: nowMs + delayMs })
      return delayMs
    },
    delete(dispatchId: string): void {
      entries.delete(dispatchId)
    },
    prune(openIds: ReadonlySet<string>): void {
      for (const dispatchId of entries.keys()) {
        if (!openIds.has(dispatchId)) entries.delete(dispatchId)
      }
    },
    clear(hostId?: string): void {
      if (!hostId) {
        entries.clear()
        return
      }
      for (const [dispatchId, entry] of entries) {
        if (entry.hostId === hostId) entries.delete(dispatchId)
      }
    }
  }
}
