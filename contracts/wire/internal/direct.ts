import { continuity, ROUTE_PROBE } from './continuity.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { fitsRelayFrame, type DirectDiagnostics } from './hub.js'
import { randomHex, type E2eeChannel } from './e2ee.js'

// This capability is negotiated end to end. A gateway flag never grants third-party consent.
export const DIRECT_PUBLIC = 'direct-public-stun-v1'
export const PUBLIC_STUN = Object.freeze([
  'stun:stun.cloudflare.com:3478',
  'stun:global.stun.twilio.com:3478',
  'stun:stun.l.google.com:19302'
])
const providers = ['Cloudflare', 'Twilio', 'Google']
export const DIRECT_FULL = 'direct-full-v1'
export const DIRECT_ROAM = 'direct-roam-v1'
export const DIRECT_STUN = 'stun:relay.itharbors.com:3478'
export const DIRECT = 'direct-data-v1'
export const DIRECT_MDNS = 'direct-mdns-v1'

// Never put the negotiation token itself on the multicast link. Both
// authenticated endpoints derive the only permitted single-label hostname.
export function directLocalName(token: string): string {
  if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid direct token')
  const hex = bytesToHex(sha256(utf8ToBytes(DIRECT_MDNS + ':' + token)))
  return (
    [hex.slice(0, 8), hex.slice(8, 12), '4' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20, 32)].join(
      '-'
    ) + '.local'
  )
}

type Packet = { seq: number; data: Uint8Array }
export interface DirectPipe {
  /** Observational only. Never expose the selected ICE addresses to a caller. */
  isLan?(): boolean
  network?(): DirectDiagnostics['network']
  send(bytes: Uint8Array): void
  buffered(): number
}
export interface DirectEvents {
  open(pipe: DirectPipe): void
  message(bytes: Uint8Array): void
  readonly fullIce?: boolean
  readonly publicStun?: boolean
  provider?(index: number): void
  readonly localName?: string
  current(): boolean
  failed(): void
}
export interface DirectPeer {
  sawLocalQuery?(): boolean
  describe(remote?: string): Promise<string>
  accept(answer: string): Promise<void>
  close(): void
}
export type DirectFactory = (events: DirectEvents) => Promise<DirectPeer>

