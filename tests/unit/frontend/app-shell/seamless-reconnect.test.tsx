// @vitest-environment happy-dom
import type { ExplorerProps } from '../../../../frontend/plugin-api/index.js'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { act, useContext, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, hostKey, ok, RPC_METHOD, type BotRecord, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'
import { AppShell, SessionPresentation, type ShellPlugin } from '../../../../frontend/app-shell/index.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { RemoteReconnectContext } from '../../../../frontend/state-connection/index.js'
import { ShellBanners } from '../../../../frontend/app-shell/internal/ShellChrome.js'
import { DeveloperTools } from '../../../../frontend/feature-developer/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore, useSessionQueue } from '../../../../frontend/state-agents/index.js'
import { useTaskList } from '../../../../frontend/state-tasks/index.js'
import { useBotsStore } from '../../../../frontend/state-bots/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

const BOOT_1 = '11111111-1111-4111-8111-111111111111'
const BOOT_2 = '22222222-2222-4222-8222-222222222222'

const LOCAL_WS: WorkspaceInfo = {
  workspaceId: 'ws-local',
  repoPath: '/repo',
  path: '/repo',
  name: 'LocalRepo',
  branch: 'main',
  isMainWorktree: true,
  createdAtMs: 1
}

const LOCAL_BOT: BotRecord = {
  botId: 'bot-local',
  name: 'LocalBot',
  purpose: 'Helper',
  agentKind: 'codex',
  homePath: '/bots/local',
  createdAtMs: 1,
  updatedAtMs: 1
}

const LOCAL_SESSION: SessionRecord = {
  sessionId: 'sess-local',
  workspaceId: 'ws-local',
  cwd: '/repo',
  title: 'Chat 1',
  agentMode: 'structured',
  agentKind: 'codex',
  runtimeKind: 'structured',
  status: 'idle',
  cols: 80,
  rows: 24,
  createdAtMs: 1,
  updatedAtMs: 1
}

function setupShellFixture() {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')

  let snapshot: ConnectionSnapshot = {
    state: 'disconnected',
    wsUrl: 'ws://127.0.0.1:4311/ws',
    error: null,
    serverInfo: null
  }
  const stateListeners = new Set<(snap: ConnectionSnapshot) => void>()

  const emitSnapshot = (next: ConnectionSnapshot) => {
    snapshot = next
    for (const listener of [...stateListeners]) listener(next)
  }

  vi.spyOn(sharedProtocolClient, 'getConfig').mockReturnValue({
    wsUrl: 'ws://127.0.0.1:4311/ws',
    token: 'test-token'
  })
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockImplementation(() => snapshot)
  vi.spyOn(sharedProtocolClient, 'onConnectionState').mockImplementation((listener) => {
    stateListeners.add(listener)
    listener(snapshot)
    return () => {
      stateListeners.delete(listener)
    }
  })
  vi.spyOn(sharedProtocolClient, 'onServerEvent').mockReturnValue(() => {})
  vi.spyOn(sharedProtocolClient, 'onPtyData').mockReturnValue(() => {})
  const connectSpy = vi.spyOn(sharedProtocolClient, 'connect').mockResolvedValue(ok(snapshot))
  const disconnectSpy = vi.spyOn(sharedProtocolClient, 'disconnect').mockImplementation(() => {
    emitSnapshot({ ...snapshot, state: 'disconnected', serverInfo: null })
  })
  const probeSpy = vi.spyOn(sharedProtocolClient, 'probe').mockResolvedValue(true)

  vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method) => {
    if (method === RPC_METHOD.WORKSPACE_LIST) return ok([LOCAL_WS])
    if (method === RPC_METHOD.BOT_LIST) return ok([LOCAL_BOT])
    if (method === RPC_METHOD.SESSION_LIST) return ok([LOCAL_SESSION])
    if (method === RPC_METHOD.AGENT_CATALOG) return ok([])
    if (method === RPC_METHOD.AGENT_PLUGINS) {
      return ok({
        catalog: [],
        rejected: [],
        agentsDir: '',
        linkedDirs: [],
        hostApiVersion: 1,
        harborVersion: '0.1.0',
        canManageLocal: false
      })
    }
    if (method === 'node.status') {
      return ok({
        enabled: false,
        nodeId: 'local',
        name: 'Local',
        pairingVersion: 3,
        discovery: false,
        port: 4310,
        hosts: [],
        nearby: [],
        peers: []
      })
    }
    return ok({})
  })
  vi.spyOn(sharedProtocolClient, 'request').mockImplementation(async (method) => {
    if (method === 'hub.status') {
      return ok({
        allowLan: false,
        allowOfficial: false,
        officialOnline: false,
        pending: [],
        upstreams: []
      } as never)
    }
    return ok({ rows: [], codex: [], modelOptions: [] } as never)
  })

  return { emitSnapshot, connectSpy, disconnectSpy, probeSpy }
}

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
      expect(connectSpy).toHaveBeenCalledTimes(1)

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

