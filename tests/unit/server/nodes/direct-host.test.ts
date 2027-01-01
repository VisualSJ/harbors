import { afterEach, expect, it, vi } from 'vitest'
import { DIRECT_STUN, PUBLIC_STUN, type DirectPipe } from '@harbor/contracts'
import { createHostPeer, hostDirect } from '../../../../server/nodes/internal/direct-host.js'
import { listenLocal } from '../../../../server/nodes/internal/direct-mdns.js'

function eventSource<T>() {
  let next: (value: T) => void
  return {
    subscribe(fn: (value: T) => void) {
      next = fn
    },
    capture: () => next,
    emit(value: T) {
      next(value)
    }
  }
}

const dc = {
  stateChanged: eventSource<string>(),
  onMessage: eventSource<Buffer | string>(),
  send: vi.fn(),
  bufferedAmount: 120
}
const selected = vi.fn()
const pc = {
  iceTransports: [{ getSelectedCandidatePair: selected }],
  connectionStateChange: eventSource<string>(),
  createDataChannel: vi.fn(() => dc),
  createOffer: vi.fn(async () => ({ type: 'offer', sdp: 'host' })),
  setLocalDescription: vi.fn(),
  localDescription: { sdp: 'host' },
  setRemoteDescription: vi.fn(),
  close: vi.fn(async () => {})
}
const built = vi.fn()
vi.mock('werift', () => ({
  RTCPeerConnection: class {
    constructor(config: unknown) {
      built(config)
      return pc
    }
  },
  debug: { disable: vi.fn() }
}))
vi.mock('../../../../server/nodes/internal/direct-mdns.js', () => ({ listenLocal: vi.fn() }))

function listener() {
  return {
    current: vi.fn(() => true),
    open: vi.fn<(p: DirectPipe) => void>(),
    failed: vi.fn(),
    message: vi.fn()
  }
}
afterEach(() => {
  vi.useRealTimers()
  pc.localDescription.sdp = 'host'
  vi.clearAllMocks()
})

it('allocates no peer after cancellation and configures only the negotiated ICE service', async () => {
  await expect(hostDirect({ ...listener(), current: () => false })).rejects.toThrow('cancelled')
  expect(built).not.toHaveBeenCalled()
  for (const [fullIce, port, urls] of [
    [false, undefined, undefined],
    [true, undefined, DIRECT_STUN],
    [true, 3479, 'stun:127.0.0.1:3479']
  ] as const) {
    const events = listener()
    const peer = await createHostPeer({ ...events, fullIce }, port)
    expect(built).toHaveBeenLastCalledWith(
      expect.objectContaining({
        iceLite: !fullIce,
        iceUseDefaultStunServer: false,
        iceUseTcp: false,
        iceUseLinkLocalAddress: false,
        iceServers: urls ? [{ urls }] : []
      })
    )
    expect(await peer.describe()).toBe('host')
    if (!fullIce) {
      dc.stateChanged.emit('open')
      expect(events.open.mock.calls[0]![0].isLan?.()).toBe(false)
      expect(selected).toHaveBeenCalledOnce()
      selected.mockReturnValueOnce({
        local: { address: '240e:1::2', port: 4321, type: 'host' }, remote: { address: '240e:1::3' }
      })
      expect(events.open.mock.calls[0]![0].network?.()).toEqual({ family: 6, scope: 'unknown' })
    }
    await peer.accept('answer')
    expect(pc.setRemoteDescription).toHaveBeenLastCalledWith({ type: 'answer', sdp: 'answer' })
    peer.close()
  }
  expect(listenLocal).not.toHaveBeenCalled()
  expect(pc.close).toHaveBeenCalledTimes(3)
})