// Never forward SDP. Reconstruct the single SCTP media section from a
// restricted tuple. Only Full ICE answers may carry public candidates.
function routable(ip: string): boolean {
  if (/^[23][0-9a-f]{3}:[0-9a-f:]+$/i.test(ip)) {
    if (/^(2001:([0-1]?[0-9a-f]{1,2}|db8):|2002:|3fff:|2001::)/i.test(ip)) return false
    if (/:([a-f0-9]{0,2}ff):fe[a-f0-9]{2}:[a-f0-9]+$/i.test(ip)) return false
    try {
      return new URL('https://[' + ip + ']/').hostname === '[' + ip + ']'
    } catch {
      return false
    }
  }
  const octets = ip.split('.').map(Number)
  if (
    octets.length !== 4 ||
    octets.join('.') !== ip ||
    !octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  )
    return false
  // Length was checked above. All three components are present.
  const a = octets[0]!
  const b = octets[1]!
  const c = octets[2]!
  return (
    a > 0 &&
    a < 224 &&
    ![10, 127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b < 32) &&
    !(a === 192 && [0, 88, 168].includes(b)) &&
    !(a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
  )
}

export function directDescription(sdp: string, offer: boolean, token?: string, fullIce = false): string {
  if (sdp.length > 65536) throw Error('Invalid description')
  const lines = sdp.split(/\r?\n/)
  function field(prefix: string, pattern: RegExp) {
    const value = lines.find((l) => l.startsWith(prefix))?.slice(prefix.length)
    if (!value || !pattern.test(value)) throw Error('Invalid attribute')
    return value
  }
  const u = field('a=ice-ufrag:', /^[a-zA-Z0-9+/]{4,64}$/)
  const p = field('a=ice-pwd:', /^[a-zA-Z0-9+/]{22,128}$/)
  const f = field('a=fingerprint:sha-256 ', /^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/i)
  const setup = field('a=setup:', offer ? /^actpass$/ : /^(active|passive)$/)
  const local = offer && token ? directLocalName(token) : undefined
  let localAddress: string | undefined
  const endpoints = new Map<string, { address: string; kind: string; reflected: boolean }>()
  if (offer || fullIce)
    for (const line of lines) {
      const match = /^a=candidate:\S+ 1 udp \d+ (\S+) (\d{1,5}) typ (host|srflx)(?: |$)/i.exec(line)
      if (!match || Number(match[2]) < 1024 || Number(match[2]) > 65535) continue
      const reflected = match[3]!.toLowerCase() === 'srflx'
      if (reflected && !fullIce) continue
      if (local && !reflected && match[1] === local) {
        localAddress = 'a=candidate:5 1 udp 2130706431 ' + local + ' ' + match[2] + ' typ host'
        continue
      }
      if (!routable(match[1]!)) continue
      const address = match[1] + ' ' + Number(match[2])
      const kind = (match[1]!.includes(':') ? '6' : '4') + (reflected ? 'mapped' : 'host')
      if (!endpoints.has(address)) endpoints.set(address, { address, kind, reflected })
    }
  // Preserve the first endpoint of every family/type before filling spare slots.
  // Retain wire order when no truncation is needed (including for older senders).
  const entries = [...endpoints.values()]
  const first = new Set<string>()
  const selected = entries.filter(({ kind }) => {
    if (first.has(kind)) return false
    first.add(kind)
    return true
  })
  const kept = new Set([...selected, ...entries.filter(e => !selected.includes(e))].slice(0, 4))
  const addresses = entries.filter(e => kept.has(e)).map(({ address, reflected }, i) =>
    'a=candidate:' + (i + 1) + ' 1 udp 2130706431 ' + address + (reflected ? ' typ srflx' : ' typ host'))
  if (localAddress) addresses.unshift(localAddress)
  if (offer && !addresses.length) throw Error('No eligible candidate')
  return [
    'v=0',
    'o=- 1 1 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    ...(offer && !fullIce ? ['a=ice-lite'] : []),
    'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=ice-ufrag:' + u,
    'a=ice-pwd:' + p,
    'a=fingerprint:sha-256 ' + f,
    'a=setup:' + setup,
    'a=sctp-port:5000',
    'a=max-message-size:65536',
    ...addresses,
    ''
  ].join('\r\n')
}

const CHUNK = 12 * 1024
const WINDOW = 1024 * 1024
const ACK_TIMEOUT = 1800
const MAX_RELAY_LEAD = 8
const TTL = 15000
// A proposal is dated by the host. Do not require the clocks at the two ends
// to agree to within one hop of latency. Replies still echo the exact deadline.
const MAX_HOST_LEAD = 5000

// One instance per authenticated E2EE channel. ACKs travel only over the
// fingerprint-bound reliable ordered DataChannel. Replay uses original seals.
export function createDirectPath(options: {
  onPathChange?: () => void
  maintain?: () => boolean
  lost?: () => void
  end?: (code: number) => void
  safeNetwork?: () => boolean
  fullIce?: () => boolean
  publicStun?: () => boolean
  roam?: () => boolean
  autoRetry?: () => boolean
  mdns?: () => boolean
  host: boolean
  channel: E2eeChannel
  factory: DirectFactory
  allowed(): boolean
  relay(packet: Packet): boolean
  receive(packet: Packet): boolean
  fatal(): void
  maxBytes: number
}) {
  const { channel, host } = options
  const pending = new Map<number, Uint8Array>()
  let live: ReturnType<typeof continuity> | undefined
  let bytes = 0
  let lastDirect = 0
  let firstFrame = true
  let peer: DirectPeer | undefined
  let pipe: DirectPipe | undefined
  let token = ''
  let expires = 0
  let attemptFull = false
  let attemptPublic = false
  let providerIndex: number | undefined
  let remoteIndex: number | undefined
  let publicAttempts = 0
  let coolUntil = 0
  let ready = false
  let lastRetry = -Infinity
  let answered = false
  let negotiating = false
  let timeout: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let partial: { seq: number; data: Uint8Array; offset: number } | undefined

  let recovery: ReturnType<typeof setTimeout> | undefined
  let delay = 20000
  let attempts = 0
  let lastFailure: DirectDiagnostics['lastFailure']
  let mdnsQuery = false
  let candidates = { ipv4: false, ipv6: false, mdns: false, srflx: false }

  function scheduleRecovery() {
    clearTimeout(recovery)
    if (host || !options.autoRetry || !ready || token) return
    recovery = setTimeout(() => {
      if (!ready || token || !options.allowed()) return
      if (options.autoRetry?.() && Date.now() - lastRetry >= 10000) {
        lastRetry = Date.now()
        delay = Math.min(delay * 2, 300000)
        signal({ retry: lastRetry })
      }
      scheduleRecovery()
    }, attemptPublic ? Math.round(delay * (0.9 + Math.random() * 0.1)) : delay)
  }

  function stop(replay = true) {
    if (!replay) ready = false
    if (replay && pipe) lastFailure = 'delivery'
    clearTimeout(timeout)
    clearTimeout(watchdog)
    watchdog = undefined
    const unavailable = live?.available === false
    live?.stop()
    live = undefined
    const old = peer
    if (old?.sawLocalQuery?.()) mdnsQuery = true
    if (pipe && replay && options.onPathChange) queueMicrotask(options.onPathChange)
    peer = pipe = partial = undefined
    token = ''
    scheduleRecovery()
    answered = negotiating = false
    try {
      old?.close()
    } catch {
      /* Replay even when native close fails. */
    }
    const retry = [...pending]
    pending.clear()
    bytes = 0
    if (replay && unavailable) return options.fatal()
    if (replay)
      for (const [seq, data] of retry) {
        if (!options.relay({ seq, data })) {
          options.fatal()
          break
        }
      }
  }
  function arm() {
    clearTimeout(watchdog)
    watchdog = pending.size ? setTimeout(() => stop(), ACK_TIMEOUT) : undefined
  }
  function message(buf: Uint8Array) {
    if (!pipe || buf.length < 8 || buf.length > CHUNK + 8) return stop()
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    const seq = view.getUint32(0)
    const size = view.getUint32(4)
    if (!seq && live) return live.read(buf, false)
    if (!size) {
      if (buf.length !== 8 || pending.keys().next().value !== seq) return stop()
      bytes -= pending.get(seq)!.length
      pending.delete(seq)
      arm()
      return
    }
    const ahead = seq - (channel.lastReceivedSeq() + 1)
    if (
      size < 16 ||
      size > WINDOW ||
      !fitsRelayFrame(size - 16, channel.channelId, seq, options.maxBytes, true) ||
      ahead < 0 ||
      ahead > (firstFrame ? MAX_RELAY_LEAD : 0) ||
      buf.length === 8
    )
      return stop()
    // The first direct frame may beat the tail of the ordered Relay stream.
    // Reuse the single, bounded assembly buffer. Never reset this deadline.
    if (!partial) {
      if (ahead) timeout = setTimeout(() => stop(), ACK_TIMEOUT)
      partial = { seq, data: new Uint8Array(size), offset: 0 }
    }
    if (partial.seq !== seq || partial.data.length !== size || partial.offset + buf.length - 8 > size)
      return stop()
    partial.data.set(buf.subarray(8), partial.offset)
    partial.offset += buf.length - 8
    if (partial.offset === size && !ahead) deliver(partial)
  }
  function deliver(packet: Packet) {
    clearTimeout(timeout)
    partial = undefined
    firstFrame = false
    if (!options.allowed() || !options.receive(packet)) return stop()
    lastDirect = packet.seq
    const ack = new Uint8Array(8)
    new DataView(ack.buffer).setUint32(0, packet.seq)
    pipe?.send(ack)
  }
  function fitsSignal(bytes: number) {
    return fitsRelayFrame(bytes, channel.channelId, channel.lastSentSeq() + 1, options.maxBytes, true)
  }
  function signal(fields: object) {
    const body = new TextEncoder().encode(JSON.stringify(fields))
    const raw = new Uint8Array(body.length + 1)
    raw[0] = 255
    raw.set(body, 1)
    if (!fitsSignal(raw.length)) return stop()
    if (!options.relay(channel.sealBytes(raw))) options.fatal()
  }
  function safeNetwork() {
    try { return options.safeNetwork?.() ?? true } catch { return false }
  }
  async function begin(id: string, until: number, offer?: string) {
    if (token || !options.allowed()) return
    let fullIce = !!options.fullIce?.() && !offer?.includes('a=ice-lite')
    if (host && fullIce) fullIce = safeNetwork()
    // Bound disclosures even if an authenticated peer sends extra retries.
    const usePublic = fullIce && !!options.publicStun?.()
    if (usePublic && Date.now() < coolUntil) {
      if (!host) return scheduleRecovery()
      fullIce = false
    }
    attemptPublic = fullIce && usePublic
    if (attemptPublic && ++publicAttempts >= 3) {
      coolUntil = Date.now() + 300000
      publicAttempts = 0
    }
    providerIndex = remoteIndex = undefined
    attemptFull = fullIce
    const local = options.mdns?.() ? id : undefined
    clearTimeout(recovery)
    attempts++
    mdnsQuery = false
    candidates = { ipv4: false, ipv6: false, mdns: false, srflx: false }
    token = id
    expires = until
    negotiating = true
    const localDeadline = Math.min(Date.now() + TTL, until)
    timeout = setTimeout(() => {
      lastFailure = 'timeout'
      stop()
    }, localDeadline - Date.now())
    const fail = () => {
      if (token === id) {
        const reason = pipe ? 'disconnected' : 'negotiation'
        stop()
        lastFailure = reason
      }
    }
    try {
      const created = await options.factory({
        fullIce,
        publicStun: attemptPublic,
        provider(index) {
          if (token === id && attemptPublic && Number.isInteger(index) && index >= 0 && index < providers.length)
            providerIndex = index
        },
        localName: local && directLocalName(local),
        open(p) {
          if (token !== id || !options.allowed() || !answered || Date.now() >= localDeadline) return fail()
          clearTimeout(timeout)
          firstFrame = true
          delay = 20000
          pipe = p
          if (options.onPathChange) queueMicrotask(options.onPathChange)
          if (options.maintain?.()) live = continuity(host, token, {
            sent: channel.lastSentSeq, received: channel.lastReceivedSeq,
            allowed: options.allowed, rtc: data => p.send(data),
            relay: data => options.relay({ seq: ROUTE_PROBE, data }),
            failed: fail, lost: options.lost!, end: options.end!
          })
        },
        message(b) {
          if (token === id)
            try {
              message(b)
            } catch {
              fail()
            }
        },
        // Gathering expires, but an established channel outlives the negotiation timer.
        current: () => token === id && options.allowed() && (!!pipe || (Date.now() < localDeadline &&
          (!attemptPublic || (!!options.publicStun?.() && (!host || safeNetwork()))))),
        failed: fail
      })
      if (token !== id || !options.allowed() || Date.now() >= localDeadline) {
        created.close()
        return fail()
      }
      peer = created
      const description = await created.describe(offer)
      if (token !== id || !options.allowed() || Date.now() >= localDeadline) return fail()
      if (host) {
        for (const line of description.split(/\r?\n/)) {
          if (!line.startsWith('a=candidate:')) continue
          const address = line.split(' ')[4]
          if (address?.endsWith('.local')) candidates.mdns = true
          else if (address?.includes(':')) candidates.ipv6 = true
          else if (address?.includes('.')) candidates.ipv4 = true
          if (line.includes(' typ srflx')) candidates.srflx = true
        }
      }
      negotiating = false
      answered = !host
      signal({ token, expires, ...(attemptPublic ? { providerIndex } : {}), sdp: directDescription(description, host, local, fullIce) })
    } catch {
      fail()
    }
  }
  return {
    diagnostics(): DirectDiagnostics | undefined {
      if (!host || !attempts) return
      return {
        ...(providerIndex !== undefined ? { hostProvider: providers[providerIndex] } : {}),
        ...(remoteIndex !== undefined ? { browserProvider: providers[remoteIndex] } : {}),
        attempts, lastFailure, fullIce: attemptFull, ...candidates,
        mdnsQuery: mdnsQuery || !!peer?.sawLocalQuery?.(), network: pipe?.network?.()
      }
    },
    standby: () => live?.available,
    healthy: () => !!live?.healthy(),
    detach: () => !!live?.lose(),
    probe: () => live?.probe(),
    finish: (code: number) => live?.close(code),
    route(seq: number, data: string | Uint8Array) {
      if (seq !== ROUTE_PROBE || typeof data === 'string') return false
      live?.read(data, true)
      return true
    },
    start() {
      if (!host || token || !options.allowed()) return
      if (options.roam?.()) signal({ ready: true })
      void begin(randomHex(16), Date.now() + TTL)
    },
    retry() {
      if (host || !ready || !options.allowed()) return
      if (live) return live.wake()
      if (Date.now() - lastRetry < 10000) return
      lastRetry = Date.now()
      delay = 20000
      stop()
      signal({ retry: lastRetry })
    },
    stop,
    // A delayed relay replay may follow delivery over the DataChannel.
    duplicate(seq: number) {
      return lastDirect > 0 && seq > 0 && seq <= lastDirect
    },
    get transport(): 'p2p-lan' | 'p2p' | undefined {
      if (!pipe) return undefined
      return pipe.isLan?.() ? 'p2p-lan' : 'p2p'
    },
    get active() {
      return !!pipe
    },
    control(raw: Uint8Array) {
      // Called immediately after authenticated Relay open, before dispatch.
      // Let the caller deliver that frame first. Cancellation clears partial.
      const held = partial
      if (held && held.offset === held.data.length && held.seq === channel.lastReceivedSeq() + 1) {
        queueMicrotask(() => {
          try {
            if (partial === held) deliver(held)
          } catch {
            stop()
          }
        })
      }
      if (raw[0] !== 255) return false
      if (raw.length > 4096 || !options.allowed()) return true
      try {
        const msg = JSON.parse(new TextDecoder().decode(raw.subarray(1)))
        if (options.roam?.()) {
          if (!host && typeof msg.ready === 'boolean') {
            ready = msg.ready
            if (!ready) stop()
            else scheduleRecovery()
            return true
          }
          if (host && Number.isSafeInteger(msg.retry) && Math.abs(Date.now() - msg.retry) < TTL &&
              Date.now() - lastRetry >= 10000) {
            lastRetry = Date.now()
            stop()
            void begin(randomHex(16), Date.now() + TTL)
            return true
          }
        }
        if (msg.stop === true && token && msg.token === token) {
          stop()
          return true
        }
        if (
          !Number.isSafeInteger(msg.expires) ||
          msg.expires <= Date.now() ||
          msg.expires > Date.now() + TTL + (host ? 0 : MAX_HOST_LEAD) ||
          typeof msg.token !== 'string' ||
          !/^[a-f0-9]{32}$/.test(msg.token) ||
          typeof msg.sdp !== 'string' ||
          directDescription(msg.sdp, !host, options.mdns?.() ? msg.token : undefined,
            host ? attemptFull : !!options.fullIce?.() && !msg.sdp.includes('a=ice-lite')) !== msg.sdp
        )
          return true
        if (!host) {
          if (ready && token && token !== msg.token) stop()
          void begin(msg.token, msg.expires, msg.sdp)
        }
        else if (peer && msg.token === token && msg.expires === expires && !answered && !negotiating) {
          // Peer metadata is advisory only. Never use it to choose a destination.
          if (attemptPublic && Number.isInteger(msg.providerIndex) && msg.providerIndex >= 0 &&
              msg.providerIndex < providers.length) remoteIndex = msg.providerIndex
          answered = true
          void peer.accept(msg.sdp).catch(() => {
            if (token === msg.token) { lastFailure = 'negotiation'; stop() }
          })
        }
      } catch {
        /* Reject malformed signals without logging local addresses. */
      }
      return true
    },
    disable() {
      const id = token
      stop()
      if (host && options.roam?.()) return signal({ ready: false })
      if (id) {
        const bytes = new TextEncoder().encode(JSON.stringify({ stop: true, token: id }))
        const raw = new Uint8Array(bytes.length + 1)
        raw[0] = 255
        raw.set(bytes, 1)
        if (fitsSignal(raw.length) && !options.relay(channel.sealBytes(raw))) options.fatal()
      }
    },
    send(packet: Packet): boolean {
      const { seq, data } = packet
      if (!pipe) return options.relay(packet)
      if (
        !options.allowed() ||
        seq > 0xffffffff ||
        pending.size >= 128 ||
        bytes + data.length > WINDOW ||
        pipe.buffered() > WINDOW
      ) {
        stop()
        return options.relay(packet)
      }
      pending.set(seq, data)
      bytes += data.length
      if (!watchdog) arm()
      try {
        for (let i = 0; i < data.length; i += CHUNK) {
          const chunk = data.subarray(i, i + CHUNK)
          const frame = new Uint8Array(chunk.length + 8)
          const view = new DataView(frame.buffer)
          view.setUint32(0, seq)
          view.setUint32(4, data.length)
          frame.set(chunk, 8)
          pipe.send(frame)
        }
      } catch {
        stop()
      }
      return true
    }
  }
}

// Each provider gets a separate ICE generation. Only the selected peer may
// deliver data or terminate the enclosing direct session.
export function createPublicStunPeer(
  events: DirectEvents,
  host: boolean,
  createPeer: (events: DirectEvents, url: string) => DirectPeer & {
    gather?(remote?: string): Promise<void>
    local(): string | undefined
    finalize?(sdp: string): string
    shutdown?(): Promise<void>
  }
): DirectPeer {
  let active: ReturnType<typeof createPeer> | undefined
  let closed = false
  let started = false
  let cancel: (() => void) | undefined
  return {
    sawLocalQuery: () => !!active?.sawLocalQuery?.(),
    async describe(remote) {
      if (started) throw Error('Direct gathering already started')
      started = true
      const deadline = Date.now() + 4500
      for (const [index, url] of PUBLIC_STUN.entries()) {
        if (closed || !events.current() || Date.now() >= deadline) break
        const last = index === PUBLIC_STUN.length - 1
        let selected = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let fail!: () => void
        const failure = new Promise<never>((_, reject) => {
          fail = () => reject(Error('Direct gathering interrupted'))
        })
        // Gathering has a deadline. Once selected, forward only this peer’s events.
        let peer: ReturnType<typeof createPeer> | undefined
        const live = () => !closed && !!peer && active === peer
        const current = () => live() && events.current()
        try {
          events.provider?.(index)
          if (closed || !events.current()) throw Error('Direct attempt cancelled')
          peer = createPeer({
            ...events,
            current,
            failed: () => {
              if (!live()) return
              if (selected) events.failed()
              else fail()
            },
            open: pipe => { if (selected && live()) events.open(pipe) },
            message: bytes => { if (selected && live()) events.message(bytes) }
          }, url)
          active = peer
          cancel = fail
          const timeout = new Promise<undefined>(resolve => {
            timer = setTimeout(() => resolve(undefined), Math.min(1500, deadline - Date.now()))
          })
          const result = await Promise.race([
            peer.gather ? peer.gather(remote) : peer.describe(remote), failure, timeout
          ])
          const sdp = result ?? peer.local()
          if (!current() || !sdp) throw Error('Direct gathering interrupted')
          if (last || directDescription(sdp, host, undefined, true).includes(' typ srflx')) {
            const description = peer.finalize?.(sdp) ?? sdp
            selected = true
            return description
          }
        } catch (error) {
          if (last) throw error
        } finally {
          clearTimeout(timer)
          cancel = undefined
          if (!selected && peer && active === peer) {
            active = undefined
            // The browser closes synchronously. Wait for werift to release its sockets.
            if (!peer.shutdown) peer.close()
            else try {
              const limit = new Promise<never>((_, reject) => {
                cancel = () => reject(Error('ICE shutdown interrupted'))
                timer = setTimeout(cancel, deadline - Date.now())
              })
              await Promise.race([peer.shutdown(), limit])
            } finally {
              cancel = undefined
              clearTimeout(timer)
            }
          }
        }
      }
      throw Error('Direct gathering cancelled or timed out')
    },
    async accept(answer) {
      if (!active) throw Error('No active direct peer')
      await active.accept(answer)
    },
    close() {
      closed = true
      cancel?.()
      active?.close()
      active = undefined
    }
  }
}