it('keeps the unified task-and-session sidebar with native panels, preserves drafts across switches and back navigation, and retires page history on disable', async () => {
  const remote = hostKey('a'.repeat(64), LOCAL_SESSION.sessionId)
  const { emitSnapshot } = setupShellFixture()
  const sessions: SessionRecord[] = [LOCAL_SESSION, {
    ...LOCAL_SESSION, sessionId: remote, runtimeKind: 'pty', sessionKind: 'terminal'
  }]
  const panelPlugin: ShellPlugin = {
    id: 'test.panels', label: 'nav.workspaceViews',
    panels: (['structured', 'pty'] as const).map(kind => ({
      id: kind, kind, commandId: kind + '.open', menu: { id: kind + '.menu', label: 'nav.workspaceViews' },
      async load() {
        return ({ resource }) => <input data-session={resource.sessionId} />
      }
    }))
  }
  const base = {
    id: 'root', title: 'Root', planned: '2020-01-01', status: 'todo', description: '', priority: 2,
    tags: [], depends: [], acceptance: 'Plain text', version: 1, history: [], created: 1,
    sessionIds: [LOCAL_SESSION.sessionId]
  }
  const calls = vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_, method) =>
    ok(method === 'task.list' ? [base, {
      ...base, id: 'child', parent: 'root', title: 'Child', sessionIds: [remote]
    }] : []))
  const send = vi.spyOn(sharedProtocolClient, 'sendAgentTurn')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const find = (selector: string) => container.querySelector<HTMLElement>(selector)!
  const click = async (selector: string) => act(async () => find(selector).click())
  const current = () => find('.hb-dock-panel:not([inert]) input') as HTMLInputElement
  const pop = async (hash: string) => act(async () => {
    window.history.replaceState({}, '', hash)
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  try {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    await act(async () => root.render(<AppShell plugins={[taskPlugin, panelPlugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions }))
    await click('.task-entry')
    const initialHash = location.hash
    expect(initialHash).toBe('#/plugin/harbor.tasks')

    // Left sidebar shows unified task-and-session tree (no category dropdown, no per-task fold) with Root & Child sessions directly visible
    expect(container.querySelector('.task-list-switcher')).toBeNull()
    expect(find('[data-group="todo"]')).toBeTruthy()
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')
    expect(container.querySelectorAll('.task-tree__session')).toHaveLength(2)

    // Click Root's session directly in the left tree -> opens native structured panel while keeping the left tree
    await click('.task-tree__session')
    const chatHash = location.hash
    expect(chatHash).not.toBe(initialHash)
    expect(current().dataset.session).toBe(LOCAL_SESSION.sessionId)
    current().value = 'chat draft'
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()

    // Click task pill in native session topbar -> switches right pane back to Root detail
    await click('.hb-session-canvas .task-path__back')
    const rootHash = location.hash
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')

    // A descendant session needs input while parent's own session remains idle
    act(() => useTerminalsStore.setState({ sessions: [LOCAL_SESSION, {
      ...sessions[1]!, status: 'waiting_input'
    }] }))
    expect(find('.task-attention__item').textContent).toContain('Child')
    await click('.task-attention__item')
    const terminalHash = location.hash
    expect(current().dataset.session).toBe(remote)
    expect(find('.task-tree__children .task-tree__session[aria-current="page"]')).toBeTruthy()
    current().value = 'terminal draft'

    // Select Child task in left tree and type an unsaved note draft
    await click('.task-tree [data-task-id=":child"]')
    const childHash = location.hash
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Child')
    const textarea = find('.task-editor .task-inline-card__notes') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'unsaved')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // Switch back to Root's chat session in the left tree -> chat draft preserved!
    await click('.task-tree__session')
    expect(current().value).toBe('chat draft')

    // Browser Back/Forward restores Child unsaved note draft and Terminal draft cleanly
    await pop(childHash)
    expect((find('.task-editor .task-inline-card__notes') as HTMLTextAreaElement).value).toBe('unsaved')
    await pop(terminalHash)
    expect(current().value).toBe('terminal draft')
    await pop(rootHash)
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Root')
    await pop(terminalHash)

    // Disconnecting makes zero task write calls and preserves terminal draft; disabling taskPlugin cleans up task UI
    await act(async () => emitSnapshot({ state: 'disconnected', error: null, wsUrl: '', serverInfo: null }))
    expect(current().value).toBe('terminal draft')
    expect(calls.mock.calls.filter(([, method]) => method.startsWith('task.') && method !== 'task.list')).toEqual([])
    expect(send).not.toHaveBeenCalled()
    await act(async () => root.render(<AppShell plugins={[panelPlugin]} />))
    expect(find('.task-tree')).toBeNull()
    expect(find('.task-entry')).toBeNull()
    expect(find('.hb-rail-scroll v-button')?.getAttribute('aria-label')).toBe('Projects')
    expect(current().value).toBe('terminal draft')
  } finally {
    act(() => root.unmount())
  }
})

