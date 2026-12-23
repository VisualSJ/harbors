// @vitest-environment happy-dom
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hostKey, ok, RPC_METHOD, type BotRecord, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'
import { AppShell, type ShellPlugin } from '../../../../frontend/app-shell/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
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
    return ok({})
  })
  vi.spyOn(sharedProtocolClient, 'request').mockResolvedValue(
    ok({ rows: [], codex: [], modelOptions: [] } as never)
  )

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
  it('keeps main interactive, preserves mounted PluginPage and activePage, delays weak reconnect pill by 1.5s, and resets only on daemon bootId change', async () => {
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

      // Immediately after disconnect: main is NOT inert, plugin page stays mounted & visible, NO reconnect notice yet (< 1.5s)
      expect(main.hasAttribute('inert')).toBe(false)
      expect(pageMountCount).toBe(1)
      expect(container.querySelector('.hb-page-frame')?.hasAttribute('hidden')).toBe(false)
      expect(container.querySelector('[data-testid="reconnect-notice"]')).toBeNull()

      // At 1499ms: still silent!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_499)
      })
      expect(container.querySelector('[data-testid="reconnect-notice"]')).toBeNull()

      // At 1500ms: non-intrusive weak reconnect pill appears
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(container.querySelector('[data-testid="reconnect-notice"]')).not.toBeNull()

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
    expect(current().value).toBe('terminal draft')
  } finally {
    act(() => root.unmount())
  }
})
