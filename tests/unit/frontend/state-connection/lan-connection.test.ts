import { RPC_METHOD, type LanAccess, type Result } from '@harbor/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DIAL_DEFERRED, type ConnectionSnapshot, type lanAccess } from '../../../../frontend/protocol-client/index.js'
import { watchLanAccess, type PairingState } from '../../../../frontend/state-connection/internal/lan-connection.js'

function fixture(saved = false) {
  vi.useFakeTimers()
  let snapshot: ConnectionSnapshot = {
    state: 'disconnected', serverInfo: null, error: null, wsUrl: 'wss://host/ws'
  }
  let notify: ((next: ConnectionSnapshot) => void) | undefined
  const setConnection = (state: ConnectionSnapshot['state'], revoked = false, lanStopped = false, relayQuota = false) => {
    snapshot = { ...snapshot, state, revoked, lanStopped, relayQuota }
    notify?.(snapshot)
  }
  const client = {
    call: vi.fn<() => Promise<Result<never>>>().mockResolvedValue({ ok: true, value: undefined as never }),
    getConnectionSnapshot: () => snapshot,
    onConnectionState: (cb: (next: ConnectionSnapshot) => void) => {
      notify = cb
      cb(snapshot)
      return () => { notify = undefined }
    },
    connect: vi.fn(async () => {
      setConnection('connected')
      return { ok: true as const, value: snapshot }
    }),
    disconnect: vi.fn(() => setConnection('disconnected'))
  }
  const access = vi.fn<typeof lanAccess>().mockResolvedValue({ state: 'unpaired' })
  const clear = vi.fn()
  const update = vi.fn<(state: PairingState) => void>()
  const session = watchLanAccess(client, access, update, clear, saved ? () => true : undefined)
  return { access, client, clear, update, setConnection, session }
}

afterEach(() => vi.useRealTimers())

