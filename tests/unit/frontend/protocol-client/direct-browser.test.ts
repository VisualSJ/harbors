import { afterEach, expect, it, vi } from 'vitest'
import { DIRECT_STUN, PUBLIC_STUN, type DirectPipe } from '@harbor/contracts'
import {
  browserDirect,
  supportsLocalIce,
  watchNetwork
} from '../../../../frontend/protocol-client/internal/direct-browser.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('gates native mDNS and coalesces Android link changes and iOS foreground events', () => {
  vi.useFakeTimers()
  const connection = Object.assign(new EventTarget(), { type: 'cellular' })
  const page = Object.assign(new EventTarget(), { hidden: false })
  const browser = { connection, userAgent: 'Android Chrome/159', onLine: true }
  vi.stubGlobal('navigator', browser)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', page)
  expect(supportsLocalIce()).toBe(true)
  browser.userAgent = 'iPhone CriOS/159 Safari'
  expect(supportsLocalIce()).toBe(false)
  const retry = vi.fn()
  const close = watchNetwork(retry)
  connection.type = 'wifi'
  connection.dispatchEvent(new Event('change'))
  window.dispatchEvent(new Event('online'))
  vi.advanceTimersByTime(1000)
  expect(retry).toHaveBeenCalledTimes(1)
  page.hidden = true
  page.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(13000)
  expect(retry).toHaveBeenCalledTimes(1)
  page.hidden = false
  page.dispatchEvent(new Event('visibilitychange'))
  vi.advanceTimersByTime(1000)
  expect(retry).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new Event('online'))
  close?.()
  vi.advanceTimersByTime(13000)
  expect(retry).toHaveBeenCalledTimes(2)
})

function browserPeer(fullIce = false, localName?: string, publicStun = false) {
  const config = vi.fn()
  const dc = {
    readyState: 'connecting',
    bufferedAmount: 15,
    send: vi.fn(),
    onopen: () => {},
    onmessage: (_e: { data: ArrayBuffer }) => {},
    onclose: () => {}
  }
  const pc = {
    connectionState: 'new',
    iceGatheringState: 'new',
    onconnectionstatechange: () => {},
    onicecandidate: null as null | ((e: { candidate: { type: string; address?: string } | null }) => void),
    onicegatheringstatechange: null as null | (() => void),
    createDataChannel: vi.fn(() => dc),
    addIceCandidate: vi.fn(async () => {}),
    setRemoteDescription: vi.fn(),
    setLocalDescription: vi.fn(),
    createAnswer: vi.fn(async () => ({ sdp: 'initial' })),
    localDescription: { sdp: 'complete' } as { sdp: string } | null,
    close: vi.fn()
  }
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      constructor(opts: unknown) {
        config(opts)
        return pc
      }
    }
  )
  const events = {
    fullIce,
    publicStun,
    provider: vi.fn(),
    localName,
    current: vi.fn(() => true),
    open: vi.fn<(p: DirectPipe) => void>(),
    message: vi.fn(),
    failed: vi.fn()
  }
  return { pc, dc, config, events, peer: browserDirect(events) }
}

it('keeps passive sessions free of STUN and carries ordered binary data and disconnects', async () => {
  const { pc, dc, config, events, peer } = browserPeer()
  const p = await peer
  expect(config).toHaveBeenCalledWith({ iceServers: [], iceCandidatePoolSize: 0 })
  expect(await p.describe('offer')).toBe('initial')
  expect(pc.createDataChannel).toHaveBeenCalledWith('harbors', { negotiated: true, ordered: true, id: 0 })
  dc.onopen()
  const pipe = events.open.mock.calls[0]![0]
  pipe.send(Uint8Array.of(1))
  expect(dc.send).toHaveBeenCalledWith(Uint8Array.of(1))
  expect(pipe.buffered()).toBe(15)
  dc.onmessage({ data: Uint8Array.of(2).buffer })
  expect(events.message).toHaveBeenCalledWith(Uint8Array.of(2))
  pc.onconnectionstatechange()
  expect(events.failed).not.toHaveBeenCalled()
  pc.connectionState = 'disconnected'
  pc.onconnectionstatechange()
  dc.onclose()
  expect(events.failed).toHaveBeenCalledTimes(2)
  await expect(p.accept('answer')).rejects.toThrow('Unexpected answer')
  p.close()
  expect(pc.close).toHaveBeenCalledOnce()
})

