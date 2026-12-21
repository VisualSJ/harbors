// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi, onTestFinished } from 'vitest'
import { startReleases, ReleaseSettings } from '../../../../frontend/plugin-runtime/index.js'

it('distinguishes a legacy host, disabled, enabled and offline and shows the toggle only for negotiated business status', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const local = document.createElement('meta')
  local.name = 'harbor-local'
  document.head.appendChild(local)
  sessionStorage.setItem('harbor.local', 'synthetic')
  const row = { id: 'task', revision: 'builtin', rollback: false }
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  onTestFinished(() => {
    act(() => root.unmount())
    local.remove()
    sessionStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  await act(async () => root.render(<ReleaseSettings/>))
  const reply = (enabled?: boolean) => fetch.mockResolvedValueOnce({
    ok: true, json: async () => [{ ...row, business: enabled === undefined ? undefined :
      { version: 1, generation: 'g', enabled, execution: null } }]
  })
  reply()
  await act(async () => { startReleases({}) })
  expect(document.body.textContent).toMatch(/旧宿主|Legacy host/)
  expect(document.querySelectorAll('button')).toHaveLength(2)
  for (const enabled of [false, true]) {
    reply(enabled)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(document.body.textContent).toMatch(enabled ? /已启用|Enabled/ : /已停用|Disabled/)
    expect(document.querySelectorAll('button')).toHaveLength(3)
  }
  fetch.mockRejectedValueOnce(Error('unreachable'))
  await act(async () => vi.advanceTimersByTimeAsync(3000))
  expect(document.body.textContent).toMatch(/离线|offline/)
  expect(document.body.textContent).not.toMatch(/已启用|Enabled/)
  for (const [url, options] of fetch.mock.calls) {
    expect(url).toBe('/api/plugins')
    expect(options.method).toBe('GET')
  }
})

it('sends versioned controls only to the selected host without fetching its code', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn())
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const revision = '76ae0937-f84c-4eb6-93d1-e5782c614fed'
  const manage = vi.fn().mockResolvedValue([{ id: 'bot', revision, rollback: true,
    backend: { version: '1.2.3', hash: 'abc' } }])
  try {
    await act(async () => root.render(<ReleaseSettings manage={manage} host="studio" />))
    expect(container.textContent).toContain('1.2.3')
    for (const [index, action] of ['restart', 'rollback'].entries()) {
      await act(async () => container.querySelectorAll('button')[index + 1]!.click())
      expect(manage).toHaveBeenCalledWith('studio', { action, id: 'bot', revision })
    }
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
