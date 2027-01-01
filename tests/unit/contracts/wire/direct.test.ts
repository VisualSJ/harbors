import { afterEach, expect, it, vi } from 'vitest'
import {
  continuity, ROUTE_PROBE, createDirectPath,
  createE2eeChannel,
  directDescription,
  directLocalName,
  DIRECT,
  NODE_CAPABILITIES,
  type DirectEvents,
  type DirectFactory
} from '@harbor/contracts'

const attributes = [
  'a=ice-ufrag:abcd',
  'a=ice-pwd:' + 'a'.repeat(24),
  'a=fingerprint:sha-256 ' + Array(32).fill('FF').join(':')
]
const candidate = (ip: string) => 'a=candidate:foo 1 udp 12 ' + ip + ' 3456 typ host'
const offer = [...attributes, 'a=setup:actpass', candidate('8.8.8.8')].join('\r\n')
const answer = [...attributes, 'a=setup:active'].join('\r\n')

it('rebuilds data-only SDP without related, private, reserved, transition or mDNS addresses', () => {
  const privateIps = [
    'localhost.local',
    '127.0.0.1',
    '10.1.2.3',
    '172.31.0.1',
    '192.168.1.1',
    '100.64.0.1',
    '169.254.1.2',
    '192.0.2.1',
    '198.18.0.1',
    '224.1.1.1',
    '0.0.0.0',
    '0x7f.0.0.1',
    '::1',
    '::ffff:192.168.0.1',
    'fe80::1%en0',
    'fd00::1',
    'fc00::2',
    '2001:db8::1',
    '2002:abcd::1',
    '2001::1',
    '64:ff9b::1',
    '3fff::1'
  ]
  const unsafe = [
    'c=IN IP4 10.0.0.1',
    'o=- 1 2 IN IP6 fd00::1',
    'a=remote-candidates:1 10.0.0.1 5000',
    'a=candidate:1 1 udp 1 9.9.9.9 8888 typ srflx raddr 10.0.0.1 rport 5555',
    ...privateIps.map(candidate)
  ].join('\r\n')
  expect(directDescription(offer + ' raddr 10.1.1.1 rport 8888\r\n' + unsafe, true)).toBe(
    directDescription(offer, true)
  )
  expect(directDescription(answer + '\r\n' + unsafe + '\r\n' + candidate('8.8.8.8'), false)).toBe(
    directDescription(answer, false)
  )
  expect(() => directDescription(offer.replace(candidate('8.8.8.8'), unsafe), true)).toThrow()
  expect(directDescription(offer.replace('8.8.8.8', '2606:4700:4700::1111'), true)).toContain(
    '2606:4700:4700::1111'
  )
})