describe('LAN pairing and reconnect', () => {
  it('cancels pending retries when an authorized relay closes on its traffic limit', async () => {
    const { access, session, clear, update, setConnection, client } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    setConnection('disconnected')
    setConnection('disconnected', false, false, true)
    await vi.advanceTimersByTimeAsync(60000)
    expect(access).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true, relayQuota: true }))
    expect(clear).not.toHaveBeenCalled()
    session.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.connect).toHaveBeenCalledTimes(2)
    session.dispose()
  })

  it('pauses only for relay traffic exhaustion and keeps the saved target for manual retry', async () => {
    const { access, session, clear, update } = fixture(true)
    access.mockRejectedValueOnce(new Error('Hub connection closed (1008): Traffic rate quota exceeded'))
    access.mockRejectedValueOnce(new Error('Hub connection closed (1008): Relay traffic quota exceeded'))
    await vi.advanceTimersByTimeAsync(60000)
    expect(access).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true, relayQuota: true }))
    expect(clear).not.toHaveBeenCalled()
    access.mockResolvedValueOnce({ state: 'authorized' })
    session.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(access).toHaveBeenCalledTimes(3)
    session.dispose()
  })

  it.each(['denied', 'expired'] as const)('waits for approval, then allows a new request after %s', async state => {
    const { access, client, session, update } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    expect(access.mock.calls).toEqual([['status']])
    access.mockResolvedValueOnce({ state: 'pending', code: '123456' })
    access.mockResolvedValueOnce({ state })
    session.request(' Phone ')
    session.request('Duplicate')
    await vi.advanceTimersByTimeAsync(1500)
    expect(access.mock.calls).toEqual([['status'], ['request', 'Phone'], ['status']])
    expect(update).toHaveBeenLastCalledWith({ access: { state }, ended: false })
    expect(client.connect).not.toHaveBeenCalled()

    access.mockResolvedValueOnce({ state: 'pending' })
    access.mockResolvedValueOnce({ state: 'authorized' })
    session.request('Phone')
    await vi.advanceTimersByTimeAsync(1500)
    expect(client.connect).toHaveBeenCalledTimes(1)
    session.dispose()
  })

  it('only retries status after a lost response, reusing the grant if it arrived', async () => {
    const { access, client, session } = fixture()
    await vi.advanceTimersByTimeAsync(0)
    access.mockRejectedValueOnce(new Error('offline'))
    access.mockResolvedValueOnce({ state: 'authorized' })
    session.request('Phone')
    await vi.advanceTimersByTimeAsync(500)
    expect(access.mock.calls).toEqual([['status'], ['request', 'Phone'], ['status']])
    expect(client.connect).toHaveBeenCalledTimes(1)
    session.dispose()
  })

  it('keeps the mounted workbench offline and verifies access again before reconnecting', async () => {
    const { access, client, clear, session, update, setConnection } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    setConnection('disconnected')
    access.mockRejectedValueOnce(new Error('offline'))
    await vi.advanceTimersByTimeAsync(500)
    expect(client.connect).toHaveBeenCalledTimes(1)
    expect(clear).not.toHaveBeenCalled()
    expect(update).toHaveBeenLastCalledWith({ access: { state: 'authorized' }, failed: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.connect).toHaveBeenCalledTimes(2)

    setConnection('disconnected')
    access.mockResolvedValue({ state: 'unpaired' })
    session.resume()
    await vi.advanceTimersByTimeAsync(5000)
    expect(update).toHaveBeenLastCalledWith({ access: { state: 'unpaired' }, ended: true })
    expect(clear).toHaveBeenCalledTimes(1)
    expect(client.connect).toHaveBeenCalledTimes(2)
    session.dispose()
  })

  it('clears the workbench and stops retries when the computer closes the listener', async () => {
    const { access, client, session, clear, update, setConnection } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    setConnection('disconnected', false, true)
    session.resume()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(update).toHaveBeenLastCalledWith({ stopped: true })
    expect(clear).toHaveBeenCalledOnce()
    expect(client.connect).toHaveBeenCalledOnce()
    expect(access).toHaveBeenCalledOnce()
    session.dispose()
  })

  it('locks immediately on revocation and ignores an earlier authorization response', async () => {
    const { access, client, clear, update, session, setConnection } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    let release!: (status: LanAccess) => void
    access.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    session.resume()
    setConnection('disconnected', true)
    expect(clear).toHaveBeenCalledTimes(1)
    release({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(client.connect).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenLastCalledWith({ access: { state: 'unpaired' }, ended: true })
    session.dispose()
  })

  it('identifies expiry even if the browser removed the pairing cookie before polling', async () => {
    const { access, session, update } = fixture()
    access.mockResolvedValueOnce({ state: 'pending' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(update).toHaveBeenLastCalledWith({ access: { state: 'expired' }, ended: false })
    session.dispose()
  })

  it('checks the current socket on resume and reconnects only if it is stale', async () => {
    const { access, session, client } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    session.resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.call).toHaveBeenCalledWith(RPC_METHOD.WORKSPACE_LIST, undefined, 5000)
    expect(client.disconnect).not.toHaveBeenCalled()
    client.call.mockResolvedValueOnce({ ok: false, error: { code: 'TIMEOUT', message: 'offline' } })
    session.resume()
    await vi.advanceTimersByTimeAsync(500)
    expect(client.disconnect).toHaveBeenCalledTimes(1)
    expect(client.connect).toHaveBeenCalledTimes(2)
    session.dispose()
  })

  it('does not poll or connect after disposal', async () => {
    const { access, client, session } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    session.resume()
    session.dispose()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(access).toHaveBeenCalledTimes(1)
    expect(client.connect).not.toHaveBeenCalled()
  })
})

it('does not duplicate an in-flight connection and closes it on timeout', async () => {
  const { access, client, setConnection, session } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  setConnection('connecting')
  session.resume()
  await vi.advanceTimersByTimeAsync(19_999)
  expect(client.connect).toHaveBeenCalledOnce()
  expect(client.disconnect).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(client.disconnect).toHaveBeenCalledOnce()
  session.dispose()
})

it('ignores a rejected access check after disposal', async () => {
  const { access, session, update } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  access.mockRejectedValueOnce(Error('stale'))
  session.resume()
  session.dispose()
  await vi.advanceTimersByTimeAsync(500)
  expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ failed: true }))
})

it('uses lightweight client.probe on resume when available and only disconnects if probe fails', async () => {
  const { access, client, session } = fixture()
  const probe = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  ;(client as typeof client & { probe?: typeof probe }).probe = probe
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  session.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(probe).toHaveBeenCalledWith(5000)
  expect(client.call).not.toHaveBeenCalled()
  expect(client.disconnect).not.toHaveBeenCalled()

  probe.mockResolvedValueOnce(false)
  session.resume()
  await vi.advanceTimersByTimeAsync(500)
  expect(client.disconnect).toHaveBeenCalledTimes(1)
  expect(client.connect).toHaveBeenCalledTimes(2)
  session.dispose()
})