it('navigates between a task-embedded main session and its child Workers in-place without leaving TaskCenter', async () => {
  const { emitSnapshot } = setupShellFixture()
  const mainSession: SessionRecord = {
    sessionId: 'sess-bot-main',
    workspaceId: '__harbor_bots__',
    botId: LOCAL_BOT.botId,
    cwd: LOCAL_BOT.homePath,
    title: 'Main Bot Chat',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'idle',
    cols: 80,
    rows: 24,
    createdAtMs: 10,
    updatedAtMs: 10
  }
  const childWorker: SessionRecord = {
    sessionId: 'sess-worker-1',
    workspaceId: LOCAL_WS.workspaceId,
    createdByBotId: LOCAL_BOT.botId,
    createdBySessionId: mainSession.sessionId,
    cwd: LOCAL_WS.path,
    title: 'Frontend Audit Worker',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'running',
    cols: 80,
    rows: 24,
    createdAtMs: 20,
    updatedAtMs: 20
  }

  const panelPlugin: ShellPlugin = {
    id: 'test.panels',
    label: 'nav.workspaceViews',
    panels: [
      {
        id: 'structured',
        kind: 'structured',
        commandId: 'structured.open',
        menu: { id: 'structured.menu', label: 'nav.workspaceViews' },
        async load() {
          return function MockStructuredPane({ resource }) {
            const getPres = useContext(SessionPresentation)
            const pres = resource.sessionId ? getPres(resource.sessionId) : {}
            const openInlineWorker = pres.workerAction?.(childWorker.sessionId)
            return (
              <div data-pane-session={resource.sessionId}>
                <input data-session={resource.sessionId} />
                {openInlineWorker && (
                  <button
                    type="button"
                    data-inline-worker={childWorker.sessionId}
                    onClick={openInlineWorker}
                  >
                    Open inline worker
                  </button>
                )}
                {pres.composerPerch}
              </div>
            )
          }
        }
      }
    ]
  }

  const taskRow = {
    id: 'task-bot',
    title: 'Ship UI Alignment',
    planned: '2026-12-24',
    status: 'in_progress',
    description: '',
    priority: 1,
    tags: [],
    depends: [],
    acceptance: '',
    version: 1,
    history: [{ time: 1, action: 'create', author: 'user', note: '' }],
    created: 1,
    archived: false,
    assigneeBotId: LOCAL_BOT.botId,
    sessionIds: [mainSession.sessionId]
  }

  vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(async (_host, method) => {
    if (method === 'task.list') return ok([taskRow])
    if (method === 'bot.list') return ok([LOCAL_BOT])
    if (method === 'workspace.list') return ok([LOCAL_WS])
    return ok([])
  })

  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const find = (selector: string) => container.querySelector<HTMLElement>(selector)!
  const click = async (selector: string) => act(async () => find(selector).click())
  const focusedSessionId = () =>
    (find('.hb-dock-panel:not([inert]) input') as HTMLInputElement).dataset.session

  try {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
    await act(async () => root.render(<AppShell plugins={[botPlugin, taskPlugin, panelPlugin]} />))
    await act(async () =>
      emitSnapshot({
        state: 'connected',
        wsUrl: 'ws://127.0.0.1:4311/ws',
        error: null,
        serverInfo: { authenticated: true, bootId: BOOT_1 }
      })
    )
    act(() => {
      useWorkspacesStore.setState({ workspaces: [LOCAL_WS], activeWorkspaceId: LOCAL_WS.workspaceId })
      useBotsStore.setState({ bots: [LOCAL_BOT], activeBotId: null })
      useTerminalsStore.setState({ sessions: [mainSession, childWorker] })
    })

    const entries = [...container.querySelectorAll('.hb-rail-scroll :is(button, v-button)')]
    expect(entries[0]).toBe(find('.task-entry'))
    expect(entries.slice(1).map(button => button.getAttribute('aria-label'))).toEqual(['Bots', 'Projects'])
    expect(entries[2]?.getAttribute('aria-current')).toBe('true')
    // 1. Enter TaskCenter and open the linked main Bot session
    await click('.task-entry')
    expect(location.hash).toBe('#/plugin/harbor.tasks')
    await click('.task-tree__session')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()

    // 2. Open WorkerMascotPerch in bottom-right of main session and click child Worker
    await click('.hb-dock-panel:not([inert]) .hb-worker-perch')
    const workerOption = [...document.querySelectorAll<HTMLButtonElement>('.hb-worker-popover__item')].find(
      (btn) => btn.textContent?.includes('Frontend Audit Worker')
    )!
    expect(workerOption).toBeTruthy()
    await act(async () => workerOption.click())

    // Stays inside TaskCenter (does NOT jump sidebar to Bots or Projects!), shows child Worker,
    // keeps parent linked session highlighted in TaskTree, and renders both task breadcrumb & `← 主会话` pill!
    expect(focusedSessionId()).toBe(childWorker.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(container.querySelector('.hb-bot-row.hb-sidebar__row--active')).toBeNull()
    expect(container.querySelector('.hb-project .hb-sidebar__row--active')).toBeNull()
    expect(find('.task-tree__session[aria-current="page"]')).toBeTruthy()
    expect(find('.hb-session-canvas .task-path__back').textContent).toContain('Ship UI Alignment')
    expect(find('.hb-session-canvas .hb-back-parent-pill')).toBeTruthy()

    // 3. Click topbar `← 主会话` -> returns in-place to main Bot session while remaining in TaskCenter!
    await click('.hb-session-canvas .hb-back-parent-pill')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.task-tree')).toBeTruthy()
    expect(container.querySelector('.hb-session-canvas .hb-back-parent-pill')).toBeNull()
    expect(find('.hb-session-canvas .task-path__back').textContent).toContain('Ship UI Alignment')

    // 4. Click inline chat worker notice (`workerAction`) -> also switches in-place to child Worker inside TaskCenter
    await click('.hb-dock-panel:not([inert]) [data-inline-worker="sess-worker-1"]')
    expect(focusedSessionId()).toBe(childWorker.sessionId)
    expect(location.hash.startsWith('#/plugin/harbor.tasks/')).toBe(true)
    expect(find('.task-entry[aria-current="page"]')).toBeTruthy()
    expect(find('.hb-session-canvas .hb-back-parent-pill')).toBeTruthy()

    // 5. Return via `← 主会话`, then click task breadcrumb `.task-path__back` -> cleanly returns to Task Detail!
    await click('.hb-session-canvas .hb-back-parent-pill')
    expect(focusedSessionId()).toBe(mainSession.sessionId)
    await click('.hb-session-canvas .task-path__back')
    expect(find('.hb-page-frame').hidden).toBe(false)
    expect((find('.task-editor .task-inline-card__title') as HTMLTextAreaElement).value).toBe('Ship UI Alignment')
    expect(find('.task-tree [data-task-id=":task-bot"][aria-current="page"]')).toBeTruthy()
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})

it('installs a data-only feature, customized rows and a full explorer using one shared object view and page history', async () => {
  const { emitSnapshot } = setupShellFixture()
  const run = vi.fn()
  const collection = {
    kind: 'collection' as const, root: 'folder', children: ['note'], icon: 'Notes', order: 40,
    useCollection: () => ({
      items: [
        { kind: 'folder', id: 'parent', host: '', title: 'Notebook' },
        { kind: 'note', id: 'one', host: 'remote', title: 'First note', parent: { id: 'parent', host: '' } }
      ],
      empty: 'Choose a note', commands: [{ id: 'add', label: 'Add note', run }]
    })
  }
  const plain: ShellPlugin = {
    id: 'notes', label: 'nav.workspaceViews', panels: [], feature: collection,
    objectViews: [{ kind: 'note', View: ({ item }) => <article>{item.host}/{item.title}</article> }]
  }
  const custom: ShellPlugin = {
    id: 'favorites', label: 'nav.workspaceViews', panels: [],
    feature: { ...collection, icon: 'Stars',
      Toolbar: () => <button>Sort notes</button>,
      Row: ({ item, open }) => <button onClick={open}>Star {item.title}</button> }
  }
  const full: ShellPlugin = {
    id: 'recent', label: 'nav.workspaceViews', panels: [],
    feature: { ...collection, order: 15, icon: 'Recent',
      Explorer: ({ items, open }: ExplorerProps) => <button onClick={() => open(items[1]!)}>Last note</button> }
  }
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  async function click(label: string) {
    const target = [...el.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')].find(button => button.textContent === label)
    expect(target, label).toBeDefined()
    await act(async () => target!.click())
  }
  try {
    await act(async () => root.render(<AppShell plugins={[plain, custom, full]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    expect([...el.querySelectorAll('.hb-rail-scroll :is(button, v-button)')].map(b => b.textContent || b.getAttribute('aria-label')))
      .toEqual(['Recent', 'Projects', 'Notes', 'Stars'])
    await click('Notes')
    await click('Add note')
    expect(run).toHaveBeenCalledOnce()
    await click('First note')
    const noteHash = location.hash
    expect(noteHash).toContain('#/plugin/notes')
    expect(noteHash).not.toContain('remote')
    expect(el.querySelector('article')?.textContent).toBe('remote/First note')
    await click('Stars')
    expect(el.querySelector('.hb-workspace-sidebar__header')?.textContent).toContain('Sort notes')
    await click('Star First note')
    expect(el.querySelector('.hb-feature-view:not([hidden]) article')?.textContent).toBe('remote/First note')
    await click('Recent')
    await click('Last note')
    expect(el.querySelector('.hb-feature-view:not([hidden]) article')?.textContent).toBe('remote/First note')
    await act(async () => {
      window.history.replaceState({}, '', noteHash)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(el.querySelector('.hb-explorer-list [aria-current]')?.textContent).toContain('First note')
  } finally {
    act(() => root.unmount())
  }
})

const chatPanel: ShellPlugin = {
  id: 'chat-fixture', label: 'nav.agentChat',
  panels: [{
    id: 'chat.view', kind: 'structured', commandId: 'chat.open',
    menu: { id: 'chat.menu', label: 'nav.agentChat' },
    async load() { return ({ resource }) => <input data-session={resource.sessionId} /> }
  }]
}

it.each([390, 960, 961, 1440])('leaves browser shortcuts and current work untouched at %ipx', async width => {
  const { emitSnapshot } = setupShellFixture()
  vi.stubGlobal('innerWidth', width)
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const drawer = () => el.querySelector('#hb-workspace-sidebar')?.getAttribute('data-state')
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  const narrow = width <= 960
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin, chatPanel]} />))
    expect(el.querySelector('.hb-scope-rail')).toBeNull()
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [
      { ...LOCAL_SESSION, updatedAtMs: Date.now() },
      { ...LOCAL_SESSION, sessionId: 'older', title: 'Older chat' }
    ] }))
    const hash = location.hash
    const push = vi.spyOn(window.history, 'pushState')
    expect(el.querySelector('.hb-rail-search')).toBeNull()
    if (narrow) await click('.hb-mobile-nav-trigger')
    push.mockClear()
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'k', cancelable: true, ...modifier })
      await act(async () => { window.dispatchEvent(event) })
      expect(event.defaultPrevented).toBe(false)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(drawer()).toBe('open')
      expect(location.hash).toBe(hash)
      expect(push).not.toHaveBeenCalled()
    }
  } finally {
    act(() => root.unmount())
  }
})

