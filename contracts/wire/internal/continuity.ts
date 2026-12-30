import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { equalBytes } from '@noble/ciphers/utils.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'

export const CONTINUITY = 'direct-continuity-v1'
export const ROUTE_PROBE = Number.MAX_SAFE_INTEGER

// The fresh 128-bit offer token is shared only through authenticated E2EE.
// Independent controls cannot consume a business sequence when WSS is lost.
export function continuity(host: boolean, token: string, deps: {
  sent(): number
  received(): number
  allowed(): boolean
  rtc(data: Uint8Array): void
  relay(data: Uint8Array): boolean
  failed(): void
  end(code: number): void
  lost(): void
}) {
  const key = utf8ToBytes(CONTINUITY + ':' + token)
  let tick = 0
  let pong = 0
  let sentAt = 0
  let confirmedAt = 0
  let route = 0
  let probeId = 0
  let accepted = 0
  let remote = 0
  let detached = false
  let stopped = false
  // A suspended browser may miss every timer tick. An old pong cannot
  // establish liveness on wake, even if no more ticks have run.
  const healthy = () => {
    const age = Date.now() - confirmedAt
    return !stopped && pong > 0 && tick - pong < 3 && age >= 0 && age < 12000
  }
  // Zero sequence distinguishes controls from DataChannel fragments.
  function sign(kind: number, id: number) {
    const data = new Uint8Array(45)
    const view = new DataView(data.buffer)
    data[4] = kind + (host ? 128 : 0)
    view.setUint32(5, id)
    if (kind <= 2) view.setUint32(9, deps.sent())
    data.set(hmac(sha256, key, data.subarray(0, 13)), 13)
    return data
  }
  function lose() {
    detached = true
    accepted = probeId
    return healthy()
  }
  function probe() {
    if (!stopped && !host && tick) deps.relay(sign(3, ++probeId))
  }
  function pulse() {
    if (stopped) return
    if (!deps.allowed()) return deps.end(4003)
    if (tick - pong >= 3) return deps.failed()
    try {
      sentAt = Date.now()
      deps.rtc(sign(1, ++tick))
      probe()
      if (!host && !detached && tick - route > 3) {
        lose()
        deps.lost()
      }
    } catch { deps.failed() }
  }
  const interval = 4000
  let timer = setInterval(pulse, interval)
  function wake() {
    // A delayed interval may already have fired on resume. Give each new
    // ping its full response window without forgiving earlier missed pongs.
    if (stopped || !tick || healthy() || Date.now() - sentAt < interval) return
    clearInterval(timer)
    timer = setInterval(pulse, interval)
    pulse()
  }
  queueMicrotask(pulse)
  return {
    healthy, lose, probe, wake,
    get available() { return !detached },
    read(data: Uint8Array, relay: boolean) {
      if (stopped || data.length !== 45 || !equalBytes(data.subarray(13), hmac(sha256, key, data.subarray(0, 13)))) return
      const view = new DataView(data.buffer, data.byteOffset)
      const kind = data[4]! - (host ? 0 : 128)
      const id = view.getUint32(5)
      if (!deps.allowed()) return deps.end(4003)
      if (relay) {
        if (host && kind === 3 && id > remote) {
          remote = id
          detached = !deps.relay(sign(4, id))
        } else if (!host && kind === 4 && id === probeId && id > accepted) {
          accepted = id
          route = tick
          detached = false
        }
      } else if (kind === 1 && view.getUint32(9) <= deps.received()) {
        deps.rtc(sign(2, id))
      } else if (kind === 2 && id === tick && id > pong && view.getUint32(9) <= deps.received()) {
        pong = id
        confirmedAt = sentAt
      } else if (kind === 5) deps.end(id)
    },
    close(code: number) {
      try { deps.rtc(sign(5, code)) } catch { /* Peer timeout remains armed. */ }
    },
    stop() {
      stopped = true
      clearInterval(timer)
    }
  }
}