it('gathers Full ICE on the configured service with a bounded wait even when cancelled', async () => {
  vi.useFakeTimers()
  for (const event of ['complete', 'timeout', 'close', 'already']) {
    const { pc, config, peer } = browserPeer(true)
    const p = await peer
    expect(config).toHaveBeenCalledWith({ iceServers: [{ urls: DIRECT_STUN }], iceCandidatePoolSize: 0 })
    if (event === 'already') pc.iceGatheringState = 'complete'
    const sdp = p.describe('offer')
    await vi.advanceTimersByTimeAsync(0)
    if (event === 'complete') {
      pc.onicegatheringstatechange!()
      expect(vi.getTimerCount()).toBe(1)
      pc.iceGatheringState = 'complete'
      pc.onicegatheringstatechange!()
    } else if (event === 'timeout') {
      await vi.advanceTimersByTimeAsync(1500)
    } else if (event === 'close') {
      pc.localDescription = null
      p.close()
    }
    expect(await sdp).toBe(event === 'close' ? 'initial' : 'complete')
    expect(pc.onicegatheringstatechange).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    if (event !== 'close') p.close()
  }
})

it('prefers a negotiated local alias only after native support and cancels late candidates', async () => {
  vi.useFakeTimers()
  const alias = 'temporary.local'
  const local = 'a=candidate:5 1 udp 42 ' + alias + ' 5000 typ host'
  const fallback = 'a=candidate:1 1 udp 42 8.8.8.8 5000 typ host'
  for (const mode of ['fallback', 'connected', 'cancelled', 'no-alias', 'close']) {
    const { pc, dc, events, peer } = browserPeer(false, alias)
    const p = await peer
    const sdp = mode === 'no-alias' ? fallback : ['v=0', local, fallback, ''].join('\r\n')
    await p.describe(sdp)
    if (mode === 'no-alias') {
      expect(pc.onicecandidate).toBeNull()
      expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'offer', sdp })
      p.close()
      continue
    }
    expect(pc.setRemoteDescription).toHaveBeenCalledWith({ type: 'offer', sdp: 'v=0\r\n' })
    pc.onicecandidate!({ candidate: null })
    pc.onicecandidate!({ candidate: { type: 'host', address: '192.168.0.1' } })
    expect(pc.addIceCandidate).not.toHaveBeenCalled()
    if (mode === 'cancelled') events.current.mockReturnValue(false)
    if (mode === 'fallback') pc.addIceCandidate.mockRejectedValueOnce(Error('resolution failed'))
    pc.onicecandidate!({ candidate: { type: 'host', address: 'local-browser.local' } })
    expect(pc.onicecandidate).toBeNull()
    if (mode !== 'cancelled')
      expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: local.slice(2), sdpMid: '0' })
    if (mode === 'connected') dc.readyState = 'open'
    if (mode === 'close') p.close()
    await vi.advanceTimersByTimeAsync(1501)
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(mode === 'fallback' ? 2 : mode === 'cancelled' ? 0 : 1)
    if (mode === 'fallback')
      expect(pc.addIceCandidate).toHaveBeenLastCalledWith({ candidate: fallback.slice(2), sdpMid: '0' })
    if (mode !== 'close') p.close()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('does not renegotiate on identical links or when the page goes offline during debounce', () => {
  vi.useFakeTimers()
  const retry = vi.fn()
  vi.stubGlobal('window', undefined)
  expect(watchNetwork(retry)).toBeUndefined()
  const connection = Object.assign(new EventTarget(), { type: 'wifi' })
  const env = { connection, userAgent: 'Android Chrome/159', onLine: true }
  vi.stubGlobal('navigator', env)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }))
  const stop = watchNetwork(retry)
  connection.dispatchEvent(new Event('change'))
  expect(vi.getTimerCount()).toBe(0)
  window.dispatchEvent(new Event('pageshow'))
  env.onLine = false
  vi.advanceTimersByTime(900)
  expect(retry).not.toHaveBeenCalled()
  stop?.()
})

it('still tries a late native mDNS candidate after starting public checks', async () => {
  vi.useFakeTimers()
  const { pc, peer, dc } = browserPeer(false, 'temporary.local')
  const p = await peer
  await p.describe('v=0\r\na=candidate:5 1 udp 42 temporary.local 5000 typ host\r\na=candidate:1 1 udp 42 8.8.8.8 5000 typ host\r\n')
  await vi.advanceTimersByTimeAsync(1499)
  expect(pc.addIceCandidate).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(pc.addIceCandidate).toHaveBeenCalledTimes(1)
  dc.readyState = 'open'
  pc.onicecandidate!({ candidate: { type: 'host', address: 'browser.local' } })
  expect(pc.addIceCandidate).toHaveBeenCalledTimes(1)
  dc.readyState = 'connecting'
  pc.onicecandidate!({ candidate: { type: 'host', address: 'browser.local' } })
  expect(pc.addIceCandidate).toHaveBeenLastCalledWith({ candidate: 'candidate:5 1 udp 42 temporary.local 5000 typ host', sdpMid: '0' })
  p.close()
})