it('reports protocol version mismatch errors and tolerates non-Error rejections', async () => {
  const { access, session, update } = fixture()
  await vi.advanceTimersByTimeAsync(0)
  access.mockRejectedValueOnce('Unsupported protocolVersion 99; expected 1')
  session.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({
      failed: true,
      versionMismatch: true,
      error: 'Unsupported protocolVersion 99; expected 1'
    })
  )

  access.mockRejectedValueOnce({ code: 'TRANSIENT' })
  session.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ failed: true }))
  session.dispose()
})

it.each([{ hostOffline: true }, { authFailed: true, ambiguousAdmission: true }])(
  'retains the mounted workbench and retries only status after %o', async flags => {
    const { access, client, clear, session, setConnection, update } = fixture()
    access.mockResolvedValue({ state: 'authorized' })
    await vi.advanceTimersByTimeAsync(0)
    setConnection('host_offline')
    access.mockResolvedValueOnce({ state: 'unpaired', ...flags })
    await vi.advanceTimersByTimeAsync(20_499)
    expect(access).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(update).toHaveBeenLastCalledWith({ access: { state: 'authorized' }, failed: true })
    expect(clear).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(client.connect).toHaveBeenCalledTimes(2)
    expect(access.mock.calls).toEqual([['status'], ['status'], ['status']])
    session.dispose()
  }
)

it('manual resume skips the offline wait and coalesces concurrent clicks', async () => {
  const { access, client, session, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  setConnection('host_offline')
  session.resume()
  session.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(client.connect).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(access).toHaveBeenCalledTimes(2)
  expect(client.disconnect).not.toHaveBeenCalled()
  session.dispose()
})

it.each([
  [true, true, 2],
  [false, true, 1],
  [true, false, 1]
] as const)('saved=%s ambiguous=%s performs %i checks', async (saved, ambiguousAdmission, count) => {
  const { access, client, session } = fixture(saved)
  access.mockResolvedValueOnce({ state: 'unpaired', authFailed: true, ambiguousAdmission })
    .mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(access).toHaveBeenCalledTimes(count)
  expect(client.connect).toHaveBeenCalledTimes(count - 1)
  session.dispose()
})

it.each(['network', 'Access status unavailable (403)'])('bounds status retries: %s', async message => {
  const { access, session } = fixture()
  access.mockRejectedValue(Error(message))
  await vi.advanceTimersByTimeAsync(600000)
  const expected = message === 'network' ? 6 : 1
  expect(access).toHaveBeenCalledTimes(expected)
  await vi.advanceTimersByTimeAsync(1800000)
  expect(access).toHaveBeenCalledTimes(expected)
  session.resume()
  session.resume()
  await vi.advanceTimersByTimeAsync(0)
  expect(access).toHaveBeenCalledTimes(expected + 1)
  session.dispose()
})

it('merges wake storms, suspends hidden checks, and keeps paused grants inert', async () => {
  const { session, access, update } = fixture(true)
  const page = { hidden: true }
  vi.stubGlobal('document', page)
  try {
    access.mockResolvedValue({ state: 'unpaired', ambiguousAdmission: true })
    await vi.advanceTimersByTimeAsync(600000)
    expect(access).not.toHaveBeenCalled()
    page.hidden = false
    for (let i = 0; i < 10; i++) session.wake()
    expect(access).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(600000)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }))
    session.wake()
    await vi.advanceTimersByTimeAsync(1800000)
    expect(access).toHaveBeenCalledTimes(6)
    session.resume()
    expect(access).toHaveBeenCalledTimes(7)
  } finally { session.dispose(); vi.unstubAllGlobals() }
})

it('never starts an access check at the deadline, including late timers', async () => {
  const { session, access, update } = fixture()
  access.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(Error('offline')), 8000)))
  await vi.advanceTimersByTimeAsync(600000)
  expect(access).toHaveBeenCalledTimes(6)
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }))
  session.dispose()
})

