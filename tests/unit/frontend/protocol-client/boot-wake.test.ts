// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { onWake } from '../../../../frontend/protocol-client/internal/retry.js'

it('does not consume a wake on an unavailable transport or leave listeners after disposal', async () => {
  vi.useFakeTimers()
  let connected = false
  const run = vi.fn()
  const stop = onWake(run, () => connected)
  const hint = () => window.dispatchEvent(new Event('online'))
  try {
    hint()
    expect(run).not.toHaveBeenCalled()
    connected = true
    hint()
    await vi.advanceTimersByTimeAsync(999)
    hint()
    expect(run).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    hint()
    expect(run).toHaveBeenCalledTimes(2)
    stop()
    await vi.advanceTimersByTimeAsync(1000)
    hint()
    expect(run).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    vi.useRealTimers()
  }
})
