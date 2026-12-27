import { afterEach, expect, it, vi } from 'vitest'
import {
  createDirectPath,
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
function pair(mdns = false, roam = false) {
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
    const i = events.push(e) - 1
    return { describe: async () => (i % 2 === 0 ? offer : answer), accept: vi.fn(async () => {}), close: vi.fn() }
  })
  channels.forEach((channel, i) =>
    paths.push(
      createDirectPath({
        channel,
        host: i === 0,
        mdns: () => mdns,
        roam: () => roam,
        maxBytes: 4194304,
        factory,
        allowed: () => enabled,
        fatal: () => {
          throw Error('fatal')
        },
        receive: (p) => receive(i, p),
        relay: (p) => {
          relay.push(p)
          return true
        }
      })
    )
  )
  const host = paths[0]!,
    client = paths[1]!
  async function connect() {
    host.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(receive(1, relay.shift()!)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(receive(0, relay.shift()!)).toBe(true)
    for (const e of events) e.open({ send: (b) => chunks.push(b), buffered: () => 0 })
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
  const lines = ['10.0.0.4', 'fd00::7', '100.64.0.1', 'fe80::aa', '2606:4700::21f:ff:fe21:33', '8.8.4.4']
    .map(ip => candidate(ip).replace('typ host', 'typ srflx raddr 192.168.1.4 rport 4000 network-id 9'))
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
  for (const e of x.events) e.open({ send: b => x.chunks.push(b), buffered: () => 0 })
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
