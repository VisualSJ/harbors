// @vitest-environment happy-dom
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { publishLocalHostModules } from '../../../../frontend/app-shell/internal/HostModulesPage.js'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, hostKey, ok, RPC_METHOD } from '@harbor/contracts'
import { AppShell, type ShellPlugin } from '../../../../frontend/app-shell/index.js'
import { RemoteReconnectContext } from '../../../../frontend/state-connection/index.js'
import { WorkspaceEmptyState, ShellBanners } from '../../../../frontend/app-shell/internal/ShellChrome.js'
import { DeveloperTools } from '../../../../frontend/feature-developer/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore, useAgentUsage, useSessionQueue } from '../../../../frontend/state-agents/index.js'
import { useTaskList } from '../../../../frontend/state-tasks/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

import { LOCAL_BOT, LOCAL_WS, LOCAL_SESSION, BOOT_1, BOOT_2, setupShellFixture } from './shell-fixture.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  useAgentsStore.getState().reset()
  useBotsStore.getState().reset()
  useTerminalsStore.getState().reset()
  useWorkspacesStore.getState().reset()
  document.body.replaceChildren()
  localStorage.clear()
  sessionStorage.clear()
})

describe('AppShell seamless reconnect', () => {
  it('keeps main interactive, preserves mounted PluginPage and activePage, delays weak reconnect pill by 2.0s without resetting on intermediate state changes, and resets only on daemon bootId change', async () => {
    const { emitSnapshot, connectSpy } = setupShellFixture()

    let pageMountCount = 0
    const mockPlugin: ShellPlugin = {
      id: 'harbor.mock-page',
      label: 'nav.tasks',
      panels: [],
      page: {
        Entry: ({ active, onSelect }) => (
          <button type="button" data-testid="mock-page-entry" aria-current={active ? 'page' : undefined} onClick={onSelect}>
            MockPage
          </button>
        ),
        View: () => {
          const [draft, setDraft] = useState('')
          useEffect(() => {
            pageMountCount += 1
          }, [])
          return (
            <div data-testid="mock-page-view">
              <input
                data-testid="mock-page-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
            </div>
          )
        }
      }
    }

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      act(() => {
        root.render(<AppShell plugins={[mockPlugin]} />)
      })

      // 1. Initial connection to BOOT_1
      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      // Open the plugin page and type local state
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="mock-page-entry"]')?.click()
      })
      expect(pageMountCount).toBe(1)
      const main = container.querySelector('main.hb-main')!
      expect(main.hasAttribute('inert')).toBe(false)
      expect(container.querySelector('[data-testid="mock-page-view"]')).not.toBeNull()

      // 2. Transient disconnect on the SAME daemon
      act(() => {
        emitSnapshot({
          state: 'disconnected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: null
        })
      })

      // Immediately after disconnect: main is NOT inert, plugin page stays mounted & visible, NO reconnect notice yet (< 2.0s)
      expect(main.hasAttribute('inert')).toBe(false)
      expect(pageMountCount).toBe(1)
      expect(container.querySelector('.hb-page-frame')?.hasAttribute('hidden')).toBe(false)
      expect(container.querySelector('[data-testid="reconnect-notice"]')).toBeNull()

      // Intermediate reconnecting/error transitions before 2.0s must NOT reset the 2.0s timer
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200)
      })
      act(() => {
        emitSnapshot({
          state: 'error',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: 'Unable to connect',
          serverInfo: null
        })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(799)
      })
      expect(container.querySelector('[data-testid="reconnect-notice"]')).toBeNull()

      // At 2000ms: non-intrusive weak reconnect pill appears with stable warning pulse dot
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      const pill = container.querySelector('[data-testid="reconnect-notice"]')!
      expect(pill).not.toBeNull()
      expect(pill.querySelector('.hb-status-dot--warning.hb-status-dot--pulse')).not.toBeNull()

      // 3. Reconnect to the SAME daemon (same BOOT_1)
      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      // Notice disappears, PluginPage was NEVER unmounted/remounted (mount count still 1), activePage still open
      expect(container.querySelector('[data-testid="reconnect-notice"]')).toBeNull()
      expect(pageMountCount).toBe(1)
      expect(container.querySelector('.hb-page-frame')?.hasAttribute('hidden')).toBe(false)

      // 4. Direct-mode foreground visibilitychange triggers immediate connect when disconnected
      connectSpy.mockClear()
      act(() => {
        emitSnapshot({
          state: 'disconnected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: null
        })
      })
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(connectSpy).toHaveBeenCalledTimes(1)

      // 5. Connecting to a DIFFERENT daemon (BOOT_2) resets and remounts plugin pages cleanly
      window.history.replaceState(null, '', '/')
      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_2 }
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(container.querySelector('.hb-page-frame')?.hasAttribute('hidden')).toBe(true)
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="mock-page-entry"]')?.click()
      })
      expect(pageMountCount).toBe(2)
    } finally {
      act(() => root.unmount())
    }
  })

  it('preserves selected remote host workspace, remote host bot, and remote sessions during local store refresh', async () => {
    setupShellFixture()
    const peerId = 'a'.repeat(64)
    const remoteWsId = hostKey(peerId, 'ws-remote')
    const remoteBotId = hostKey(peerId, 'bot-remote')
    const remoteSessionId = hostKey(peerId, 'sess-remote')

    useWorkspacesStore.setState({ activeWorkspaceId: remoteWsId })
    useBotsStore.setState({ activeBotId: remoteBotId })
    useTerminalsStore.setState({
      sessions: [
        LOCAL_SESSION,
        {
          ...LOCAL_SESSION,
          sessionId: remoteSessionId,
          workspaceId: remoteWsId,
          title: 'Remote Session'
        }
      ]
    })

    expect(await useWorkspacesStore.getState().loadWorkspaces()).toBe(true)
    expect(useWorkspacesStore.getState().activeWorkspaceId).toBe(remoteWsId)

    expect(await useBotsStore.getState().loadBots()).toBe(true)
    expect(useBotsStore.getState().activeBotId).toBe(remoteBotId)

    expect(await useTerminalsStore.getState().loadSessions()).toBe(true)
    expect(useTerminalsStore.getState().sessions.map((s) => s.sessionId)).toEqual([
      'sess-local',
      remoteSessionId
    ])
  })

  it('defers a late task mount and selection changes until connected', async () => {
    const { emitSnapshot } = setupShellFixture()
    const rpc = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(ok([]))
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    function Probe({ selected }: { selected?: string }) {
      useTaskList(true, selected)
      return null
    }
    try {
      await act(async () => { root.render(<Probe />) })
      await act(async () => { root.render(<Probe selected="latest" />) })
      await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
      expect(rpc).not.toHaveBeenCalled()
      await act(async () => {
        emitSnapshot({
          ...sharedProtocolClient.getConnectionSnapshot(),
          state: 'connected',
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
      })
      expect(rpc).toHaveBeenCalledExactlyOnceWith('', RPC_METHOD.TASK_LIST, { compact: true, selected: 'latest' })
    } finally {
      act(() => root.unmount())
    }
  })

  it('applies exponential backoff, anti-flicker warning state, 1s manual/wake cooldown, 3s stability reset, fatal circuit-breaker, and disconnected polling pause', async () => {
    const { emitSnapshot, connectSpy } = setupShellFixture()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // deterministic 0% jitter: 1s -> 2s -> 4s -> 8s

    let devReads = 0
    let queueProbeMounted = false
    function PollingProbe() {
      queueProbeMounted = true
      useSessionQueue('sess-local', true, true)
      return (
        <DeveloperTools
          visible
          connected={sharedProtocolClient.getConnectionSnapshot().state === 'connected'}
          connectionKey={BOOT_1}
          readClient={() => ({ cursor: 0, dropped: 0, hasMore: false, records: [] })}
          readServer={async () => {
            devReads += 1
            return ok({
              cursor: 0,
              dropped: 0,
              hasMore: false,
              records: [],
              runtime: { connections: 1, sessions: 1, subscriptions: 0 }
            })
          }}
        />
      )
    }

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
          <>
            <AppShell plugins={[taskPlugin]} />
            <PollingProbe />
          </>
        )
      })

      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(queueProbeMounted).toBe(true)

      // Open task page so useTaskList is active alongside useNodes, useSessionQueue, DeveloperTools
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.task-entry')?.click()
      })

      // Fail subsequent reconnect attempts to trace exponential backoff & UI stability
      connectSpy.mockClear()
      connectSpy.mockImplementation(async () => {
        emitSnapshot({
          state: 'error',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: 'ECONNREFUSED',
          serverInfo: null
        })
        return err(createHarborError('UNAVAILABLE', 'ECONNREFUSED'))
      })

      act(() => {
        emitSnapshot({
          state: 'disconnected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: null
        })
      })

      // Record RPC/read counts right after disconnect so we can verify zero periodic polling while disconnected
      const callSpy = vi.mocked(sharedProtocolClient.call)
      const callHostSpy = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(ok([]))
      callSpy.mockClear()
      callHostSpy.mockClear()
      const devReadsAtDisconnect = devReads

      // Attempt 1 at 1000ms (not at 999ms)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(999)
      })
      expect(connectSpy).toHaveBeenCalledTimes(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(connectSpy).toHaveBeenCalledTimes(1)
      expect(connectSpy).toHaveBeenLastCalledWith({ reconnecting: true })

      // Attempt 2 at +2000ms (total 3000ms -> pill is visible and steady in warning pulse, NEVER red error dot!)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999)
      })
      expect(connectSpy).toHaveBeenCalledTimes(1)
      const pill = container.querySelector('[data-testid="reconnect-notice"]')!
      expect(pill).not.toBeNull()
      expect(pill.querySelector('.hb-status-dot--warning.hb-status-dot--pulse')).not.toBeNull()
      expect(pill.querySelector('.hb-status-dot--error')).toBeNull()
      expect(pill.querySelector('.hb-status-dot--running')).toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(connectSpy).toHaveBeenCalledTimes(2)
      // Even immediately after connect() rejected with state='error', anti-flicker keeps warning pulse dot!
      expect(pill.querySelector('.hb-status-dot--warning.hb-status-dot--pulse')).not.toBeNull()
      expect(pill.querySelector('.hb-status-dot--error')).toBeNull()

      // Attempt 3 at +4000ms (not at +3999ms)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_999)
      })
      expect(connectSpy).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(connectSpy).toHaveBeenCalledTimes(3)

      // Zero background polling for task.list, node.status, agent.queue, and DeveloperTools while disconnected!
      expect(callHostSpy).not.toHaveBeenCalled()
      expect(
        callSpy.mock.calls.filter(([m]) => m === 'node.status' || m === RPC_METHOD.AGENT_QUEUE)
      ).toEqual([])
      expect(devReads).toBe(devReadsAtDisconnect)

      // Hidden tab pauses background backoff timers
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000)
      })
      expect(connectSpy).toHaveBeenCalledTimes(3)

      // Returning to foreground triggers immediate reconnect & throttles duplicate online/click bursts within 1000ms
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('online'))
        pill.querySelector<HTMLButtonElement>(':is(button, v-button)')?.click()
      })
      expect(connectSpy).toHaveBeenCalledTimes(4)

      // Because wake reset backoff, next retry after failure is +2000ms (attempt 1), NOT +16000ms!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(connectSpy).toHaveBeenCalledTimes(5)

      // Short flapping connection (< 3000ms) does NOT reset backoff counter (next delay is 4000ms, not 1000ms)
      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
        await vi.advanceTimersByTimeAsync(1_500)
      })
      connectSpy.mockClear()
      act(() => {
        emitSnapshot({
          state: 'disconnected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: null
        })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_999)
      })
      expect(connectSpy).toHaveBeenCalledTimes(0)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      // The wake and its retry exhausted the fifth slot. A short success
      // cannot start a sixth attempt even after the backoff would have elapsed.
      expect(connectSpy).toHaveBeenCalledTimes(0)
      expect(container.querySelector('[data-testid="retry-paused"]')).toBeTruthy()

      // Stable connection (>= 3000ms) DOES reset backoff counter back to 1000ms!
      await act(async () => {
        emitSnapshot({
          state: 'connected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: { authenticated: true, bootId: BOOT_1 }
        })
        await vi.advanceTimersByTimeAsync(3_000)
      })
      connectSpy.mockClear()
      act(() => {
        emitSnapshot({
          state: 'disconnected',
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: null,
          serverInfo: null
        })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(connectSpy).toHaveBeenCalledTimes(1)

      // Unrecoverable error (authFailed / versionMismatch) trips circuit-breaker and stops auto-reconnect
      connectSpy.mockClear()
      act(() => {
        emitSnapshot({
          state: 'auth_failed',
          authFailed: true,
          wsUrl: 'ws://127.0.0.1:4311/ws',
          error: 'Invalid token',
          serverInfo: null
        })
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(connectSpy).toHaveBeenCalledTimes(0)

      // !hasSession banner keeps warning variant for transient errors and danger only for fatal auth/version/revoked
      const bannerHost = document.body.appendChild(document.createElement('div'))
      const bannerRoot = createRoot(bannerHost)
      act(() => {
        bannerRoot.render(
          <ShellBanners
            remote={false}
            conn={{ state: 'error', wsUrl: 'ws://127.0.0.1:4311/ws', error: 'ECONNREFUSED', serverInfo: null }}
            connectionKey=""
            syncFailed={false}
            terminalError={null}
            bulkFailure={0}
            onOpenConnection={() => {}}
            onClearTerminalError={() => {}}
            onClearBulkFailure={() => {}}
          />
        )
      })
      expect(bannerHost.querySelector('.hb-banner--warning')).not.toBeNull()
      expect(bannerHost.querySelector('.hb-banner--danger')).toBeNull()

      act(() => {
        bannerRoot.render(
          <ShellBanners
            remote={false}
            conn={{
              state: 'error',
              versionMismatch: true,
              wsUrl: 'ws://127.0.0.1:4311/ws',
              error: 'Unsupported protocolVersion',
              serverInfo: null
            }}
            connectionKey=""
            syncFailed={false}
            terminalError={null}
            bulkFailure={0}
            onOpenConnection={() => {}}
            onClearTerminalError={() => {}}
            onClearBulkFailure={() => {}}
          />
        )
      })
      expect(bannerHost.querySelector('.hb-banner--danger')).not.toBeNull()
      act(() => bannerRoot.unmount())
      bannerHost.remove()
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      act(() => root.unmount())
    }
  })
})

