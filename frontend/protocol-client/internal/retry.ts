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

export function foreground() {
  return !globalThis.document?.hidden && globalThis.navigator?.onLine !== false
}

export function onWake(run: () => void) {
  const wake = () => { if (foreground()) run() }
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', wake)
  return () => {
    window.removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', wake)
  }
}
