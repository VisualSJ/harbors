import type { ServerEvent } from '@harbor/contracts'

export function deltaKey(value: unknown, channel = ''): string | undefined {
  const event = value as ServerEvent | undefined
  if (event?.kind !== 'agent' || event.payload?.event?.type !== 'message.delta') return
  const { sessionId, event: delta } = event.payload
  return JSON.stringify([channel, sessionId, delta.turnId, delta.messageId])
}

export const MAX_BATCH_ITEMS = 32
export const MAX_BATCH_BYTES = 64 * 1024

/** One ordered queue per encryption sequence. A timer never owns a sealed frame. */
export function createDeltaBatch(
  fits: (length: number) => boolean,
  send: (bytes: Uint8Array) => boolean,
  failed: () => void,
  peer = false
) {
  let key: string | undefined
  let pending: Uint8Array[] = []
  let checks: Array<() => boolean> = []
  let size = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear() {
    if (timer) clearTimeout(timer)
    timer = undefined
    pending = []
    checks = []
    size = 0
  }

  function flush(): boolean {
    if (!pending.length) return true
    const frames = pending
    const guards = checks
    clear()
    try {
      if (!guards.every(check => check())) return true
      const bytes = frames.length === 1 ? frames[0]! : peer
        ? Buffer.from('[' + frames.map(frame => Buffer.from(frame).toString('utf8')).join(',') + ']')
        : Buffer.concat(frames)
      if (send(bytes)) return true
    } catch {
      // Timer failures must stop this channel, not escape the event loop.
    }
    failed()
    return false
  }

  function push(bytes: Uint8Array, stream?: string, authorized?: () => boolean): boolean {
    if (!stream || stream !== key) {
      if (!flush()) return false
      key = stream
      return send(bytes)
    }
    const next = size + bytes.length + (peer ? (pending.length ? 1 : 2) : 0)
    if ((next > MAX_BATCH_BYTES || !fits(next)) && !flush()) return false
    const total = size + bytes.length + (peer ? (pending.length ? 1 : 2) : 0)
    if (total > MAX_BATCH_BYTES || !fits(total)) return send(bytes)
    if (authorized) checks.push(authorized)
    pending.push(bytes)
    size = total
    if (pending.length === MAX_BATCH_ITEMS) return flush()
    if (!timer) {
      timer = setTimeout(flush, 8)
      timer.unref()
    }
    return true
  }
  return { push, flush, clear }
}