it('browses other resources without selecting, replacing the session or losing its draft', async () => {
  const { emitSnapshot } = setupShellFixture()
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin, chatPanel]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [
      { ...LOCAL_SESSION, updatedAtMs: Date.now() }, { ...LOCAL_SESSION, updatedAtMs: Date.now(), sessionId: 'other', botId: LOCAL_BOT.botId, title: 'Other' }
    ] }))
    const left = el.querySelector('#hb-workspace-sidebar')
    await click('.hb-resource__head [aria-expanded="false"]')
    await click('.hb-session-picker .hb-sidebar__item')
    const input = el.querySelector<HTMLInputElement>('input[data-session]')!
    input.value = 'keep me'
    const hash = location.hash
    await click('.hb-resource__head > :is(button, v-button):first-child')
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Bots"]')
    expect(el.querySelector('#hb-workspace-sidebar')).toBe(left)
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Projects"]')
    await click('.hb-resource__head [aria-expanded="false"]')
    await click('.hb-session-picker .hb-sidebar__item')
    expect(location.hash).toBe(hash)
    expect(el.querySelector('.hb-session-picker')?.textContent).toContain('Chat 1')
    expect(el.querySelector('input[data-session]')).toBe(input)
    await click('.hb-rail-scroll :is(button, v-button)[aria-label="Bots"]')
    expect(el.querySelector('.hb-session-picker')).toBeNull()
    let finish!: (session: SessionRecord) => void
    const delayed = new Promise<SessionRecord>(resolve => { finish = resolve })
    const create = vi.spyOn(useBotsStore.getState(), 'createConversation').mockReturnValueOnce(delayed)
    expect(el.querySelector('.hb-resource__head > .hb-btn')).toBeNull()
    await act(async () => {
      el.querySelector<HTMLElement>('.hb-resource__head .hb-sidebar__details')!.click()
    })
    await act(async () => document.querySelector<HTMLElement>('[role="menuitem"]')!.click())
    expect(create).toHaveBeenCalledWith(LOCAL_BOT.botId, '')
    await click('.hb-resource__head :is(button, v-button)[aria-expanded]')
    expect(el.querySelector('.hb-session-picker')?.textContent).toContain('Other')
    expect(location.hash).toBe(hash)
    expect(el.querySelector('input[data-session]')).toBe(input)
    expect(input.value).toBe('keep me')
    expect(useBotsStore.getState().activeBotId).toBeNull()
    await click('.hb-session-picker .hb-sidebar__item')
    expect(useBotsStore.getState().activeBotId).toBe(LOCAL_BOT.botId)
    expect(location.hash).not.toBe(hash)
    const chosen = location.hash
    await act(async () => finish({ ...LOCAL_SESSION, botId: LOCAL_BOT.botId, sessionId: 'late' }))
    expect(useTerminalsStore.getState().sessions.some(row => row.sessionId === 'late')).toBe(true)
    expect(location.hash).toBe(chosen)
    expect(el.querySelector('.hb-dock-panel:not([inert]) input[data-session]')?.getAttribute('data-session')).toBe('other')
  } finally {
    act(() => root.unmount())
  }
})