type Packet = { seq: number; data: Uint8Array }
function pair(
  mdns = false,
  roam = false,
  options: {
    autoRetry?: () => boolean
    onPathChange?: () => void
    maintain?: boolean
    fullIce?: boolean
    publicStun?: () => boolean
    safeNetwork?: () => boolean
    maxBytes?: number
    relayAvailable?: () => boolean
    fatal?: () => void
  } = {}
) {
  const paths: ReturnType<typeof createDirectPath>[] = []
  const events: DirectEvents[] = []
  const delivered: number[] = []
  const relay: Packet[] = []
  const chunks: Uint8Array[] = []
  let enabled = true
  const channels = [true, false].map((host) =>
    createE2eeChannel({
      role: host ? 'responder' : 'initiator',
      channelId: 'session',
      sendKey: new Uint8Array(32).fill(host ? 1 : 2),
      recvKey: new Uint8Array(32).fill(host ? 2 : 1)
    })
  )
  const receive = (i: number, p: Packet) => {
    if (paths[i]!.duplicate(p.seq)) return true
    const opened = channels[i]!.open(p.seq, p.data)
    if (!opened.ok) return false
    if (!paths[i]!.control(opened.value)) delivered.push(opened.value[0]!)
    return true
  }
  const factory = vi.fn<DirectFactory>(async (e) => {
    events.push(e)
    if (e.publicStun) e.provider?.(events.length === 1 ? 0 : 1)
    return {
      describe: async (remote) => (remote ? answer : offer),
      accept: vi.fn(async () => {}),
      close: vi.fn()
    }
  })
  channels.forEach((channel, i) =>
    paths.push(
      createDirectPath({
        channel,
        autoRetry: options.autoRetry,
        host: i === 0,
        onPathChange: i === 0 ? options.onPathChange : undefined,
        maintain: () => !!options.maintain,
        lost: vi.fn(), end: vi.fn(),
        mdns: () => mdns,
        roam: () => roam,
        fullIce: () => !!options.fullIce,
        publicStun: options.publicStun,
        safeNetwork: options.safeNetwork,
        maxBytes: options.maxBytes ?? 4194304,
        factory,
        allowed: () => enabled,
        fatal: () => {
          if (options.fatal) return options.fatal()
          throw Error('fatal')
        },
        receive: (p) => receive(i, p),
        relay: (p) => {
          if (options.relayAvailable?.() === false) return false
          relay.push(p)
          return true
        }
      })
    )
  )
  const host = paths[0]!,
    client = paths[1]!
  async function connect(isLan?: () => boolean) {
    host.start()
    if (roam) expect(receive(1, relay.shift()!)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(receive(1, relay.shift()!)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(receive(0, relay.shift()!)).toBe(true)
    for (const e of events) e.open({ isLan, send: (b) => chunks.push(b), buffered: () => 0 })
    expect(host.active && client.active).toBe(true)
  }
  return {
    host,
    client,
    factory,
    connect,
    events,
    relay,
    chunks,
    delivered,
    deny: () => {
      enabled = false
    },
    receive,
    channels,
    send: (n: number, size = 12) => host.send(channels[0]!.sealBytes(new Uint8Array(size).fill(n)))
  }
}
afterEach(() => vi.useRealTimers())

it('does not start ICE when off or for stale, malformed or mismatched signals', async () => {
  vi.useFakeTimers()
  const x = pair()
  x.deny()
  x.host.start()
  expect(x.factory).not.toHaveBeenCalled()
  const y = pair()
  y.host.start()
  await vi.advanceTimersByTimeAsync(16000)
  expect(y.receive(1, y.relay[0]!)).toBe(true)
  expect(y.factory).toHaveBeenCalledTimes(1)
  const unrelated = createE2eeChannel({
    role: 'initiator',
    channelId: 'other',
    sendKey: new Uint8Array(32),
    recvKey: new Uint8Array(32).fill(1)
  })
  expect(unrelated.open(y.relay[0]!.seq, y.relay[0]!.data).ok).toBe(false)
  expect(y.client.control(new Uint8Array([255, 1]))).toBe(true)
  expect(y.client.active).toBe(false)
})

it('reassembles chunks and replays only original ciphertext on lost ACK without duplicate delivery', async () => {
  vi.useFakeTimers()
  const x = pair()
  await x.connect()
  x.send(1, 262144)
  const packets = x.chunks.splice(0)
  expect(packets.length).toBeGreaterThan(20)
  for (const b of packets) x.events[1]!.message(b)
  expect(x.delivered).toEqual([1])
  x.send(2, 65536)
  x.events[1]!.message(x.chunks[1]!)
  await vi.advanceTimersByTimeAsync(1900)
  expect(x.host.active).toBe(false)
  x.send(3)
  expect(x.relay.map((p) => p.seq)).toEqual([2, 3, 4])
  for (const p of x.relay) expect(x.receive(1, p)).toBe(true)
  expect(x.delivered).toEqual([1, 2, 3])
  x.client.stop(false)
})

it('retires ACKed data, bounds pending bytes and closes without replay on revocation', async () => {
  vi.useFakeTimers()
  const x = pair()
  await x.connect()
  x.send(1)
  x.events[1]!.message(x.chunks.shift()!)
  x.events[0]!.message(x.chunks.shift()!)
  x.send(2, 600000)
  x.send(3, 600000)
  expect(x.host.active).toBe(false)
  expect(x.relay.map((p) => p.seq)).toEqual([3, 4])
  x.client.stop(false)
  const y = pair()
  await y.connect()
  y.send(1)
  y.deny()
  y.host.stop(false)
  y.client.stop(false)
  await vi.advanceTimersByTimeAsync(2000)
  expect(y.relay).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps peer routes unchanged while a sealed peer-like payload can reuse the transport', async () => {
  vi.useFakeTimers()
  expect([...NODE_CAPABILITIES] as string[]).not.toContain(DIRECT)
  const x = pair()
  await x.connect()
  const raw = new TextEncoder().encode(
    JSON.stringify({ type: 'request', id: 1, input: { op: 'workbench', method: 'workspace.list' } })
  )
  const sealed = x.channels[0]!.sealBytes(raw)
  x.host.send(sealed)
  expect(x.channels[1]!.open(sealed.seq, x.chunks[0]!.subarray(8))).toEqual({ ok: true, value: raw })
  x.host.stop(false)
  x.client.stop(false)
})

it('rejects a different attempt token, tears down on timeout and ignores late open', async () => {
  vi.useFakeTimers()
  const x = pair()
  x.host.start()
  await vi.advanceTimersByTimeAsync(1)
  const sealed = x.relay.shift()!
  const request = x.channels[1]!.open(sealed.seq, sealed.data)
  if (!request.ok) throw Error()
  const signal = JSON.parse(new TextDecoder().decode(request.value.subarray(1)))
  const response = new TextEncoder().encode(
    JSON.stringify({ ...signal, token: '0'.repeat(32), sdp: directDescription(answer, false) })
  )
  expect(x.host.control(Uint8Array.of(255, ...response))).toBe(true)
  const peer = await x.factory.mock.results[0]!.value
  expect(peer.accept).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(16000)
  expect(peer.close).toHaveBeenCalledTimes(1)
  x.events[0]!.open({ send: vi.fn(), buffered: () => 0 })
  expect(x.host.active).toBe(false)
})

it('disables during in-flight transfer and drains before signaling stop', async () => {
  vi.useFakeTimers()
  const x = pair()
  await x.connect()
  x.send(7, 100000)
  x.events[1]!.message(x.chunks.shift()!)
  x.host.disable()
  x.send(8)
  expect(x.relay.map((p) => p.seq)).toEqual([2, 3, 4])
  for (const p of x.relay) expect(x.receive(1, p)).toBe(true)
  expect(x.delivered).toEqual([7, 8])
  expect(x.client.active || x.host.active).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('pins one mDNS name to the authenticated attempt and strips interface metadata from both directions', async () => {
  vi.useFakeTimers()
  const x = pair()
  const other = directLocalName('a'.repeat(32))
  const token = 'b'.repeat(32)
  const alias = directLocalName(token)
  const raw = [
    offer,
    candidate(alias) + ' raddr 192.168.1.2 rport 9999 network-id 3',
    candidate(other),
    candidate('printer.local'),
    candidate('10.0.0.4'),
    'c=IN IP4 10.0.0.4',
    'o=computer 1 1 IN IP4 10.0.0.4'
  ].join('\r\n')
  const filtered = directDescription(raw, true, token)
  expect(filtered).toContain(alias)
  expect(filtered).not.toContain(other)
  expect(filtered).not.toMatch(/printer|10\.0\.|192\.168|raddr|rport|network-id|computer/)
  expect(directDescription(raw, true)).toBe(directDescription(offer, true))
  expect(directDescription(raw, true, 'c'.repeat(32))).toBe(directDescription(offer, true))
  expect(directDescription(answer + '\r\n' + candidate(alias), false, token)).toBe(
    directDescription(answer, false)
  )
  const fake = new TextEncoder().encode(JSON.stringify({ token, expires: Date.now() + 1000, sdp: filtered }))
  x.client.control(Uint8Array.of(255, ...fake))
  expect(x.factory).not.toHaveBeenCalled()
})

it('keeps LAN, interface and related addresses out of the decrypted relay offer and answer', async () => {
  vi.useFakeTimers()
  const x = pair(true)
  const unsafe = [
    'o=stable-device 1 2 IN IP4 192.168.2.7',
    'c=IN IP6 fd00::99',
    candidate('192.168.2.7'),
    candidate('stable.local'),
    candidate('fe80::1%en0')
  ].join('\r\n')
  x.factory.mockImplementation(async (events) => ({
    async describe(remote) {
      return [
        remote ? answer : offer,
        unsafe,
        candidate(events.localName!) + ' raddr 10.8.0.1 rport 4545 network-id 2'
      ].join('\r\n')
    },
    accept: vi.fn(),
    close: vi.fn()
  }))
  x.host.start()
  for (const index of [1, 0]) {
    await vi.advanceTimersByTimeAsync(1)
    const packet = x.relay.shift()!
    const raw = x.channels[index]!.open(packet.seq, packet.data)
    if (!raw.ok) throw Error('invalid signal')
    const json = new TextDecoder().decode(raw.value.slice(1))
    expect(json).not.toMatch(/192\.168|fd00|stable|fe80|en0|raddr|rport|network-id|10\.8\./)
    const msg = JSON.parse(json)
    expect(msg.sdp.includes(directLocalName(msg.token))).toBe(index === 1)
    expect((index === 1 ? x.client : x.host).control(raw.value)).toBe(true)
  }
  expect(x.factory).toHaveBeenCalledTimes(2)
  x.host.stop(false)
  x.client.stop(false)
})

it('requires negotiated Full ICE and reconstructs both directions without related or interface fields', () => {
  const lines = ['10.0.0.4', 'fd00::7', '100.64.0.1', 'fe80::aa', '2606:4700::21f:ff:fe21:33', '8.8.4.4'].map(
    (ip) => candidate(ip).replace('typ host', 'typ srflx raddr 192.168.1.4 rport 4000 network-id 9')
  )
  for (const isOffer of [false, true]) {
    const raw = [isOffer ? offer : answer, ...lines].join('\r\n')
    const clean = directDescription(raw, isOffer, undefined, true)
    expect(clean).toContain('8.8.4.4 3456 typ srflx')
    expect(clean).not.toMatch(/ice-lite|raddr|rport|network-id|192\.168|10\.0|fd00|fe80|fe21|100\.64/)
    expect(directDescription(clean, isOffer, undefined, true)).toEqual(clean)
    expect(directDescription(raw, isOffer)).not.toContain('srflx')
  }
})

it('requires an authenticated readiness signal, debounces retries and stops on disable', async () => {
  vi.useFakeTimers()
  const x = pair(true, true)
  x.client.retry()
  expect(x.relay).toHaveLength(0)
  x.host.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(x.receive(0, x.relay.shift()!)).toBe(true)
  for (const e of x.events) e.open({ send: (b) => x.chunks.push(b), buffered: () => 0 })
  x.send(7)
  x.client.retry()
  x.client.retry()
  expect(x.relay).toHaveLength(1)
  expect(x.receive(0, x.relay.shift()!)).toBe(true)
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  expect(x.delivered).toEqual([7])
  await vi.advanceTimersByTimeAsync(1)
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(x.receive(0, x.relay.shift()!)).toBe(true)
  expect(x.events[0]!.localName).not.toBe(x.events[2]!.localName)
  x.host.disable()
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  await vi.advanceTimersByTimeAsync(16000)
  x.client.retry()
  expect(x.relay).toHaveLength(0)
  expect(x.factory).toHaveBeenCalledTimes(4)
})

function controlMessage(value: unknown) {
  return Uint8Array.of(255, ...new TextEncoder().encode(JSON.stringify(value)))
}

it('tolerates a small host clock lead without extending the local attempt or accepting expired offers', async () => {
  vi.useFakeTimers()
  const now = Date.now()
  for (const lead of [1000, 5000]) {
    const x = pair()
    const proposal = {
      token: 'e'.repeat(32),
      expires: now + lead + 15000 - 100,
      sdp: directDescription(offer, true)
    }
    vi.setSystemTime(now)
    x.client.control(controlMessage(proposal))
    await vi.advanceTimersByTimeAsync(1)
    expect(x.factory).toHaveBeenCalledOnce()
    const answerPacket = x.relay.shift()!
    const opened = x.channels[0]!.open(answerPacket.seq, answerPacket.data)
    if (!opened.ok) throw Error('missing reply')
    expect(JSON.parse(new TextDecoder().decode(opened.value.slice(1)))).toMatchObject({
      token: proposal.token,
      expires: proposal.expires
    })
    await vi.advanceTimersByTimeAsync(14999)
    expect(x.events[0]!.current()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  }
  const y = pair()
  for (const remaining of [-1, 0, 20001]) {
    y.client.control(
      controlMessage({
        token: 'c'.repeat(32),
        expires: Date.now() + remaining,
        sdp: directDescription(offer, true)
      })
    )
  }
  expect(y.factory).not.toHaveBeenCalled()
  expect(y.relay).toHaveLength(0)
})

it('validates the protocol fields and excludes reserved networks and malformed addresses', () => {
  expect(() => directLocalName('invalid')).toThrow('Invalid direct token')
  expect(() => directDescription(offer.repeat(800), true)).toThrow('Invalid description')
  expect(() => directDescription('a=ice-ufrag:short', true)).toThrow('Invalid attribute')
  expect(() => directDescription(offer.replace('abcd', 'x'), true)).toThrow('Invalid attribute')
  for (const ip of ['198.51.100.4', '203.0.113.7', '2003::::1', '10.1.1.12']) {
    expect(() => directDescription(offer.replace('8.8.8.8', ip), true)).toThrow('No eligible candidate')
  }
})

it('keeps Full ICE passive when the local network changes or cannot be inspected', async () => {
  vi.useFakeTimers()
  for (const [safeNetwork, expected] of [
    [undefined, true],
    [() => true, true],
    [() => false, false],
    [
      () => {
        throw Error('offline')
      },
      false
    ]
  ] as const) {
    const x = pair(false, false, { fullIce: true, safeNetwork })
    await x.connect()
    expect(x.events.map((e) => e.fullIce)).toEqual([expected, expected])
    x.host.stop(false)
    x.client.stop(false)
  }
})

it('closes invalid data and acknowledgement streams without delivering a partial packet', async () => {
  vi.useFakeTimers()
  for (const failure of ['small', 'ack', 'gap', 'overlap', 'revoked', 'corrupt', 'closed-ack']) {
    const x = pair()
    await x.connect()
    x.send(1, 50000)
    const [packet, next] = x.chunks
    const listener = x.events[1]!
    if (failure === 'small') listener.message(new Uint8Array(1))
    if (failure === 'ack') listener.message(new Uint8Array(8))
    if (failure === 'gap') {
      new DataView(packet!.buffer).setUint32(0, 100)
      listener.message(packet!)
    }
    if (failure === 'overlap') {
      listener.message(packet!)
      new DataView(next!.buffer).setUint32(4, 40000)
      listener.message(next!)
    }
    if (failure === 'revoked' || failure === 'corrupt' || failure === 'closed-ack') {
      if (failure === 'revoked') x.deny()
      if (failure === 'corrupt') packet![8] = packet![8]! ^ 1
      if (failure === 'closed-ack')
        listener.open({
          send() {
            throw Error('closed')
          },
          buffered: () => 0
        })
      for (const chunk of x.chunks.splice(0)) listener.message(chunk)
    }
    expect(x.client.active).toBe(false)
    expect(x.delivered).toEqual(failure === 'closed-ack' ? [1] : [])
    x.host.stop(false)
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('falls back to Relay after a failed send and fails closed if Relay cannot drain or signal', async () => {
  vi.useFakeTimers()
  let online = true
  const fatal = vi.fn()
  const options = { fatal, relayAvailable: () => online }
  const x = pair(false, false, options)
  await x.connect()
  x.events[0]!.open({
    send() {
      throw Error('closed')
    },
    buffered: () => 0
  })
  x.send(42)
  expect(x.host.active).toBe(false)
  expect(x.receive(1, x.relay.shift()!)).toBe(true)
  expect(x.delivered).toEqual([42])
  x.client.stop(false)
  const y = pair(false, false, options)
  await y.connect()
  y.send(1)
  y.send(2)
  online = false
  y.host.stop()
  expect(fatal).toHaveBeenCalledOnce()
  expect(y.relay).toHaveLength(0)
  y.client.stop(false)
  y.host.disable()
  expect(fatal).toHaveBeenCalledOnce()
  const z = pair(false, false, options)
  z.host.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(fatal).toHaveBeenCalledTimes(2)
  z.host.disable()
  expect(fatal).toHaveBeenCalledTimes(3)
  const tiny = pair(false, false, { maxBytes: 20 })
  tiny.host.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(tiny.relay).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('disposes late peers and ignores old callbacks after cancellation or a rejected offer', async () => {
  vi.useFakeTimers()
  const x = pair()
  const close = vi.fn()
  x.factory.mockResolvedValueOnce({ describe: vi.fn(), accept: vi.fn(), close })
  x.host.start()
  x.host.stop(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(close).toHaveBeenCalledOnce()
  const y = pair()
  y.factory.mockResolvedValueOnce({
    describe: async () => {
      y.deny()
      return offer
    },
    accept: vi.fn(),
    close
  })
  y.host.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(y.relay).toHaveLength(0)
  expect(close).toHaveBeenCalledTimes(2)
  const z = pair()
  z.factory.mockRejectedValueOnce(Error('unavailable'))
  z.host.start()
  await vi.advanceTimersByTimeAsync(1)
  expect(z.relay).toHaveLength(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('ignores stale acceptance failures but tears down the matching attempt', async () => {
  vi.useFakeTimers()
  for (const cancel of [true, false]) {
    const x = pair()
    const close = vi.fn()
    x.factory.mockResolvedValueOnce({
      describe: async () => offer,
      accept: async () => {
        throw Error('closed')
      },
      close
    })
    x.host.start()
    await vi.advanceTimersByTimeAsync(1)
    x.receive(1, x.relay.shift()!)
    await vi.advanceTimersByTimeAsync(1)
    x.receive(0, x.relay.shift()!)
    if (cancel) x.host.stop(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(close).toHaveBeenCalledOnce()
    expect(x.host.active).toBe(false)
    x.client.stop(false)
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('changes attempts only after readiness, without letting superseded events end the new attempt', async () => {
  vi.useFakeTimers()
  const x = pair(true, true)
  const proposal = (token: string) =>
    controlMessage({
      token,
      sdp: directDescription(offer, true),
      expires: Date.now() + 10000
    })
  const first = proposal('a'.repeat(32))
  x.client.control(Uint8Array.of(255, ...new Uint8Array(4096)))
  expect(x.factory).not.toHaveBeenCalled()
  x.client.control(first)
  x.client.control(first)
  expect(x.factory).toHaveBeenCalledOnce()
  const initial = x.events[0]!
  expect(initial.current()).toBe(true)
  x.client.control(controlMessage({ ready: true }))
  x.client.control(proposal('b'.repeat(32)))
  expect(x.factory).toHaveBeenCalledTimes(2)
  initial.failed()
  initial.message(new Uint8Array(2))
  expect(initial.current()).toBe(false)
  expect(x.events[1]!.current()).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  expect(x.relay).toHaveLength(1)
  x.client.stop(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the first direct frame behind an in-flight Relay notification until it is delivered', async () => {
  vi.useFakeTimers()
  for (const halfway of [true, false]) {
    const x = pair()
    await x.connect()
    const notice = x.channels[0]!.sealBytes(Uint8Array.of(7))
    x.send(8, 131156)
    const chunks = x.chunks.splice(0)
    const n = halfway ? 1 : chunks.length
    for (const frame of chunks.splice(0, n)) x.events[1]!.message(frame)
    expect(x.client.active).toBe(true)
    expect(x.delivered).toEqual([])
    expect(x.chunks).toHaveLength(0)
    expect(x.receive(1, notice)).toBe(true)
    expect(x.delivered).toEqual([7])
    for (const frame of chunks) x.events[1]!.message(frame)
    await vi.advanceTimersByTimeAsync(0)
    expect(x.delivered).toEqual([7, 8])
    expect(x.chunks).toHaveLength(1)
    x.events[0]!.message(x.chunks.shift()!)
    await vi.advanceTimersByTimeAsync(2000)
    expect(x.client.active && x.host.active).toBe(true)
    expect(x.relay).toHaveLength(0)
    x.host.stop(false)
    x.client.stop(false)
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('expires an incomplete handoff without acknowledging it and accepts the original Relay replay', async () => {
  vi.useFakeTimers()
  const x = pair()
  await x.connect()
  const first = x.channels[0]!.sealBytes(Uint8Array.of(1))
  x.send(2, 50000)
  x.events[1]!.message(x.chunks.shift()!)
  await vi.advanceTimersByTimeAsync(1700)
  x.events[1]!.message(x.chunks.shift()!)
  expect(x.client.active).toBe(true)
  await vi.advanceTimersByTimeAsync(100)
  expect(x.client.active || x.host.active).toBe(false)
  expect(x.delivered).toEqual([])
  expect(x.relay).toHaveLength(1)
  expect(x.receive(1, first)).toBe(true)
  expect(x.receive(1, x.relay[0]!)).toBe(true)
  expect(x.delivered).toEqual([1, 2])
  expect(vi.getTimerCount()).toBe(0)
})

it('rechecks authority, cancellation and integrity before releasing a held frame', async () => {
  vi.useFakeTimers()
  for (const failure of ['cancel', 'revoked', 'corrupt', 'closed-ack', 'overflow']) {
    const x = pair()
    await x.connect()
    const first = x.channels[0]!.sealBytes(Uint8Array.of(1))
    if (failure === 'closed-ack')
      x.events[1]!.open({
        send() {
          throw Error('closed')
        },
        buffered: () => 0
      })
    x.send(2)
    const frame = x.chunks.shift()!
    if (failure === 'corrupt') frame[8] = frame[8]! ^ 1
    x.events[1]!.message(frame)
    expect(x.client.active).toBe(true)
    if (failure === 'overflow') {
      x.send(3)
      x.events[1]!.message(x.chunks.shift()!)
    }
    expect(x.receive(1, first)).toBe(true)
    if (failure === 'cancel') x.client.stop(false)
    if (failure === 'revoked') x.deny()
    await vi.advanceTimersByTimeAsync(0)
    expect(x.client.active).toBe(false)
    expect(x.delivered).toEqual(failure === 'closed-ack' ? [1, 2] : [1])
    expect(x.chunks).toEqual([])
    x.host.stop(false)
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('only tolerates a bounded initial lead and rejects gaps once direct delivery has begun', async () => {
  vi.useFakeTimers()
  for (const count of [8, 9]) {
    const x = pair()
    await x.connect()
    const before = Array.from({ length: count }, () => x.channels[0]!.sealBytes(Uint8Array.of(3)))
    x.send(4)
    x.events[1]!.message(x.chunks.shift()!)
    expect(x.client.active).toBe(count === 8)
    if (count === 8) {
      for (const frame of before) expect(x.receive(1, frame)).toBe(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(x.delivered).toEqual([...Array(8).fill(3), 4])
      x.events[0]!.message(x.chunks.shift()!)
      x.channels[0]!.sealBytes(Uint8Array.of(5))
      x.send(6)
      x.events[1]!.message(x.chunks.shift()!)
      expect(x.client.active).toBe(false)
      expect(x.delivered).toHaveLength(9)
    }
    x.host.stop(false)
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('reports only an accepted channel and restores the relay after the ACK timeout', async () => {
  vi.useFakeTimers()
  const routes: Array<string | undefined> = []
  const x = pair(false, false, { onPathChange: () => routes.push(x.host.transport) })
  expect(x.host.transport).toBeUndefined()
  await x.connect(() => true)
  expect(routes).toEqual(['p2p-lan'])
  x.send(7)
  await vi.advanceTimersByTimeAsync(1801)
  expect(routes).toEqual(['p2p-lan', undefined])
  expect(x.host.active).toBe(false)
  expect(x.relay).toHaveLength(1)
  const y = pair()
  await y.connect()
  expect(y.client.transport).toBe('p2p')
})

it('requires a live authenticated round trip and fails closed if both paths disappear', async () => {
  vi.useFakeTimers()
  const fatal = vi.fn()
  const x = pair(false, false, { maintain: true, fatal })
  expect(x.client.detach()).toBe(false)
  await x.connect()
  await Promise.resolve()
  expect(x.client.healthy()).toBe(false)
  expect(x.client.route(1, 'bad')).toBe(false)
  expect(x.client.route(ROUTE_PROBE, 'bad')).toBe(false)
  const ping = x.chunks[0]!
  x.events[1]!.message(ping)
  x.events[0]!.message(x.chunks.pop()!)
  expect(x.host.healthy()).toBe(true)
  expect(x.client.healthy()).toBe(false)
  x.events[0]!.message(x.chunks[1]!)
  x.events[1]!.message(x.chunks.pop()!)
  expect(x.client.detach()).toBe(true)
  expect(x.client.standby()).toBe(false)
  x.client.retry()
  x.client.probe()
  expect(x.host.route(ROUTE_PROBE, x.relay.pop()!.data)).toBe(true)
  expect(x.client.route(ROUTE_PROBE, x.relay.pop()!.data)).toBe(true)
  expect(x.client.standby()).toBe(true)
  x.host.finish(4003)
  x.client.detach()
  x.events[1]!.failed()
  expect(fatal).toHaveBeenCalledOnce()
  x.host.stop(false)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('rechecks a suspended RTC path before replacing it (detached=%s)', async detached => {
  vi.useFakeTimers()
  const fatal = vi.fn()
  const x = pair(false, true, { maintain: true, fatal })
  await x.connect()
  await Promise.resolve()
  x.events[0]!.message(x.chunks.pop()!)
  const oldReply = x.chunks.pop()!
  x.events[1]!.message(oldReply)
  expect(x.client.healthy()).toBe(true)
  if (detached) expect(x.client.detach()).toBe(true)
  vi.setSystemTime(Date.now() + 15000)
  x.chunks.length = 0
  x.client.retry()
  x.client.retry()
  expect(x.client.active).toBe(true)
  expect(fatal).not.toHaveBeenCalled()
  expect(x.chunks).toHaveLength(1)
  x.events[1]!.message(oldReply)
  expect(x.client.healthy()).toBe(false)
  x.events[0]!.message(x.chunks.pop()!)
  x.events[1]!.message(x.chunks.pop()!)
  expect(x.client.healthy()).toBe(true)
  expect(x.factory).toHaveBeenCalledTimes(2)
  x.host.stop(false)
  x.client.stop(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('still expires an unresponsive RTC path despite repeated foreground hints', async () => {
  vi.useFakeTimers()
  const x = pair(false, true, { maintain: true })
  await x.connect()
  await Promise.resolve()
  vi.setSystemTime(Date.now() + 15000)
  x.client.retry()
  expect(x.client.active).toBe(true)
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(1000)
    if (x.client.active) x.client.retry()
  }
  expect(x.client.active).toBe(false)
  x.relay.length = 0
  x.client.retry()
  expect(x.relay).toHaveLength(1)
  expect(x.receive(0, x.relay.shift()!)).toBe(true)
  x.host.stop(false)
  x.client.stop(false)
  expect(vi.getTimerCount()).toBe(0)
})

function links() {
  const rtc: Uint8Array[] = [], relay: Uint8Array[] = []
  const deps = {
    sent: () => 1, received: vi.fn(() => 1), allowed: vi.fn(() => true),
    failed: vi.fn(), lost: vi.fn(), end: vi.fn(),
    rtc: vi.fn((data: Uint8Array) => { rtc.push(data) }),
    relay: vi.fn((data: Uint8Array) => { relay.push(data); return true })
  }
  const host = continuity(true, 'a'.repeat(32), deps)
  const client = continuity(false, 'a'.repeat(32), deps)
  return { host, client, rtc, relay, deps, stop: () => { host.stop(); client.stop() } }
}

it('rejects replay, reflection, damaged controls, wrong offer and delayed route replies', async () => {
  vi.useFakeTimers()
  const { host, client, rtc, relay, deps, stop } = links()
  const other = continuity(false, 'b'.repeat(32), deps)
  other.stop()
  client.probe()
  await Promise.resolve()
  const probe = relay.shift()!
  host.read(probe, true)
  host.read(probe, true)
  client.read(probe, true)
  expect(relay).toHaveLength(1)
  client.lose()
  client.read(relay.pop()!, true)
  expect(client.available).toBe(false)
  client.probe()
  host.read(relay.pop()!, true)
  client.read(relay.pop()!, true)
  expect(client.available).toBe(true)
  host.close(4003)
  const close = rtc.pop()!
  const wrong = continuity(false, 'c'.repeat(32), deps)
  wrong.read(close, false)
  wrong.stop()
  client.read(close, true)
  host.read(close, false)
  client.read(close.slice(1), false)
  client.read(close, false)
  expect(deps.end.mock.calls).toEqual([[4003]])
  deps.allowed.mockReturnValue(false)
  client.read(close, false)
  await vi.advanceTimersByTimeAsync(4000)
  expect(deps.end).toHaveBeenCalledTimes(4)
  stop()
  other.read(close, false)
  expect(vi.getTimerCount()).toBe(0)
})

it('expires RTC blackholes and repairs only the missing relay when RTC pongs continue', async () => {
  vi.useFakeTimers()
  const x = links()
  await Promise.resolve()
  x.deps.received.mockReturnValue(0)
  x.host.read(x.rtc[1]!, false)
  expect(x.rtc).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(12000)
  expect(x.deps.failed).toHaveBeenCalledTimes(2)
  x.stop()
  const y = links()
  await Promise.resolve()
  for (let i = 0; i < 4; i++) {
    const ping = y.rtc.pop()!
    y.host.read(ping, false)
    const reply = y.rtc.pop()!
    y.deps.received.mockReturnValueOnce(0)
    y.client.read(reply, false)
    y.client.read(reply, false)
    await vi.advanceTimersByTimeAsync(4000)
  }
  expect(y.deps.lost).toHaveBeenCalledOnce()
  expect(y.client.healthy()).toBe(true)
  y.deps.rtc.mockImplementation(() => { throw Error('closed') })
  y.client.close(1000)
  await vi.advanceTimersByTimeAsync(4000)
  expect(y.deps.failed).toHaveBeenCalled()
  y.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not reuse a stale RTC pong after browser suspension or probe after disposal', async () => {
  vi.useFakeTimers()
  const { host, client, rtc, relay, stop } = links()
  await Promise.resolve()
  host.read(rtc.pop()!, false)
  const reply = rtc.pop()!
  client.read(reply, false)
  expect(client.healthy()).toBe(true)
  const start = Date.now()
  vi.setSystemTime(start - 1)
  expect(client.healthy()).toBe(false)
  vi.setSystemTime(start + 13000)
  client.read(reply, false)
  client.read(rtc.shift()!, false)
  host.read(rtc.pop()!, false)
  expect(host.healthy()).toBe(false)
  expect(client.lose()).toBe(false)
  stop()
  client.probe()
  expect(relay).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('backs off only while ready on relay and cancels the timer on disable and disposal', async () => {
  vi.useFakeTimers()
  let visible = false
  const x = pair(false, true, { autoRetry: () => visible })
  x.client.control(controlMessage({ ready: true }))
  await vi.advanceTimersByTimeAsync(20000)
  expect(x.relay).toHaveLength(0)
  visible = true
  await vi.advanceTimersByTimeAsync(20000)
  expect(x.relay).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(39999)
  expect(x.relay).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(x.relay).toHaveLength(2)
  x.client.control(controlMessage({ ready: false }))
  await vi.advanceTimersByTimeAsync(300000)
  expect(x.relay).toHaveLength(2)
  x.client.control(controlMessage({ ready: true }))
  x.client.stop(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('leaves a working data channel alone and retries after disconnection', async () => {
  vi.useFakeTimers()
  const x = pair(false, true, { autoRetry: () => true })
  x.host.start()
  await vi.advanceTimersByTimeAsync(1)
  for (const packet of x.relay.splice(0)) x.receive(1, packet)
  await vi.advanceTimersByTimeAsync(1)
  x.receive(0, x.relay.shift()!)
  for (const e of x.events) e.open({ send() {}, buffered: () => 0 })
  expect(x.client.active).toBe(true)
  await vi.advanceTimersByTimeAsync(60000)
  expect(x.relay).toHaveLength(0)
  x.events[1]!.failed()
  x.events[0]!.failed()
  expect(x.host.diagnostics()).toMatchObject({ attempts: 1, lastFailure: 'disconnected', ipv4: true })
  expect(JSON.stringify(x.host.diagnostics())).not.toContain('8.8.8.8')
  await vi.advanceTimersByTimeAsync(20000)
  expect(x.relay).toHaveLength(1)
  x.client.stop(false)
})

it('retains only diagnostic flags after a mixed offer and skips recovery after revocation', async () => {
  vi.useFakeTimers()
  const x = pair(true, true, { autoRetry: () => true })
  expect(x.host.diagnostics()).toBeUndefined()
  x.factory.mockImplementationOnce(async e => ({
    sawLocalQuery: () => true,
    describe: async () => [offer, candidate(e.localName!), candidate('2606:4700:4700::1111'),
      candidate('8.8.4.4').replace('typ host', 'typ srflx'), candidate('invalid')].join('\r\n'),
    accept: async () => {}, close() {}
  }))
  x.host.start()
  await vi.advanceTimersByTimeAsync(1)
  x.receive(1, x.relay.shift()!)
  x.relay.length = 0
  x.deny()
  await vi.advanceTimersByTimeAsync(22000)
  expect(x.relay).toHaveLength(0)
  expect(x.host.diagnostics()).toEqual({
    attempts: 1, lastFailure: 'timeout', mdns: true, mdnsQuery: true, ipv4: true, ipv6: true,
    srflx: true, fullIce: false, network: undefined
  })
})

it('preserves mapped IPv4 alongside many IPv6 addresses without leaking related addresses', () => {
  const many = Array.from({ length: 9 }, (_, i) => candidate('2606:4700::' + (i + 1)))
  const mapped = candidate('8.8.4.4').replace('typ host', 'typ srflx raddr 192.168.1.1 rport 1234')
  for (const isOffer of [true, false]) {
    const raw = [isOffer ? offer : answer, ...many, ...many, mapped, mapped].join('\r\n')
    const clean = directDescription(raw, isOffer, undefined, true)
    expect(clean.match(/a=candidate:/g)).toHaveLength(4)
    expect(clean).toContain('2606:4700::1')
    expect(clean.match(/8\.8\.4\.4/g)).toHaveLength(1)
    expect(clean).not.toContain('192.168.')
    expect(directDescription(clean, isOffer, undefined, true)).toBe(clean)
  }
})

it('reports independent providers and keeps accepted channels after the gathering deadline', async () => {
  vi.useFakeTimers()
  const x = pair(false, false, { fullIce: true, publicStun: () => true })
  await x.connect()
  expect(x.host.diagnostics()).toMatchObject({ hostProvider: 'Cloudflare', browserProvider: 'Twilio' })
  await vi.advanceTimersByTimeAsync(16000)
  expect(x.events.every(e => e.current())).toBe(true)
  x.deny()
  expect(x.events.some(e => e.current())).toBe(false)
  x.host.stop(false)
  x.client.stop(false)
})

it('cools down public probes without blocking passive direct attempts', async () => {
  vi.useFakeTimers()
  const x = pair(false, false, { fullIce: true, publicStun: () => true })
  for (let i = 0; i < 4; i++) {
    x.host.start()
    expect(x.events[i]!.publicStun).toBe(i < 3)
    await vi.advanceTimersByTimeAsync(16000)
  }
  await vi.advanceTimersByTimeAsync(300000)
  x.host.start()
  expect(x.events.at(-1)?.publicStun).toBe(true)
  x.host.stop(false)
})

it('stops probing if public consent or safe network is lost during a round', () => {
  let granted = true
  let safe = true
  const x = pair(false, false, { fullIce: true, publicStun: () => granted, safeNetwork: () => safe })
  x.host.start()
  const current = x.events[0]!.current
  expect(current()).toBe(true)
  granted = false
  expect(current()).toBe(false)
  granted = true
  safe = false
  expect(current()).toBe(false)
  x.host.stop(false)
})

it('limits browser disclosures even when authenticated offers arrive more often than expected', async () => {
  vi.useFakeTimers()
  const x = pair(false, false, { fullIce: true, publicStun: () => true })
  for (let i = 0; i < 4; i++) {
    const signal = { token: String(i).repeat(32), expires: Date.now() + 15000,
      sdp: directDescription(offer, true, undefined, true), providerIndex: 9000 }
    x.client.control(Uint8Array.of(255, ...new TextEncoder().encode(JSON.stringify(signal))))
    await vi.advanceTimersByTimeAsync(16000)
  }
  expect(x.events).toHaveLength(3)
  x.host.start()
  x.events.at(-1)!.provider?.(999)
  expect(x.host.diagnostics()?.hostProvider).toBe('Twilio')
  x.host.stop(false)
})

it('backs off after a public attempt without a synchronized retry burst', async () => {
  vi.useFakeTimers()
  const x = pair(false, true, { fullIce: true, publicStun: () => true, autoRetry: () => true })
  await x.connect()
  x.client.stop()
  await vi.advanceTimersByTimeAsync(17999)
  expect(x.relay).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(2001)
  expect(x.relay).toHaveLength(1)
  x.host.stop(false)
  x.client.stop(false)
})
