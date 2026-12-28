// @vitest-environment happy-dom
import { afterEach, it, expect, vi } from 'vitest'
import { COMPAT_PROTOCOL_TAG, GATEWAY_WIRE_VERSION, HUB_CAPABILITIES, MAX_HUB_FRAME_BYTES } from '@harbor/contracts'
import { standbyRelay } from '../../../../frontend/protocol-client/internal/standby.js'

const common = { compatTag: COMPAT_PROTOCOL_TAG, protocolVersion: GATEWAY_WIRE_VERSION, maxFrameBytes: MAX_HUB_FRAME_BYTES }
const challenge = { ...common, type: 'hub.challenge', nonce: 'a'.repeat(64), capabilities: HUB_CAPABILITIES }
const welcome = { ...common, type: 'hub.welcome', wireVersion: GATEWAY_WIRE_VERSION,
  effectiveCapabilities: HUB_CAPABILITIES, role: 'client', actorId: 'device' }

class Socket {
  close = vi.fn()
  send = vi.fn()
  onmessage!: (event: { data: string }) => Promise<void>
  onclose!: () => void
  receive(msg: object) { return this.onmessage({ data: JSON.stringify(msg) }) }
}

function fixture() {
  vi.useFakeTimers()
  const sockets: Socket[] = []
  const dial = vi.fn(function () {
    const s = new Socket()
    sockets.push(s)
    return s
  })
  vi.stubGlobal('WebSocket', dial)
  const sign = vi.fn(async (_input: string) => 'proof')
  const hooks = { current: vi.fn(() => true), healthy: vi.fn(() => true), adopt: vi.fn(), timeout: vi.fn(), fail: vi.fn() }
  const link = standbyRelay({ deviceId: 'device', signer: { sign, publicKey: 'fixture' },
    hubWsUrl: 'wss://fixture.invalid/ws', maxFrameBytes: MAX_HUB_FRAME_BYTES, targetNodeId: 'host' }, hooks)
  return { link, hooks, sockets, sign, dial }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('admits only the original target and waits for independent route verification', async () => {
  const { link, sockets, hooks, sign } = fixture()
  link.repair()
  link.repair()
  await vi.advanceTimersByTimeAsync(1500)
  link.repair()
  expect(sockets).toHaveLength(1)
  const s = sockets[0]!
  await s.receive({ ...challenge, maxFrameBytes: undefined })
  expect(sign).toHaveBeenCalledWith('harbor-hub-client-v1:' + challenge.nonce + ':device:host')
  expect(JSON.parse(s.send.mock.calls[0]![0])).toMatchObject({ type: 'hub.auth_client', targetNodeId: 'host' })
  expect(s.send).toHaveBeenCalledOnce()
  await s.receive(welcome)
  expect(hooks.adopt).toHaveBeenCalledWith(s)
  link.verified()
  await vi.advanceTimersByTimeAsync(11000)
  expect(hooks.timeout).not.toHaveBeenCalled()
  link.repair()
  await vi.advanceTimersByTimeAsync(1500)
  await sockets[1]!.receive(challenge)
  await sockets[1]!.receive(welcome)
  await vi.advanceTimersByTimeAsync(10000)
  expect(hooks.timeout).toHaveBeenCalledOnce()
  link.cancel()
})

it('cancels stale signers, merges wake events and stops the dial when RTC expires', async () => {
  const { link, sockets, hooks, sign, dial } = fixture()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  link.repair()
  await vi.advanceTimersByTimeAsync(1500)
  link.repair()
  expect(dial).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(3000)
  const s = sockets[0]!
  const late = s.receive(challenge)
  link.cancel()
  await late
  s.onclose()
  await s.receive(welcome)
  expect(s.send).not.toHaveBeenCalled()
  expect(sign).toHaveBeenCalledOnce()
  hooks.current.mockReturnValueOnce(false)
  link.repair()
  expect(vi.getTimerCount()).toBe(0)
  dial.mockImplementationOnce(() => { throw Error('offline') })
  link.repair()
  await vi.advanceTimersByTimeAsync(6000)
  hooks.healthy.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(12000)
  expect(hooks.fail).toHaveBeenCalledOnce()
  expect(hooks.adopt).not.toHaveBeenCalled()
})

it('rejects incorrect or stalled handshakes and caps the delay', async () => {
  const { link, sockets, hooks } = fixture()
  link.repair()
  const cases = [
    [welcome], [{ ...challenge, nonce: 'bad' }], [{ ...challenge, protocolVersion: -1 }],
    [{ ...challenge, capabilities: [] }], [{ ...challenge, capabilities: ['binary-relay-v1'] }],
    [{ ...challenge, maxFrameBytes: 65536 }], [challenge, challenge],
    [challenge, { ...welcome, actorId: 'other' }], [challenge, welcome]
  ]
  for (const [i, messages] of cases.entries()) {
    await vi.advanceTimersByTimeAsync(Math.min(1500 * 2 ** i, 30000))
    const s = sockets[i]!
    if (i === cases.length - 1) hooks.healthy.mockReturnValue(false)
    for (const msg of messages) await s.receive(msg)
    expect(s.close).toHaveBeenCalledOnce()
  }
  hooks.healthy.mockReturnValue(true)
  await vi.advanceTimersByTimeAsync(40000)
  expect(sockets.at(-1)!.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(30000)
  await sockets.at(-1)!.onmessage({ data: 'invalid' })
  await vi.advanceTimersByTimeAsync(30000)
  const signing = sockets.at(-1)!.receive(challenge)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await signing
  expect(sockets.at(-1)!.send).not.toHaveBeenCalled()
  expect(hooks.adopt).not.toHaveBeenCalled()
  link.cancel()
  expect(vi.getTimerCount()).toBe(0)
})

it('never redials or terminates a replacement session on a retired timer', async () => {
  const { link, sockets, hooks } = fixture()
  link.repair()
  hooks.current.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(1500)
  expect(sockets).toHaveLength(0)
  hooks.current.mockReturnValue(true)
  link.repair()
  await vi.advanceTimersByTimeAsync(3000)
  await sockets[0]!.receive(challenge)
  await sockets[0]!.receive(welcome)
  hooks.current.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(10000)
  expect(hooks.timeout).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})