it('does not let a disconnect or wake undo a terminal protocol error', async () => {
  const { session, access, client, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  Object.assign(client.getConnectionSnapshot(), { versionMismatch: true })
  setConnection('error')
  Object.assign(client.getConnectionSnapshot(), { versionMismatch: false })
  setConnection('disconnected')
  session.wake()
  await vi.advanceTimersByTimeAsync(600000)
  expect(access).toHaveBeenCalledOnce()
  session.dispose()
})

it('checks the wall clock again when a scheduled retry runs late', async () => {
  const { session, access, update } = fixture()
  access.mockRejectedValue(Error('offline'))
  await vi.advanceTimersByTimeAsync(0)
  vi.setSystemTime(Date.now() + 60001)
  await vi.advanceTimersByTimeAsync(500)
  expect(access).toHaveBeenCalledOnce()
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }))
  session.dispose()
})

it('ignores a late approval after an authentication failure or hidden transition', async () => {
  const { session, access, client, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  session.wake()
  Object.assign(client.getConnectionSnapshot(), { authFailed: true })
  setConnection('error')
  await vi.advanceTimersByTimeAsync(60000)
  expect(client.connect).toHaveBeenCalledOnce()
  session.dispose()
  const next = fixture()
  next.access.mockResolvedValue({ state: 'authorized' })
  next.session.wake()
  vi.stubGlobal('document', { hidden: true })
  await vi.advanceTimersByTimeAsync(1)
  vi.unstubAllGlobals()
  expect(next.client.connect).not.toHaveBeenCalled()
  next.session.dispose()
})

it.each(['Target host stopped LAN/Hub access', 'Hub connection closed (4002): incompatible'])(
  'does not keep dialing a terminal Hub response: %s', async message => {
    const { session, access, update } = fixture(true)
    access.mockRejectedValue(Error(message))
    await vi.advanceTimersByTimeAsync(600000)
    session.wake()
    expect(access).toHaveBeenCalledOnce()
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining(
      message.startsWith('Target') ? { stopped: true } : { versionMismatch: true }
    ))
    session.dispose()
  }
)

it('keeps five failed short connections in the same incident and resets only after stability', async () => {
  const { session, access, client, update, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(100)
    setConnection('disconnected')
    await vi.advanceTimersByTimeAsync(500 * 2 ** i)
  }
  setConnection('disconnected')
  await vi.advanceTimersByTimeAsync(600000)
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ paused: true }))
  expect(client.connect).toHaveBeenCalledTimes(6)
  session.resume()
  await vi.advanceTimersByTimeAsync(3000)
  setConnection('disconnected')
  await vi.advanceTimersByTimeAsync(500)
  expect(client.connect).toHaveBeenCalledTimes(8)
  session.dispose()
})

it('cannot wake a previous target or apply its result after switching hosts', async () => {
  const old = fixture(true)
  let resolve!: (value: LanAccess) => void
  old.access.mockReturnValue(new Promise(done => { resolve = done }))
  await vi.advanceTimersByTimeAsync(0)
  old.session.dispose()
  const active = fixture(true)
  active.access.mockResolvedValue({ state: 'authorized' })
  resolve({ state: 'authorized' })
  old.session.wake()
  await vi.advanceTimersByTimeAsync(600000)
  expect(old.access).toHaveBeenCalledOnce()
  expect(old.client.connect).not.toHaveBeenCalled()
  expect(old.update).not.toHaveBeenCalled()
  expect(active.client.connect).toHaveBeenCalledOnce()
  active.session.dispose()
})

it('rejects queued status and transport timeouts belonging to a previous controller', async () => {
  const x = fixture()
  x.access.mockResolvedValue({ state: 'authorized' })
  const timers = vi.spyOn(globalThis, 'setTimeout')
  try {
    await vi.advanceTimersByTimeAsync(0)
    x.setConnection('disconnected')
    const old = timers.mock.lastCall![0] as () => void
    x.session.resume()
    await vi.advanceTimersByTimeAsync(0)
    old()
    expect(x.access).toHaveBeenCalledTimes(2)
    x.setConnection('connecting')
    const stale = timers.mock.lastCall![0] as () => void
    x.setConnection('connected')
    stale()
    expect(x.client.disconnect).not.toHaveBeenCalled()
    x.session.dispose()
    stale()
    expect(x.client.disconnect).toHaveBeenCalledOnce()
  } finally { timers.mockRestore() }
})