it('hosts a third session resource with its own selection, membership and create command', async () => {
  const { emitSnapshot } = setupShellFixture()
  const select = vi.fn()
  const create = vi.fn()
  const plugin: ShellPlugin = {
    id: 'reviews', label: 'nav.workspaceViews', panels: [],
    feature: {
      kind: 'sessions', root: 'review', children: ['structured'], order: 1,
      label: 'nav.workspaceViews', icon: 'Reviews',
      activeResource: scope => scope ? 'today' : undefined,
      resourceId: row => row.title === 'Chat 1' ? 'today' : undefined,
      useActions: ctx => ({
        select, create: { label: 'sidebar.addProject', run: () => create(ctx.activeId) }
      }),
      Explorer: ({ ctx, select }) => ctx.branch.wrap('today', 'Today',
        <button data-review onClick={() => select('today')}>Today</button>)
    }
  }
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  try {
    await act(async () => root.render(<AppShell plugins={[plugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useTerminalsStore.setState({ sessions: [{ ...LOCAL_SESSION, updatedAtMs: Date.now() },
      { ...LOCAL_SESSION, updatedAtMs: Date.now(), sessionId: 'excluded', title: 'Unrelated' }] }))
    act(() => el.querySelector<HTMLElement>('.hb-resource__head [aria-expanded="false"]')!.click())
    const picker = el.querySelector('.hb-session-picker')
    expect(picker?.textContent).toContain('Chat 1')
    expect(picker?.textContent).not.toContain('Unrelated')
    act(() => el.querySelector<HTMLButtonElement>('[data-review]')!.click())
    act(() => el.querySelector<HTMLButtonElement>('.hb-workspace-sidebar__header :is(button, v-button)')!.click())
    expect(select).toHaveBeenCalledWith('today')
    expect(create).toHaveBeenCalledWith('today')
  } finally {
    act(() => root.unmount())
  }
})

it('keeps disclosure independent of resource selection and restores the prior layout after focus', async () => {
  const { emitSnapshot } = setupShellFixture()
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const click = (selector: string) => act(async () => el.querySelector<HTMLButtonElement>(selector)!.click())
  const expanded = () => Array.from(el.querySelectorAll('.hb-resource__head > :is(button, v-button):first-child'),
    button => button.getAttribute('aria-expanded'))
  try {
    await act(async () => root.render(<AppShell plugins={[botPlugin]} />))
    await act(async () => emitSnapshot({
      state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null,
      serverInfo: { authenticated: true, bootId: BOOT_1 }
    }))
    act(() => useWorkspacesStore.setState({ workspaces: [LOCAL_WS,
      { ...LOCAL_WS, name: 'Mobile', workspaceId: 'mobile' },
      { ...LOCAL_WS, name: 'Knowledge', workspaceId: 'knowledge' }] }))
    const choose = (n: number) => click('.hb-resource:nth-child(' + n + ') .hb-resource__head .hb-sidebar__item')
    await choose(2)
    await choose(3)
    expect(expanded()).toEqual(['false', 'false', 'false'])
    await click('.hb-resource__head > :is(button, v-button):first-child')
    await choose(2)
    expect(expanded()).toEqual(['true', 'false', 'false'])
    await click('.hb-resource:nth-child(2) .hb-resource__head > :is(button, v-button):first-child')
    await choose(2)
    expect(expanded()).toEqual(['true', 'true', 'false'])
    expect(el.querySelectorAll('.hb-session-area__empty .hb-dock-bar__leading v-button')).toHaveLength(1)
    await click('.hb-session-area__empty .hb-dock-bar__leading [aria-pressed=false]')
    expect(el.querySelector('.hb-sidebar')?.getAttribute('aria-hidden')).toBe('true')
    await click('.hb-session-area__empty .hb-dock-bar__leading [aria-pressed=true]')
    expect(el.querySelector('.hb-sidebar')?.getAttribute('aria-hidden')).toBe('false')
    expect(el.querySelector('.hb-workspace-sidebar')?.getAttribute('data-state')).toBe('open')
  } finally {
    act(() => root.unmount())
  }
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