it('closes the LAN listener when the channel opens and forwards binary messages only', async () => {
  const events = listener()
  const close = vi.fn()
  const matchesPair = vi.fn(() => true)
  vi.mocked(listenLocal).mockReturnValueOnce({ candidate: 'a=candidate:local', close, matchesPair, sawQuery: () => true })
  const peer = await hostDirect({ ...events, localName: 'temporary.local' })
  expect(await peer.describe()).toBe('host\r\na=candidate:local\r\n')
  expect(peer.sawLocalQuery?.()).toBe(true)
  expect(listenLocal).toHaveBeenCalledWith('host', 'temporary.local', events.current)
  expect(pc.createDataChannel).toHaveBeenCalledWith('harbors', { negotiated: true, ordered: true, id: 0 })
  pc.connectionStateChange.emit('connected')
  dc.stateChanged.emit('connecting')
  expect(events.open).not.toHaveBeenCalled()
  dc.stateChanged.emit('open')
  expect(close).toHaveBeenCalledOnce()
  const pipe = events.open.mock.calls[0]![0]
  expect(pipe.buffered()).toBe(120)
  expect(pipe.isLan?.()).toBe(false)
  selected.mockImplementationOnce(() => { throw Error('ICE stats unavailable') })
  expect(pipe.isLan?.()).toBe(false)
  selected.mockReturnValueOnce({ local: { address: '192.168.42.9', port: 56789 }, remote: { address: '192.168.42.21' } })
  expect(pipe.isLan?.()).toBe(true)
  expect(matchesPair).toHaveBeenCalledWith('192.168.42.9', 56789, '192.168.42.21')
  pipe.send(Uint8Array.of(42))
  expect(dc.send).toHaveBeenCalledWith(Buffer.of(42))
  dc.onMessage.emit(Buffer.of(7))
  expect(events.message).toHaveBeenCalledWith(Buffer.of(7))
  expect(events.failed).not.toHaveBeenCalled()
  dc.onMessage.emit('text')
  expect(events.message).toHaveBeenCalledOnce()
  dc.stateChanged.emit('closing')
  pc.connectionStateChange.emit('disconnected')
  expect(events.failed).toHaveBeenCalledTimes(3)
  pc.close.mockRejectedValueOnce(Error('already closed'))
  peer.close()
  expect(pc.close).toHaveBeenCalledOnce()
})

it('falls back to public candidates when the listener is unavailable or consent was withdrawn', async () => {
  const events = listener()
  vi.mocked(listenLocal).mockImplementationOnce(() => {
    throw Error('unavailable')
  })
  const peer = await hostDirect({ ...events, localName: 'temporary.local' })
  expect(await peer.describe()).toBe('host')
  events.current.mockReturnValue(false)
  expect(await peer.describe()).toBe('host')
  expect(listenLocal).toHaveBeenCalledOnce()
  peer.close()
})

function description(ip: string) {
  return [
    'a=ice-ufrag:abcd',
    'a=ice-pwd:abcdefghijklmnopqrstuv',
    'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'),
    'a=setup:actpass',
    'a=candidate:1 1 udp 42 ' + ip + ' 5000 typ srflx',
    'a=candidate:2 1 udp 42 240e:1::2 5001 typ host',
    ''
  ].join('\r\n')
}

it('waits for shutdown before switching and ignores retired werift events', async () => {
  const events = { ...listener(), fullIce: true, publicStun: true, provider: vi.fn() }
  const peer = await hostDirect(events)
  let finish!: () => void
  pc.close.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  pc.localDescription.sdp = description('192.168.0.1')
  const result = peer.describe()
  const oldFailure = pc.connectionStateChange.capture()
  const oldMessage = dc.onMessage.capture()
  await vi.waitFor(() => expect(pc.close).toHaveBeenCalledOnce())
  expect(built).toHaveBeenCalledOnce()
  pc.localDescription.sdp = description('8.8.8.8')
  finish()
  expect(await result).toBe(pc.localDescription.sdp)
  expect(built.mock.calls.map(([config]) => config.iceServers)).toEqual(PUBLIC_STUN.slice(0, 2).map(urls => [{ urls }]))
  expect(events.provider.mock.calls).toEqual([[0], [1]])
  oldFailure('closed')
  oldMessage(Buffer.of(1))
  expect(events.failed).not.toHaveBeenCalled()
  expect(events.message).not.toHaveBeenCalled()
  await peer.accept('answer')
  events.current.mockReturnValue(false)
  dc.onMessage.emit(Buffer.of(2))
  expect(events.message).toHaveBeenCalledWith(Buffer.of(2))
  peer.close()
})

