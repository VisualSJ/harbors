const STALE_CHUNK_RELOAD_KEY = 'harbor:stale-chunk-reload-at'
export const STALE_CHUNK_RELOAD_COOLDOWN_MS = 15_000

const STALE_CHUNK_MESSAGE_PATTERNS: readonly RegExp[] = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css for/i
]

let activeUnloadBlockers = 0
let customReloadHandler: (() => void) | null = null

export function acquireUnloadProtection(): () => void {
  activeUnloadBlockers += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeUnloadBlockers = Math.max(0, activeUnloadBlockers - 1)
  }
}

export function hasActiveUnloadProtection(): boolean {
  return activeUnloadBlockers > 0
}

export function setChunkReloadHandlerForTest(handler: (() => void) | null): void {
  customReloadHandler = handler
}

export function resetChunkReloadStateForTest(): void {
  activeUnloadBlockers = 0
  customReloadHandler = null
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(STALE_CHUNK_RELOAD_KEY)
    }
  } catch {
    // Ignore restricted storage environments
  }
}

export function reloadCurrentPage(): void {
  if (customReloadHandler) {
    customReloadHandler()
    return
  }
  if (typeof window !== 'undefined' && typeof window.location?.reload === 'function') {
    window.location.reload()
  }
}

export function isDynamicChunkLoadError(error: unknown): boolean {
  if (!error) return false
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false
  }
  const name =
    typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : ''
  if (name === 'ChunkLoadError') return true
  const message =
    error instanceof Error
      ? error.message
      : typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : typeof error === 'string'
          ? error
          : ''
  if (!message) return false
  return STALE_CHUNK_MESSAGE_PATTERNS.some((re) => re.test(message))
}

export function tryAutoReloadForStaleChunk(nowMs = Date.now()): boolean {
  if (hasActiveUnloadProtection()) return false
  if (typeof window === 'undefined' && !customReloadHandler) return false
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(STALE_CHUNK_RELOAD_KEY)
      const prev = raw ? Number(raw) : NaN
      if (
        Number.isFinite(prev) &&
        nowMs - prev >= 0 &&
        nowMs - prev < STALE_CHUNK_RELOAD_COOLDOWN_MS
      ) {
        return false
      }
      sessionStorage.setItem(STALE_CHUNK_RELOAD_KEY, String(nowMs))
    }
  } catch {
    // Never risk an unguarded reload loop if sessionStorage is unavailable.
    return false
  }
  reloadCurrentPage()
  return true
}

export function installVitePreloadErrorRecovery(target: Window = window): () => void {
  const onPreloadError = (event: Event) => {
    const payload = (event as CustomEvent<unknown> & { payload?: unknown }).payload
    if (payload !== undefined && !isDynamicChunkLoadError(payload)) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    if (tryAutoReloadForStaleChunk()) {
      event.preventDefault()
    }
  }
  target.addEventListener('vite:preloadError', onPreloadError)
  return () => target.removeEventListener('vite:preloadError', onPreloadError)
}
