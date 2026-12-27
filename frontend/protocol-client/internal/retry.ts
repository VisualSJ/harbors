// Count starts, never timers or visibility events. A manual attempt starts
// another incident only when the owner actually accepts the click.
export class RetryBudget {
  constructor(public since = -1, public attempts = 0) {}

  reset() {
    this.since = -1
    this.attempts = 0
  }

  remaining() {
    if (this.since < 0) this.since = Date.now()
    return this.attempts >= 5 ? 0 : Math.max(0, 60_000 - (Date.now() - this.since))
  }

  take() {
    if (!this.remaining()) return false
    this.attempts++
    return true
  }
}

// Local control signal. A remote close reason must never refund an attempt.
export const DIAL_DEFERRED = Symbol('dial deferred')

export function foreground() {
  return !globalThis.document?.hidden && globalThis.navigator?.onLine !== false
}

export const RECONNECT_TRIGGER_COOLDOWN_MS = 1_000

// Only coalesce foreground hints. Going offline or hidden ends the wave,
// without changing the incident budget or suppressing business events.
export function wakeGate(run: () => void, eligible = () => true) {
  let next = 0
  function reset() { next = 0 }
  function mark() { next = Date.now() + RECONNECT_TRIGGER_COOLDOWN_MS }
  function wake() {
    if (!foreground() || !eligible()) return reset()
    if (Date.now() < next) return
    mark()
    run()
  }
  return { wake, reset, mark }
}

export function onWake(run: () => void, eligible?: () => boolean) {
  const { wake, reset } = wakeGate(run, eligible)
  window.addEventListener('offline', reset)
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', wake)
  return () => {
    window.removeEventListener('offline', reset)
    window.removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', wake)
  }
}