it('bounds stalled offers and keeps IPv6 and mDNS only on the final peer', async () => {
  vi.useFakeTimers()
  const events = { ...listener(), fullIce: true, publicStun: true, localName: 'temporary.local', provider: vi.fn() }
  const peer = await hostDirect(events)
  pc.localDescription.sdp = description('10.0.0.1')
  const pending = new Promise<void>(() => {})
  pc.setLocalDescription.mockReturnValueOnce(pending).mockReturnValueOnce(pending).mockReturnValueOnce(pending)
  const result = peer.describe()
  await vi.advanceTimersByTimeAsync(4499)
  expect(pc.close).toHaveBeenCalledTimes(2)
  expect(listenLocal).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toContain('240e:1::2')
  expect(listenLocal).toHaveBeenCalledOnce()
  expect(events.provider.mock.calls).toEqual([[0], [1], [2]])
  peer.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('never starts another host provider after cancellation', async () => {
  const events = { ...listener(), publicStun: true, provider: vi.fn() }
  const lite = await hostDirect(events)
  expect(built).toHaveBeenCalledWith(expect.objectContaining({ iceServers: [] }))
  lite.close()
  const peer = await hostDirect({ ...events, fullIce: true })
  const result = peer.describe()
  peer.close()
  await expect(result).rejects.toThrow()
  expect(events.provider.mock.calls).toEqual([[0]])
  expect(pc.setLocalDescription).not.toHaveBeenCalled()
})

it('never advances past a stalled werift shutdown and releases the deadline on cancellation', async () => {
  vi.useFakeTimers()
  for (const cancel of [true, false]) {
    const events = { ...listener(), fullIce: true, publicStun: true, provider: vi.fn() }
    const peer = await hostDirect(events)
    pc.close.mockReturnValueOnce(new Promise<void>(() => {}))
    pc.setLocalDescription.mockRejectedValueOnce(Error('gather failed'))
    const result = expect(peer.describe()).rejects.toThrow('shutdown')
    await vi.advanceTimersByTimeAsync(0)
    if (cancel) peer.close()
    else await vi.advanceTimersByTimeAsync(4500)
    await result
    expect(events.provider.mock.calls).toEqual([[0]])
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('uses loopback for every redirected provider and rejects stale answers and duplicate starts', async () => {
  const events = { ...listener(), fullIce: true, publicStun: true }
  const peer = await createHostPeer(events, 12345)
  expect(peer.sawLocalQuery?.()).toBe(false)
  await expect(peer.accept('early')).rejects.toThrow('No active')
  pc.localDescription.sdp = description('8.8.8.8')
  await peer.describe()
  expect(built.mock.calls[0]![0].iceServers).toEqual([{ urls: 'stun:127.0.0.1:12345' }])
  expect(peer.sawLocalQuery?.()).toBe(false)
  await expect(peer.describe()).rejects.toThrow('already started')
  pc.connectionStateChange.emit('failed')
  expect(events.failed).toHaveBeenCalledOnce()
  peer.close()
})

it('fails closed on missing SDP and when authorization changes before provider creation', async () => {
  pc.localDescription.sdp = ''
  const local = await hostDirect(listener())
  await expect(local.describe()).rejects.toThrow('Missing local offer')
  local.close()
  const events = { ...listener(), fullIce: true, publicStun: true }
  const peer = await hostDirect(events)
  await expect(peer.describe()).rejects.toThrow('interrupted')
  expect(built).toHaveBeenCalledTimes(4)
  peer.close()
  const revoked = await hostDirect({ ...events, provider: () => events.current.mockReturnValue(false) })
  await expect(revoked.describe()).rejects.toThrow('cancelled')
  expect(built).toHaveBeenCalledTimes(4)
  revoked.close()
})