it('routes the remote reconnect button through the active access check and hides it on revocation', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const resume = vi.fn()
  const local = vi.fn()
  const render = (revoked: boolean) => act(() => {
    root.render(
      <RemoteReconnectContext.Provider value={resume}>
        <ShellBanners remote showReconnectNotice connectionKey="saved" syncFailed={false}
          conn={{ state: revoked ? 'revoked' : 'host_offline', revoked, wsUrl: 'wss://hub/ws', error: null, serverInfo: null }}
          terminalError={null} bulkFailure={0} onOpenConnection={() => {}} onReconnect={local}
          onClearTerminalError={() => {}} onClearBulkFailure={() => {}} />
      </RemoteReconnectContext.Provider>
    )
  })
  try {
    render(false)
    const selector = '[data-testid="reconnect-notice"] v-button'
    act(() => container.querySelector<HTMLElement>(selector)!.click())
    expect(resume).toHaveBeenCalledOnce()
    expect(local).not.toHaveBeenCalled()
    render(true)
    expect(container.querySelector(selector)).toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

it.each(['failure', 'idle', 'hidden', 'offline'])('bounds ten minutes of workbench activity: %s', async mode => {
  const { emitSnapshot, connectSpy } = setupShellFixture()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const reads = vi.mocked(sharedProtocolClient.call)
  const hosted = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(ok([]))
  const hidden = () => Object.defineProperty(document, 'hidden', { configurable: true, value: mode === 'hidden' })
  try {
    act(() => root.render(<AppShell plugins={[taskPlugin]} />))
    const wsUrl = 'ws://127.0.0.1:4311/ws'
    await act(async () => {
      emitSnapshot({ state: 'connected', wsUrl, error: null, serverInfo: { authenticated: true, bootId: BOOT_1 } })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    const failure = { state: 'error' as const, wsUrl, error: 'offline', serverInfo: null }
    connectSpy.mockImplementation(async () => {
      emitSnapshot(failure)
      return err(createHarborError('UNAVAILABLE', 'offline'))
    })
    hidden()
    if (mode === 'offline') vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    if (mode === 'failure') act(() => emitSnapshot({ ...failure, state: 'disconnected' }))
    reads.mockClear()
    hosted.mockClear()
    connectSpy.mockClear()
    await act(async () => { await vi.advanceTimersByTimeAsync(600000) })
    const counts = () => [connectSpy.mock.calls.length, hosted.mock.calls.filter(c => c[1] === 'task.list').length,
      reads.mock.calls.filter(c => c[0] === 'node.status').length]
    expect(counts()).toEqual(mode === 'failure' ? [5, 0, 0] : mode === 'idle' ? [0, 5, 5] : [0, 0, 0])
    if (mode === 'hidden' || mode === 'offline') {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      await act(async () => {
        for (let i = 0; i < 10; i++) {
          window.dispatchEvent(new Event('online'))
          document.dispatchEvent(new Event('visibilitychange'))
        }
      })
      expect(counts()).toEqual([0, 1, 1])
    }
    if (mode === 'failure') {
      const paused = document.querySelector('[data-testid="retry-paused"]')!
      expect(paused).toBeTruthy()
      act(() => { (paused.querySelector('[data-later]') as HTMLElement).click() })
      act(() => { for (let i = 0; i < 10; i++) window.dispatchEvent(new Event('online')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(1800000) })
      expect(counts()).toEqual([5, 0, 0])
      const button = document.querySelector('[data-testid="retry-paused"] [data-retry]') as HTMLElement
      await act(async () => { button.click(); button.click() })
      expect(connectSpy).toHaveBeenCalledTimes(6)
    }
  } finally {
    act(() => root.unmount())
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  }
})

it('coalesces adjacent completed foreground reads but accepts new transitions and catalog changes', async () => {
  const { emitSnapshot, probeSpy } = setupShellFixture()
  const calls = vi.mocked(sharedProtocolClient.call)
  const requests = vi.mocked(sharedProtocolClient.request)
  const hosted = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue(ok([]))
  const listeners = new Set<Parameters<typeof sharedProtocolClient.onServerEvent>[0]>()
  vi.mocked(sharedProtocolClient.onServerEvent).mockImplementation(listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  let diagnostics = 0
  function Tools() {
    useAgentUsage('', 0, 1, undefined)
    return <DeveloperTools visible connectionKey={BOOT_1}
      readClient={() => ({ cursor: 0, dropped: 0, hasMore: false, records: [] })}
      readServer={async () => {
        diagnostics++
        return ok({ cursor: 0, dropped: 0, hasMore: false, records: [],
          runtime: { connections: 1, sessions: 1, subscriptions: 0 } })
      }} />
  }
  const counts = () => [
    hosted.mock.calls.filter(([, method]) => method === 'task.list').length,
    calls.mock.calls.filter(([method]) => method === 'node.status').length,
    probeSpy.mock.calls.length,
    requests.mock.calls.filter(([method]) => method === 'agent.usage').length,
    diagnostics
  ]
  const visibility = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() => root.render(<><AppShell plugins={[taskPlugin]} /><Tools /></>))
    await act(async () => {
      emitSnapshot({ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
        serverInfo: { authenticated: true, bootId: BOOT_1 } })
    })
    act(() => visibility(true))
    hosted.mockClear()
    calls.mockClear()
    probeSpy.mockClear()
    requests.mockClear()
    diagnostics = 0
    await act(async () => { await vi.advanceTimersByTimeAsync(600000) })
    expect(counts()).toEqual([0, 0, 0, 0, 0])
    await act(async () => {
      visibility(false)
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(25)
        window.dispatchEvent(new Event('online'))
      }
    })
    expect(counts()).toEqual([1, 1, 1, 1, 1])
    await act(async () => {
      online.mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      await vi.advanceTimersByTimeAsync(25)
      online.mockReturnValue(true)
      window.dispatchEvent(new Event('online'))
    })
    expect(counts()).toEqual([2, 2, 2, 2, 2])
    await act(async () => {
      visibility(true)
      await vi.advanceTimersByTimeAsync(25)
      visibility(false)
    })
    expect(counts()).toEqual([3, 3, 3, 3, 3])
    await act(async () => {
      for (const listener of [...listeners]) listener({ kind: 'node', payload: { type: 'node.changed', topic: 'catalog' } })
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(counts()).toEqual([4, 4, 3, 3, 3])
  } finally {
    act(() => root.unmount())
    visibility(false)
  }
  const final = counts()
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(1800000)
  expect(counts()).toEqual(final)
})

it('resumes a dropped shell when a second offline transition canceled its scheduled retry', async () => {
  const { emitSnapshot, connectSpy } = setupShellFixture()
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const wsUrl = 'ws://127.0.0.1:4311/ws'
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  try {
    act(() => root.render(<AppShell />))
    await act(async () => {
      emitSnapshot({ state: 'connected', wsUrl, error: null, serverInfo: { authenticated: true, bootId: BOOT_1 } })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    connectSpy.mockClear().mockImplementation(async () => {
      emitSnapshot({ state: 'error', wsUrl, error: 'offline', serverInfo: null })
      return err(createHarborError('UNAVAILABLE', 'offline'))
    })
    act(() => emitSnapshot({ state: 'disconnected', wsUrl, error: null, serverInfo: null }))
    for (let n = 1; n <= 2; n++) {
      await act(async () => {
        online.mockReturnValue(false)
        window.dispatchEvent(new Event('offline'))
        await vi.advanceTimersByTimeAsync(25)
        online.mockReturnValue(true)
        window.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(25)
        window.dispatchEvent(new Event('online'))
      })
      expect(connectSpy).toHaveBeenCalledTimes(n)
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
    expect(connectSpy).toHaveBeenCalledTimes(5)
    expect(document.querySelector('[data-testid="retry-paused"]')).toBeTruthy()
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(1800000)
    })
    expect(connectSpy).toHaveBeenCalledTimes(5)
  } finally { act(() => root.unmount()) }
})

it.each(['failed', 'successful', 'sync', 'changed'] as const)('recovers a %s initial read on the original transport', async mode => {
  const { emitSnapshot, connectSpy } = setupShellFixture()
  const calls = vi.mocked(sharedProtocolClient.call)
  const original = calls.getMockImplementation()!
  const delayed = (value: unknown) => new Promise(resolve => setTimeout(() => resolve(
    mode === 'failed' ? err(createHarborError('TIMEOUT', 'late')) : ok(value)), 10000))
  let initial = true
  calls.mockImplementation(async (method, ...args) => {
    if (initial && method === (mode === 'sync' ? 'workspace.list' : 'node.status')) {
      initial = false
      if (mode === 'sync') return err(createHarborError('TIMEOUT', 'late'))
      return delayed({ peers: [] }) as never
    }
    return original(method, ...args)
  })
  let taskReads = 0
  vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_, method) => {
    if (method === 'task.list' && ++taskReads === 1 && mode !== 'sync') return delayed([]) as never
    return ok([])
  })
  const listeners = new Set<Parameters<typeof sharedProtocolClient.onServerEvent>[0]>()
  vi.mocked(sharedProtocolClient.onServerEvent).mockImplementation(listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  const history = vi.spyOn(useAgentsStore.getState(), 'setHistoryConnected')
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  const visible = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
    document.dispatchEvent(new Event('visibilitychange'))
  }
  try {
    act(() => root.render(<AppShell plugins={[taskPlugin]} />))
    await act(async () => emitSnapshot({ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 } }))
    await advance(500)
    if (mode === 'sync') {
      const button = [...document.querySelectorAll<HTMLElement>('v-button')].find(el => /重连|重新连接|Reconnect/i.test(el.textContent ?? ''))!
      expect(history).not.toHaveBeenCalledWith(true)
      connectSpy.mockClear()
      calls.mockClear()
      await act(async () => { button.click(); button.click() })
      await advance(1000)
      expect(connectSpy).not.toHaveBeenCalled()
      expect(history.mock.calls.filter(([connected]) => connected)).toHaveLength(1)
      expect(calls.mock.calls.filter(([method]) => method === 'session.list')).toHaveLength(1)
      expect(calls.mock.calls.some(([method]) => method === 'agent.sendTurn' || method === 'agent.approve')).toBe(false)
    } else {
      act(() => visible(true))
      await advance(9000)
      if (mode === 'changed') {
        for (const listener of listeners) listener({ kind: 'node', payload: { type: 'node.changed', topic: 'tasks' } })
        expect(taskReads).toBe(1)
      }
      act(() => visible(false))
      await advance(109500)
      const expected = mode === 'failed' ? 2 : 1
      expect(taskReads).toBe(mode === 'changed' ? 2 : expected)
      expect(calls.mock.calls.filter(([method]) => method === 'node.status')).toHaveLength(expected)
    }
  } finally {
    act(() => root.unmount())
    visible(false)
  }
})

it.each([undefined, 'invalid'])('repeats HELLO once without accepting an invalid layout key %s', async bootId => {
  const { emitSnapshot, connectSpy } = setupShellFixture()
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() => root.render(<AppShell plugins={[taskPlugin]} />))
    await act(async () => emitSnapshot({ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId } }))
    expect(document.body.textContent).toMatch(/启动标识|Host identity unavailable/)
    const retry = [...document.querySelectorAll<HTMLElement>('v-button')].find(el => /重连|重新连接|Reconnect/i.test(el.textContent ?? ''))!
    connectSpy.mockClear()
    await act(async () => { retry.click(); retry.click() })
    expect(connectSpy).toHaveBeenCalledOnce()
    expect(connectSpy).toHaveBeenCalledWith({ reconnecting: true, manual: true })
    await act(async () => {
      emitSnapshot({ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
        serverInfo: { authenticated: true, bootId } })
      await vi.advanceTimersByTimeAsync(275)
    })
    const again = [...document.querySelectorAll<HTMLElement>('v-button')].find(el => /重连|重新连接|Reconnect/i.test(el.textContent ?? ''))!
    act(() => again.click())
    expect(connectSpy).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); again.click() })
    expect(connectSpy).toHaveBeenCalledTimes(2)
  } finally { act(() => root.unmount()) }
})

