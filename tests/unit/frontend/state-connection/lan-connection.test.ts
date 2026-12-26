import { RPC_METHOD, type LanAccess, type Result } from '@harbor/contracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionSnapshot, lanAccess } from '../../../../frontend/protocol-client/index.js'
import { watchLanAccess, type PairingState } from '../../../../frontend/state-connection/internal/lan-connection.js'

function fixture(saved = false) {
  vi.useFakeTimers()
  let snapshot: ConnectionSnapshot = {
    state: 'disconnected', serverInfo: null, error: null, wsUrl: 'wss://host/ws'
  }
  let notify: ((next: ConnectionSnapshot) => void) | undefined
  const setConnection = (state: ConnectionSnapshot['state'], revoked = false, lanStopped = false) => {
    snapshot = { ...snapshot, state, revoked, lanStopped }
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
