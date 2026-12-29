import { MAX_HUB_FRAME_BYTES } from '@harbor/contracts'

export interface RelayLimits {
  bytesPerSecond?: number
  dailyBytes?: number
  monthlyBytes?: number
  ipDailyBytes?: number
  nodeDailyBytes?: number
}

type Limit = keyof RelayLimits | 'accountCapacity'
const DAY = 86400000
const MAX_ACCOUNTS = 100000

// Reserve each serialized outbound envelope once per destination. No payload,
// device ID or IP address is returned in reports.
export function createRelayBudget(limits: RelayLimits, report: (line: string) => void, now = Date.now) {
  for (const [name, n] of Object.entries(limits)) {
    if (!Number.isSafeInteger(n) || n <= 0) throw Error('Invalid relay budget: ' + name)
  }
  const rate = limits.bytesPerSecond
  const burst = rate ? Math.max(MAX_HUB_FRAME_BYTES, rate * 2) : 0
  let tokens = burst
  let last = now()
  let day = Math.floor(last / DAY)
  let month = new Date(last).toISOString().slice(0, 7)
  let daily = 0
  let monthly = 0
  let denied = 0
  let lastBytes = 0
  let lastDenied = 0
  const ips = new Map<string, number>()
  const nodes = new Map<string, number>()
  const warnings = new Set<string>()

  function rotate(time: number) {
    const next = Math.floor(time / DAY)
    if (next <= day) return
    day = next
    daily = denied = lastBytes = lastDenied = 0
    ips.clear()
    nodes.clear()
    warnings.clear()
    const current = new Date(time).toISOString().slice(0, 7)
    if (month !== current) {
      month = current
      monthly = 0
    }
  }

  function warn(scope: Limit, event: '80%' | 'rejected') {
    const key = scope + '/' + event
    if (warnings.has(key)) return
    warnings.add(key)
    report('Relay budget ' + key)
  }

  function reject(scope: Limit) {
    denied++
    warn(scope, 'rejected')
    return false
  }

  return {
    reserve(ip: string, node: string, bytes: number): boolean {
      const time = now()
      rotate(time)
      const ipUsed = ips.get(ip) ?? 0
      const nodeUsed = nodes.get(node) ?? 0
      if (limits.ipDailyBytes && bytes > limits.ipDailyBytes - ipUsed) return reject('ipDailyBytes')
      if (limits.nodeDailyBytes && bytes > limits.nodeDailyBytes - nodeUsed) return reject('nodeDailyBytes')
      if (limits.dailyBytes && bytes > limits.dailyBytes - daily) return reject('dailyBytes')
      if (limits.monthlyBytes && bytes > limits.monthlyBytes - monthly) return reject('monthlyBytes')
      // Keep memory bounded without evicting existing accounts and resetting their usage.
      if ((limits.ipDailyBytes && !ipUsed && ips.size >= MAX_ACCOUNTS) ||
          (limits.nodeDailyBytes && !nodeUsed && nodes.size >= MAX_ACCOUNTS)) return reject('accountCapacity')
      if (rate) {
        tokens = Math.min(burst, tokens + Math.max(0, time - last) * rate / 1000)
        last = Math.max(last, time)
        if (bytes > tokens) return reject('bytesPerSecond')
        tokens -= bytes
      }
      if (limits.ipDailyBytes) ips.set(ip, ipUsed + bytes)
      if (limits.nodeDailyBytes) nodes.set(node, nodeUsed + bytes)
      monthly += bytes
      daily += bytes
      if (limits.dailyBytes && daily >= limits.dailyBytes * 0.8) warn('dailyBytes', '80%')
      if (limits.monthlyBytes && monthly >= limits.monthlyBytes * 0.8) warn('monthlyBytes', '80%')
      return true
    },
    summary() {
      rotate(now())
      if (lastBytes === daily && lastDenied === denied) return
      lastBytes = daily
      lastDenied = denied
      report('Relay usage UTC: dailyBytes=' + daily + ' monthlyBytes=' + monthly + ' rejected=' + denied)
    }
  }
}