it.each([undefined, 'bad'])('retains projects but blocks stale icon edits until identity is restored (%s)', async invalid => {
  const { emitSnapshot } = setupShellFixture()
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const wsUrl = 'ws://127.0.0.1:4311/ws'
  async function reconnect(bootId?: string) {
    await act(async () => {
      emitSnapshot({ state: 'disconnected', wsUrl, serverInfo: null, error: null })
      emitSnapshot({ state: 'connected', wsUrl, serverInfo: { authenticated: true, bootId }, error: null })
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
  }
  const edit = () => document.querySelector<HTMLElement>('.hb-sidebar__icon-trigger')
  const option = () => document.querySelector<HTMLElement>('.hb-scope-icon-picker__option:not(.hb-scope-icon-picker__option--default)')
  const writes = () => vi.mocked(sharedProtocolClient.call).mock.calls.filter(([method]) => method === 'workspace.update')
  try {
    act(() => root.render(<AppShell />))
    await reconnect(BOOT_1)
    act(() => edit()!.click())
    const stale = option()!
    expect(stale).toBeTruthy()
    await reconnect(invalid)
    expect(useWorkspacesStore.getState().workspaces.some(w => w.workspaceId === 'ws-local')).toBe(true)
    expect(edit()).toBeNull()
    await act(async () => stale.click())
    await reconnect(BOOT_1)
    expect(writes()).toHaveLength(0)
    act(() => edit()!.click())
    await act(async () => option()!.click())
    expect(writes()).toHaveLength(1)
    await reconnect(BOOT_2)
    await act(async () => stale.click())
    expect(writes()).toHaveLength(1)
  } finally { act(() => root.unmount()) }
})

it('requires an explicit new edit after project detail loses write access', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const change = vi.fn()
  const show = (writable: boolean) => act(async () => root.render(<WorkspaceEmptyState
    activeWorkspace={LOCAL_WS} onChangeIcon={change} hasWorkspaces connected={writable}
    hostOffline={!writable} hasConnectionKey={false} onOpenProject={() => {}} />))
  const open = () => act(async () => document.querySelector<HTMLElement>('.hb-project-home header v-button')!.click())
  const options = () => document.querySelectorAll<HTMLElement>('.hb-scope-icon-picker__option')
  try {
    await show(true)
    await open()
    expect(options()).toHaveLength(24)
    const stale = options()[0]!
    await show(false)
    expect(options()).toHaveLength(0)
    await act(async () => stale.click())
    await show(true)
    expect(options()).toHaveLength(0)
    await act(async () => stale.click())
    expect(change).not.toHaveBeenCalled()
    await open()
    await act(async () => options()[0]!.click())
    expect(change).toHaveBeenCalledOnce()
  } finally { act(() => root.unmount()) }
})

it('keeps a remote Bot selectable with local Bot disabled and fences stale lists across reactivation', async () => {
  const { emitSnapshot } = setupShellFixture()
  const peer = 'a'.repeat(64)
  const remote = { ...LOCAL_BOT, botId: hostKey(peer, LOCAL_BOT.botId), name: 'Remote' }
  const modules = (enabled: boolean) => [{
    id: 'bot' as const, revision: 'builtin', rollback: false,
    business: { version: 1 as const, enabled, generation: 'test', execution: enabled ? 1 as const : null }
  }]
  const call = vi.mocked(sharedProtocolClient.call)
  const base = call.getMockImplementation()!
  let finish!: () => void
  let loads = 0
  call.mockImplementation(async (method, params) => {
    if (method === 'daemon.plugins') return ok(modules(false))
    if (method === 'node.status') return ok({
      enabled: true, nodeId: 'local', name: 'Local', pairingVersion: 3, discovery: false, port: 4310,
      hosts: [], nearby: [], peers: [{ nodeId: peer, name: 'Peer', online: true, paused: false, workbench: true, supportsControl: true }]
    })
    if (method === 'bot.list' && ++loads === 1) {
      await new Promise<void>(resolve => { finish = resolve })
      return ok([{ ...LOCAL_BOT, name: 'Stale' }])
    }
    return base(method, params)
  })
  vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_, method) =>
    ok(method === 'bot.list' ? [remote] : []))
  const page: ShellPlugin = {
    id: 'harbor.tasks', label: 'nav.tasks', panels: [],
    page: {
      Entry: ({ onSelect }) => <button data-test="open" onClick={onSelect} />,
      View: ({ assignees }) => <span data-test="choices">{assignees?.map(b => b.name).join(',')}</span>
    }
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin, page]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    await act(async () => vi.advanceTimersByTimeAsync(250))
    await act(async () => document.querySelector<HTMLButtonElement>('[data-test=open]')!.click())
    const choices = () => document.querySelector('[data-test=choices]')?.textContent
    expect(call).not.toHaveBeenCalledWith('agent.plugins', { action: 'checkUpdates' }, expect.anything())
    expect(choices()).toBe('Remote')
    await act(async () => publishLocalHostModules(modules(true)))
    expect(choices()).toBe('LocalBot,Remote')
    await act(async () => finish())
    expect(choices()).toBe('LocalBot,Remote')
    await act(async () => publishLocalHostModules(modules(false)))
    expect(choices()).toBe('Remote')
  } finally {
    act(() => root.unmount())
  }
})

it('restores a Bot route when its directory arrives after the core sessions', async () => {
  const { emitSnapshot } = setupShellFixture()
  window.history.replaceState(null, '', '#/bot/' + LOCAL_BOT.botId)
  const call = vi.mocked(sharedProtocolClient.call)
  const base = call.getMockImplementation()!
  let finish!: () => void
  const directory = new Promise<void>(resolve => { finish = resolve })
  call.mockImplementation(async (method, params) => {
    if (method === RPC_METHOD.BOT_LIST) await directory
    return base(method, params)
  })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    expect(useBotsStore.getState().loadingBots).toBe(true)
    expect(window.location.hash).toBe('#/bot/' + LOCAL_BOT.botId)
    await act(async () => finish())
    expect(useBotsStore.getState().activeBotId).toBe(LOCAL_BOT.botId)
  } finally {
    act(() => root.unmount())
    window.history.replaceState(null, '', '/')
  }
})
