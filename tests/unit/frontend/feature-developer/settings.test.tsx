// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ok } from '@harbor/contracts'
import { DeveloperTools } from '../../../../frontend/feature-developer/index.js'

it('aborts a hidden settings read, ignores late results and only resumes for the visible page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const inspect = vi.fn(() => ({ plugins: [], panels: [] }))
  const empty = { cursor: 0, dropped: 0, hasMore: false, records: [] }
  const read = vi.fn(async (_after: number, _signal: AbortSignal) => {
    await new Promise(resolve => setTimeout(resolve, 100))
    return ok({ ...empty, runtime: { connections: 1, sessions: 1, subscriptions: 0 } })
  })
  const render = (visible: boolean) => act(() => root.render(
    <DeveloperTools connectionKey="boot" visible={visible} runtime inspect={inspect}
      readClient={() => empty} readServer={read} />
  ))
  try {
    render(true)
    render(false)
    expect(read.mock.calls[0]![1].aborted).toBe(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(inspect).not.toHaveBeenCalled()
    render(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(110) })
    expect(inspect).toHaveBeenCalledOnce()
    render(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    el.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