function description(ip: string) {
  return [
    'a=ice-ufrag:abcd',
    'a=ice-pwd:abcdefghijklmnopqrstuv',
    'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'),
    'a=setup:active',
    'a=candidate:1 1 udp 42 ' + ip + ' 5000 typ srflx',
    'a=candidate:2 1 udp 42 240e:1::2 5001 typ host',
    ''
  ].join('\r\n')
}

it('retires failed browser peers and stops on usable srflx', async () => {
  vi.useFakeTimers()
  const { pc, dc, events, config, peer } = browserPeer(true, undefined, true)
  const p = await peer
  const result = p.describe('offer')
  await vi.advanceTimersByTimeAsync(0)
  const staleClose = dc.onclose
  const staleOpen = dc.onopen
  pc.connectionState = 'failed'
  pc.onconnectionstatechange()
  await vi.advanceTimersByTimeAsync(0)
  expect(pc.close.mock.invocationCallOrder[0]).toBeLessThan(config.mock.invocationCallOrder[1]!)
  pc.localDescription = { sdp: description('8.8.8.8') }
  pc.iceGatheringState = 'complete'
  pc.onicegatheringstatechange!()
  expect(await result).toBe(pc.localDescription.sdp)
  expect(events.provider.mock.calls).toEqual([[0], [1]])
  staleClose()
  staleOpen()
  expect(events.failed).not.toHaveBeenCalled()
  expect(events.open).not.toHaveBeenCalled()
  events.current.mockReturnValue(false)
  dc.onopen()
  expect(events.open).toHaveBeenCalledOnce()
  p.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('gives each browser server 1500ms and retains the final IPv6 answer', async () => {
  vi.useFakeTimers()
  const { pc, config, peer } = browserPeer(true, undefined, true)
  const p = await peer
  pc.localDescription = { sdp: description('10.0.0.1') }
  const result = p.describe('offer')
  await vi.advanceTimersByTimeAsync(1499)
  expect(config).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(3001)
  expect(await result).toContain('240e:1::2')
  expect(config.mock.calls.map(([opts]) => opts.iceServers)).toEqual(PUBLIC_STUN.map(urls => [{ urls }]))
  expect(pc.close).toHaveBeenCalledTimes(2)
  p.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('requires Full ICE and stops browser fallback on close or consent withdrawal', async () => {
  vi.useFakeTimers()
  const lite = browserPeer(false, undefined, true)
  const passive = await lite.peer
  passive.close()
  expect(lite.config).toHaveBeenCalledWith({ iceServers: [], iceCandidatePoolSize: 0 })
  for (const close of [true, false]) {
    const { events, config, peer } = browserPeer(true, undefined, true)
    const p = await peer
    const result = expect(p.describe('offer')).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    if (close) p.close()
    else events.current.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(4500)
    await result
    expect(config).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('isolates retired native mDNS callbacks while keeping the final LAN fallback', async () => {
  vi.useFakeTimers()
  const { pc, peer } = browserPeer(true, 'temporary.local', true)
  const p = await peer
  const local = 'a=candidate:5 1 udp 42 temporary.local 5000 typ host'
  pc.localDescription = { sdp: description('192.168.1.1') }
  const result = p.describe('v=0\r\n' + local + '\r\n')
  const stale = pc.onicecandidate!
  pc.iceGatheringState = 'complete'
  await result
  const native = { candidate: { type: 'host', address: 'native.local' } }
  const current = pc.onicecandidate!
  stale(native)
  expect(pc.addIceCandidate).not.toHaveBeenCalled()
  current(native)
  expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: local.slice(2), sdpMid: '0' })
  p.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('stops on revocation after applying the offer or creating the answer, before starting STUN', async () => {
  for (const stage of ['offer', 'answer']) {
    const { pc, peer, events, config } = browserPeer(true, undefined, true)
    if (stage === 'offer') pc.setRemoteDescription.mockImplementationOnce(() => events.current.mockReturnValue(false))
    else pc.createAnswer.mockImplementationOnce(async () => {
      events.current.mockReturnValue(false)
      return { sdp: 'cancelled' }
    })
    const p = await peer
    await expect(p.describe('offer')).rejects.toThrow('cancelled')
    expect(pc.setLocalDescription).not.toHaveBeenCalled()
    expect(config).toHaveBeenCalledOnce()
    p.close()
  }
})
