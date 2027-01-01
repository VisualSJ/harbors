import { it, expect, vi, afterEach } from 'vitest'
import {
  officialBrowserOrigin,
  COMPAT_PROTOCOL_TAG,
  COMPAT_PROTOCOL_VERSION as v,
  FRAME_KIND as K,
  encodeFrame
} from '@harbor/contracts'
import {
  frame,
  session,
  authenticate,
  capability
} from '../../../../frontend/protocol-client/internal/boot-channel.js'
import type { SocketLike } from '../../../../frontend/protocol-client/internal/hub-e2ee.js'
const { access, resolve } = vi.hoisted(() => ({ access: vi.fn(), resolve: vi.fn() }))
vi.mock('../../../../frontend/protocol-client/internal/hub-e2ee.js', () => ({
  hubBrowserAccess: access,
  resolveHubEndpointConfig: resolve,
  createHubE2eeSocket: () => ({})
}))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it('binds origin endpoint and fresh random pairing label', async () => {
  const id = 'a'.repeat(64),
    url = new URL(officialBrowserOrigin(id)),
    onPair = vi.fn()
  vi.stubGlobal('location', new URL('https://invalid.test'))
  await expect(authenticate(onPair)).rejects.toThrow('target')
  vi.stubGlobal('location', url)
  resolve.mockReturnValue({ targetNodeId: id, hubWsUrl: 'bad' })
  await expect(authenticate(onPair)).rejects.toThrow('target')
  resolve.mockReturnValue({ targetNodeId: id, hubWsUrl: 'wss://' + url.host + '/ws', mode: 'pair' })
  location.hash = '#pair=fixture'
  vi.useFakeTimers()
  access
    .mockResolvedValueOnce({ state: 'pending', code: '42' })
    .mockResolvedValueOnce({ state: 'pending', code: '42' })
    .mockResolvedValueOnce({ state: 'authorized' })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  vi.stubGlobal('document', doc)
  vi.stubGlobal('window', new EventTarget())
  const result = authenticate(onPair)
  doc.hidden = true
  await vi.advanceTimersByTimeAsync(8000)
  expect(access).toHaveBeenCalledOnce()
  doc.hidden = false
  doc.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(800)
  expect(access.mock.calls.map(([action]) => action)).toEqual(['request', 'status', 'status'])
  expect(await result).toMatchObject({ id })
  expect(onPair).toHaveBeenCalledWith('42')
  expect(access).toHaveBeenCalledWith('request', expect.stringMatching(/^Browser-[a-f0-9]{8}$/))
  location.hash = ''
  access.mockResolvedValueOnce({ state: 'authorized' })
  await authenticate(onPair)
  expect(access).toHaveBeenLastCalledWith('status', expect.any(String))
  resolve.mockReturnValue({ ...resolve(), mode: 'status' })
  access.mockResolvedValueOnce({ state: 'unpaired', ambiguousAdmission: true, authFailed: true })
  await expect(authenticate(onPair)).rejects.toThrow('admission')
  for (const state of ['expired', 'denied', 'unpaired']) {
    access.mockResolvedValueOnce({ state, revoked: state === 'unpaired', hostOffline: true })
    await expect(authenticate(onPair)).rejects.toThrow('access')
  }
  for (const hostOffline of [true, false]) {
    access.mockResolvedValueOnce({ state: 'unpaired', hostOffline })
    await expect(authenticate(onPair)).rejects.toThrow(hostOffline ? 'offline' : 'access')
  }
})
function setup() {
  const s: SocketLike = {
    readyState: 1,
    authenticatedDeviceId: 'me',
    negotiated: { wireVersion: v, maxFrameBytes: 4194304, capabilities: [capability] },
    onmessage: null,
    onopen: null,
    onclose: null,
    onerror: null,
    send: vi.fn(),
    close: vi.fn()
  }
  const end = vi.fn()
  return { s, end, ch: session(s, end) }
}
it('rejects wrong identity and validates opening handshake', async () => {
  for (const deviceId of ['foreign', 'me']) {
    const { s, ch } = setup()
    s.readyState = 0
    const p = ch.hello()
    s.onopen!()
    await Promise.resolve()
    s.onmessage!({
      data: frame(K.CTRL_RPC_RES, {
        id: 'boot-1',
        result: {
          deviceId,
          clientKind: 'remote',
          authenticated: true,
          compatTag: COMPAT_PROTOCOL_TAG,
          protocolVersion: v,
          wireVersion: v,
          maxFrameBytes: 4194304,
          capabilities: [capability]
        }
      }).buffer
    })
    if (deviceId === 'me') expect((await p).deviceId).toBe('me')
    else await expect(p).rejects.toThrow('access')
  }
})
it('isolates snapshots from live traffic and ignores late replies', async () => {
  const { s, ch, end } = setup(),
    receive = vi.fn()
  ch.attach(receive)
  const on = (data: Uint8Array) => s.onmessage!({ data })
  on(new Uint8Array(2))
  const p = ch.approvals('s')
  expect(() => ch.attach(receive)).toThrow()
  await expect(ch.resource({})).rejects.toThrow('session')
  on(frame(K.CTRL_RPC_REQ, {}))
  on(frame(K.CTRL_RPC_RES, { id: 'child' }))
  on(frame(K.CTRL_RPC_RES, { id: 'boot-1', result: 42 }))
  expect(await p).toBe(42)
  expect(receive).toHaveBeenCalledTimes(3)
  const late = ch.approvals('s')
  s.onclose!({ code: 4003, reason: '' })
  await expect(late).rejects.toThrow('transfer')
  ch.close()
  on(frame(K.CTRL_RPC_RES, { id: 'boot-2' }))
  expect(end).toHaveBeenCalledExactlyOnceWith(4003)
  expect(receive).toHaveBeenCalledTimes(3)
})
it('fails closed on malformed wire data, failed send and timeouts', async () => {
  const bad = encodeFrame(K.CTRL_RPC_RES, new Uint8Array([1]))
  if (!bad.ok) throw Error()
  for (const data of [bad.value, new Uint8Array(6).fill(255)]) {
    const { s, ch, end } = setup()
    const p = ch.resource({})
    s.onmessage!({ data })
    await expect(p).rejects.toThrow('transfer')
    expect(end).toHaveBeenCalled()
  }
  const { s, ch } = setup()
  s.onmessage!({ data: frame(K.CTRL_RPC_RES, {}) })
  s.send = () => {
    throw Error()
  }
  await expect(ch.resource({})).rejects.toThrow('transfer')
  expect(() => frame(K.CTRL_RPC_REQ, 'x'.repeat(16777217))).toThrow()
  vi.useFakeTimers()
  s.send = vi.fn()
  const timeout = expect(ch.resource({})).rejects.toThrow('transfer')
  vi.advanceTimersByTime(15000)
  await timeout
  s.readyState = 0
  const offline = expect(ch.hello()).rejects.toThrow('offline')
  vi.advanceTimersByTime(12000)
  await offline
})