it('coalesces ten completed wake checks without delaying backoff or manual recovery', async () => {
  const { session, access, update } = fixture(true)
  access.mockResolvedValue({ state: 'unpaired', ambiguousAdmission: true })
  await vi.advanceTimersByTimeAsync(0)
  for (let n = 0; n < 10; n++) {
    session.wake()
    await vi.advanceTimersByTimeAsync(25)
  }
  expect(access).toHaveBeenCalledTimes(2)
  expect(update.mock.lastCall?.[0].paused).toBeFalsy()
  await vi.advanceTimersByTimeAsync(749)
  expect(access).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(access).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(60000)
  expect(access).toHaveBeenCalledTimes(6)
  expect(update.mock.lastCall?.[0].paused).toBe(true)
  session.sleep()
  session.wake()
  await vi.advanceTimersByTimeAsync(1800000)
  expect(access).toHaveBeenCalledTimes(6)
  session.resume()
  expect(access).toHaveBeenCalledTimes(7)
  await vi.advanceTimersByTimeAsync(25)
  session.resume()
  session.wake()
  await vi.advanceTimersByTimeAsync(25)
  expect(access.mock.calls).toEqual(Array(7).fill(['status']))
  session.dispose()
})

it('starts a fresh wake after actual sleep even inside the cooldown and drops old owners', async () => {
  const { session, access } = fixture(true)
  access.mockResolvedValue({ state: 'unpaired', hostOffline: true })
  const doc = { hidden: false }
  vi.stubGlobal('document', doc)
  try {
    session.wake()
    await vi.advanceTimersByTimeAsync(25)
    doc.hidden = true
    session.wake()
    await vi.advanceTimersByTimeAsync(500)
    expect(access).toHaveBeenCalledOnce()
    doc.hidden = false
    session.wake()
    expect(access).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(25)
    session.sleep()
    session.wake()
    expect(access).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(25)
    session.dispose()
    session.sleep()
    session.wake()
    await vi.advanceTimersByTimeAsync(60000)
    expect(access).toHaveBeenCalledTimes(3)
  } finally {
    vi.unstubAllGlobals()
    session.dispose()
  }
})

it('coalesces a second manual click even when the first recovered before the next turn', async () => {
  const { session, access, client } = fixture(true)
  access.mockResolvedValue({ state: 'unpaired', hostOffline: true })
  await vi.advanceTimersByTimeAsync(60000)
  access.mockClear().mockResolvedValue({ state: 'authorized' })
  session.resume()
  await vi.advanceTimersByTimeAsync(25)
  session.resume()
  await vi.advanceTimersByTimeAsync(25)
  expect(client.connect).toHaveBeenCalledOnce()
  expect(access).toHaveBeenCalledOnce()
  session.dispose()
})

it('probes a fifth successful reconnect without spending another attempt before stability', async () => {
  const { access, client, session, setConnection, update } = fixture(true)
  for (let i = 0; i < 5; i++) access.mockResolvedValueOnce({ state: 'unpaired', ambiguousAdmission: true })
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(15500)
  expect(client.connect).toHaveBeenCalledOnce()
  session.sleep()
  await vi.advanceTimersByTimeAsync(1900)
  session.wake()
  await vi.advanceTimersByTimeAsync(1100)
  expect(client.call).toHaveBeenCalledOnce()
  expect(update.mock.lastCall?.[0].paused).toBeFalsy()
  access.mockClear().mockResolvedValue({ state: 'unpaired', hostOffline: true })
  setConnection('disconnected')
  await vi.advanceTimersByTimeAsync(1800000)
  expect(access).toHaveBeenCalledTimes(5)
  session.dispose()
})

it('stops before dialing when the grant arrives at second 61', async () => {
  const { access, client, session, update } = fixture()
  access.mockRejectedValueOnce(Error('offline')).mockImplementationOnce(() =>
    new Promise(resolve => setTimeout(() => resolve({ state: 'authorized' }), 2000)))
  await vi.advanceTimersByTimeAsync(0)
  vi.setSystemTime(Date.now() + 59000)
  session.wake()
  await vi.advanceTimersByTimeAsync(2000)
  expect(client.connect).not.toHaveBeenCalled()
  expect(update.mock.lastCall?.[0].paused).toBe(true)
  session.dispose()
})

