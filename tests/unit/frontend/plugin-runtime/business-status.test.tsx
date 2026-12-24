// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi, onTestFinished } from 'vitest'
import type { PluginStatus } from '@harbor/contracts'
import { WorkbenchPluginActionsContext } from '../../../../frontend/plugin-api/index.js'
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
  await act(async () => root.render(<ReleaseSettings />))
  const reply = (enabled?: boolean) =>
    fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          ...row,
          business:
            enabled === undefined
              ? undefined
              : { version: 1, generation: 'g', enabled, execution: null }
        }
      ]
    })
  reply()
  await act(async () => {
    startReleases({})
  })
  expect(document.body.textContent).toMatch(/旧宿主|Legacy host/)
  expect(document.querySelectorAll('button')).toHaveLength(2)
  // Uses standard .hb-pref-row rather than sticky .hb-pref-actions inside mapped rows
  expect(document.querySelector('.hb-pref-row')).not.toBeNull()
  expect(document.querySelector('.hb-pref-actions')).toBeNull()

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

it('sends versioned controls only to the selected host without fetching its code, reports busy status, and renders session module debug toggles', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn())
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const revision = '76ae0937-f84c-4eb6-93d1-e5782c614fed'
  let resolveRestart!: (rows: PluginStatus[]) => void
  const manage = vi.fn().mockImplementation(async (_host: string, params: Record<string, unknown>) => {
    if (params.action === 'restart') {
      return new Promise<PluginStatus[]>((resolve) => {
        resolveRestart = resolve
      })
    }
    return [{ id: 'bot', revision, rollback: true, backend: { version: '1.2.3', hash: 'abc' } }]
  })
  const statusSpy = vi.fn()
  const toggleChat = vi.fn()

  try {
    await act(async () =>
      root.render(
        <WorkbenchPluginActionsContext.Provider
          value={{
            actions: [{ id: 'harbor.chat', label: 'Disable Agent Chat', onSelect: toggleChat }],
            disabled: false
          }}
        >
          <ReleaseSettings manage={manage} host="studio" status={statusSpy} />
        </WorkbenchPluginActionsContext.Provider>
      )
    )
    expect(container.textContent).toContain('1.2.3')
    expect(container.querySelector('.hb-pref-actions')).toBeNull()
    expect(container.querySelector('[data-testid="session-module-toggles"]')).not.toBeNull()

    // Trigger restart -> reports status(false, true) while busy
    act(() => container.querySelectorAll('button')[1]!.click())
    expect(manage).toHaveBeenCalledWith('studio', { action: 'restart', id: 'bot', revision })
    expect(statusSpy).toHaveBeenLastCalledWith(false, true)

    await act(async () => {
      resolveRestart([{ id: 'bot', revision, rollback: true, backend: { version: '1.2.3', hash: 'abc' } }])
      await Promise.resolve()
    })
    expect(statusSpy).toHaveBeenLastCalledWith(false, false)

    // Rollback
    await act(async () => container.querySelectorAll('button')[2]!.click())
    expect(manage).toHaveBeenCalledWith('studio', { action: 'rollback', id: 'bot', revision })

    // Session-level frontend module debug toggle
    const debugBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="session-module-toggles"] button'
    )!
    act(() => debugBtn.click())
    expect(toggleChat).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

it('pauses /api/plugins polling while disconnected or hidden and immediately fetches once upon recovering connected state', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const local = document.createElement('meta')
  local.name = 'harbor-local'
  document.head.appendChild(local)
  sessionStorage.setItem('harbor.local', 'synthetic')

  let state = 'disconnected'
  const listeners = new Set<(snap: { readonly state: string }) => void>()
  const emit = (next: string) => {
    state = next
    for (const l of [...listeners]) l({ state: next })
  }
  const connection = {
    getConnectionSnapshot: () => ({ state }),
    onConnectionState: (listener: (snap: { readonly state: string }) => void) => {
      listeners.add(listener)
      listener({ state })
      return () => {
        listeners.delete(listener)
      }
    }
  }

  const fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => [{ id: 'task', revision: 'builtin', rollback: false }]
  })
  vi.stubGlobal('fetch', fetch)

  onTestFinished(() => {
    // Replace active polling with an unattached connection and restore globals
    startReleases({}, { getConnectionSnapshot: () => ({ state: 'disconnected' }), onConnectionState: () => () => {} })
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    local.remove()
    sessionStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  await act(async () => {
    startReleases({}, connection)
  })
  // Disconnected initially -> zero fetches even after 6s
  expect(fetch).toHaveBeenCalledTimes(0)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6_000)
  })
  expect(fetch).toHaveBeenCalledTimes(0)

  // Recovering to 'connected' immediately fetches once without waiting 3s
  await act(async () => {
    emit('connected')
  })
  expect(fetch).toHaveBeenCalledTimes(1)

  // Hidden tab pauses periodic polling
  Object.defineProperty(document, 'hidden', { configurable: true, value: true })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6_000)
  })
  expect(fetch).toHaveBeenCalledTimes(1)

  // Disconnecting while visible pauses periodic polling, and reconnecting immediately fetches again
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  await act(async () => {
    emit('reconnecting')
    await vi.advanceTimersByTimeAsync(6_000)
  })
  expect(fetch).toHaveBeenCalledTimes(1)

  await act(async () => {
    emit('connected')
  })
  expect(fetch).toHaveBeenCalledTimes(2)
})
