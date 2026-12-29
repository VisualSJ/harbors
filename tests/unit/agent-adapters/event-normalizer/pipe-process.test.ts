import { expect, it, vi } from 'vitest'
import { ok, type IHostedProcess, type IProcessHostClient } from '@harbor/contracts'
import { wrapHostedPipeProcess } from '../../../../agent-adapters/event-normalizer/index.js'

it.each([true, false])('checks the exact process after a missing exit event (match=%s)', async matches => {
  vi.useFakeTimers()
  try {
    const detach = vi.fn(async () => {})
    const info = { sessionId: 's', pid: 45, startedAtMs: 123, running: true }
    const proc = wrapHostedPipeProcess({
      sessionId: 's', info, detach, onData: vi.fn(), onExit: vi.fn(),
      kill: async () => ok(undefined), endStdin: async () => ok(undefined)
    } as unknown as IHostedProcess, {
      list: async () => ok([{ ...info, running: false, startedAtMs: matches ? 123 : 456,
        exit: { exitCode: 1, signal: null } }])
    } as unknown as IProcessHostClient)
    const closed = vi.fn()
    proc.onClose(closed)
    const result = proc.terminate()
    const verified = matches ? expect(result).resolves.toBeUndefined() : expect(result).rejects.toThrow('unconfirmed')
    await vi.advanceTimersByTimeAsync(4001)
    await verified
    expect(detach).toHaveBeenCalledTimes(matches ? 1 : 0)
    expect(closed).toHaveBeenCalledTimes(matches ? 1 : 0)
  } finally {
    vi.useRealTimers()
  }
})

it('escalates even if closing stdin and sending SIGTERM never resolve', async () => {
  vi.useFakeTimers()
  try {
    const stalled = () => new Promise<never>(() => {})
    const kill = vi.fn(stalled)
    const proc = wrapHostedPipeProcess({
      info: { pid: 42 }, onData: vi.fn(), onExit: vi.fn(), kill, endStdin: stalled
    } as unknown as IHostedProcess)
    const result = expect(proc.terminate()).rejects.toThrow('exit unconfirmed')
    await vi.advanceTimersByTimeAsync(4001)
    expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']])
    await result
  } finally {
    vi.useRealTimers()
  }
})

it('does not escalate a delayed kill against a replacement process', async () => {
  vi.useFakeTimers()
  try {
    const info = { pid: 42, startedAtMs: 10 }
    const kill = vi.fn(async () => ok(undefined))
    const proc = wrapHostedPipeProcess({
      info, onData: vi.fn(), onExit: vi.fn(), kill, endStdin: async () => ok(undefined)
    } as unknown as IHostedProcess)
    const result = expect(proc.terminate()).rejects.toThrow('exit unconfirmed')
    info.startedAtMs++
    await vi.advanceTimersByTimeAsync(4001)
    await result
    expect(kill.mock.calls).toEqual([['SIGTERM']])
  } finally {
    vi.useRealTimers()
  }
})
