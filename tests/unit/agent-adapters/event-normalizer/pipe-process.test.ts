import { expect, it, vi } from 'vitest'
import { ok, type IHostedProcess, type IProcessHostClient } from '@harbor/contracts'
import { wrapHostedPipeProcess } from '../../../../agent-adapters/event-normalizer/index.js'

it.each([true, false])('checks the exact process after a missing exit event (match=%s)', async matches => {
  vi.useFakeTimers()
  try {
    const info = { sessionId: 's', pid: 45, startedAtMs: 123, running: true }
    const proc = wrapHostedPipeProcess({
      sessionId: 's', info, onData: vi.fn(), onExit: vi.fn(),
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
    expect(closed).toHaveBeenCalledTimes(matches ? 1 : 0)
  } finally {
    vi.useRealTimers()
  }
})
