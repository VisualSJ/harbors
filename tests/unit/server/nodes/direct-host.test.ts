import { afterEach, expect, it, vi } from 'vitest'
import { DIRECT_STUN, type DirectPipe } from '@harbor/contracts'
import { createHostPeer, hostDirect } from '../../../../server/nodes/internal/direct-host.js'
import { listenLocal } from '../../../../server/nodes/internal/direct-mdns.js'

function eventSource<T>() {
  let next: (value: T) => void
  return {
    subscribe(fn: (value: T) => void) {
      next = fn
    },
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