it.each([false, true])('limits status failures on a live socket and resets only after recovery (%s)', async recovered => {
  const { session, client, setConnection, access, update } = fixture()
  const unavailable = Error('Access status unavailable (503)')
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(3100)
  access.mockClear().mockRejectedValueOnce(unavailable)
  if (!recovered) access.mockRejectedValue(unavailable)
  session.wake()
  await vi.advanceTimersByTimeAsync(65000)
  expect(client.call).toHaveBeenCalledTimes(recovered ? 1 : 0)
  expect(access).toHaveBeenCalledTimes(recovered ? 2 : 6)
  if (recovered) {
    access.mockClear().mockRejectedValue(unavailable)
    setConnection('disconnected')
  }
  await vi.advanceTimersByTimeAsync(1800000)
  expect(access).toHaveBeenCalledTimes(recovered ? 5 : 6)
  expect(update.mock.lastCall?.[0].paused).toBe(true)
  access.mockResolvedValue({ state: 'authorized' })
  session.resume()
  await vi.advanceTimersByTimeAsync(4000)
  expect(update.mock.lastCall?.[0].paused).toBeFalsy()
  session.dispose()
})

it('debounces manual compatibility retries without a previous incident', async () => {
  const { session, access } = fixture()
  access.mockRejectedValue(Error('Hub connection closed (4002)'))
  await vi.advanceTimersByTimeAsync(0)
  session.resume()
  await vi.advanceTimersByTimeAsync(275)
  session.resume()
  await vi.advanceTimersByTimeAsync(1000)
  expect(access).toHaveBeenCalledTimes(2)
  session.resume()
  expect(access).toHaveBeenCalledTimes(3)
  session.dispose()
})

it('does not spend a retry when identity preparation outlasts foreground access', async () => {
  const { session, access } = fixture()
  access.mockRejectedValueOnce(Error('offline')).mockRejectedValueOnce(DIAL_DEFERRED)
    .mockRejectedValue(Error('offline'))
  await vi.advanceTimersByTimeAsync(500)
  expect(access).toHaveBeenCalledTimes(2)
  session.wake()
  await vi.advanceTimersByTimeAsync(60000)
  expect(access).toHaveBeenCalledTimes(7)
  session.dispose()
})

it('ignores a probe that settles after the watcher loses ownership', async () => {
  const { session, client, access, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(0)
  client.call.mockImplementationOnce(async () => {
    setConnection('connected')
    return { ok: false, error: { code: 'TIMEOUT', message: 'late' } }
  })
  session.wake()
  await vi.advanceTimersByTimeAsync(0)
  expect(client.call).toHaveBeenCalledOnce()
  expect(client.disconnect).not.toHaveBeenCalled()
  session.dispose()
})

it.each(['healthy', 'drop', 'failure', 'deadline', 'revoke'])('lets the final access check settle before pausing (%s)', async mode => {
  const { client, access, session, update, setConnection } = fixture()
  access.mockResolvedValue({ state: 'authorized' })
  await vi.advanceTimersByTimeAsync(3100)
  access.mockClear()
  for (let i = 0; i < 5; i++) access.mockRejectedValueOnce(Error('503'))
  access.mockImplementationOnce(() => new Promise((resolve, reject) => setTimeout(() =>
    mode === 'failure' ? reject(Error('503')) : resolve({ state: 'authorized' }), mode === 'deadline' ? 45000 : 140)))
  session.wake()
  await vi.advanceTimersByTimeAsync(15500)
  expect(access).toHaveBeenCalledTimes(6)
  if (mode !== 'healthy') setConnection('disconnected', mode === 'revoke')
  expect(update.mock.calls.some(([s]) => s.paused)).toBe(false)
  await vi.advanceTimersByTimeAsync(50000)
  const stopped = mode === 'failure' || mode === 'deadline'
  expect(!!update.mock.lastCall?.[0].paused).toBe(stopped)
  expect(client.connect).toHaveBeenCalledTimes(mode === 'drop' ? 2 : 1)
  access.mockClear().mockRejectedValue(Error('503'))
  setConnection('disconnected')
  session.wake()
  await vi.advanceTimersByTimeAsync(1800000)
  expect(access).toHaveBeenCalledTimes(stopped || mode === 'revoke' ? 0 : 5)
  if (stopped) {
    access.mockResolvedValue({ state: 'authorized' })
    session.resume()
    await vi.advanceTimersByTimeAsync(1)
    expect(client.connect).toHaveBeenCalledTimes(2)
  }
  session.dispose()
})