it('reports interrupted approval and never resubmits the pairing', async () => {
  vi.useFakeTimers()
  const id = 'a'.repeat(64)
  const url = new URL(officialBrowserOrigin(id))
  vi.stubGlobal('location', url)
  resolve.mockReturnValue({ targetNodeId: id, hubWsUrl: 'wss://' + url.host + '/ws', mode: 'pair' })
  access.mockClear().mockResolvedValueOnce({ state: 'pending' }).mockResolvedValueOnce({ state: 'expired' })
  const pending = expect(authenticate(vi.fn(), Date.now() + 5000)).rejects.toThrow('interrupted')
  await vi.advanceTimersByTimeAsync(800)
  await pending
  expect(access.mock.calls.map(([action]) => action)).toEqual(['status', 'status'])
})

it.each(['', null, 'x'.repeat(129)])('separates malformed boot ID %# from other handshake failures', async bootId => {
  for (const override of [{}, { authenticated: false }, { deviceId: 'other' }, { wireVersion: 99 }, { capabilities: [] }]) {
    const { s, ch } = setup()
    const hello = ch.hello()
    const result = { deviceId: 'me', authenticated: true, clientKind: 'remote', capabilities: [capability],
      maxFrameBytes: 4194304, protocolVersion: v, wireVersion: v, compatTag: COMPAT_PROTOCOL_TAG, bootId, ...override }
    s.onmessage!({ data: frame(K.CTRL_RPC_RES, { id: 'boot-1', result }).buffer })
    if (Object.keys(override).length) await expect(hello).rejects.toThrow('access')
    else expect((await hello).bootId).toBe(bootId)
  }
})

it('fetches the approval snapshot from the selected peer and fails closed on a nested error', async () => {
  const { s, ch } = setup()
  ch.attach(vi.fn())
  const nodeId = 'c'.repeat(64)
  const pending = ch.approvals('s', nodeId)
  expect(s.send).toHaveBeenCalledWith(frame(K.CTRL_RPC_REQ, {
    id: 'boot-1', method: 'node.call',
    params: { nodeId, input: { op: 'workbench', method: 'agent.subscribe', params: { sessionId: 's', paged: true, limit: 1 } } }
  }))
  s.onmessage!({ data: frame(K.CTRL_RPC_RES, { id: 'boot-1', result: { result: { sessionId: 's' } } }) })
  expect(await pending).toEqual({ sessionId: 's' })
  const denied = ch.approvals('s', nodeId)
  s.onmessage!({ data: frame(K.CTRL_RPC_RES, { id: 'boot-2', result: { error: {} } }) })
  await expect(denied).rejects.toThrow('approval')
})
