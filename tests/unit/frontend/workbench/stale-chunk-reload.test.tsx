// @vitest-environment happy-dom
import { act, useEffect, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquireUnloadProtection,
  installVitePreloadErrorRecovery,
  isDynamicChunkLoadError,
  PluginBoundary,
  resetChunkReloadStateForTest,
  setChunkReloadHandlerForTest,
  tryAutoReloadForStaleChunk,
  setLocale
} from '../../../../frontend/design-system/index.js'
import {
  useWorkbench,
  type PanelContext,
  type Resource,
  type WorkbenchPlugin
} from '../../../../frontend/workbench/index.js'

const CHAT_RESOURCE: Resource = {
  kind: 'structured',
  workspaceId: 'ws-1',
  sessionId: 'sess-29',
  tabScope: 'bot:rd',
  title: '#29'
}

function Harness({
  plugin,
  resources,
  openSessionId
}: {
  readonly plugin: WorkbenchPlugin
  readonly resources: readonly Resource[]
  readonly openSessionId?: string
}) {
  const wb = useWorkbench([plugin], {
    workspaceId: 'ws-1',
    resources,
    storageKey: 'test-stale-chunk',
    connectionKey: 'local'
  })
  useEffect(() => {
    if (openSessionId) wb.openSession(openSessionId)
  }, [openSessionId, wb])
  return <div data-testid="surface">{wb.panel}</div>
}

describe('stale dynamic chunk recovery & refresh fallback', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    resetChunkReloadStateForTest()
    localStorage.clear()
    sessionStorage.clear()
    setLocale('zh')
  })

  afterEach(() => {
    resetChunkReloadStateForTest()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('classifies standard browser & Vite dynamic chunk errors accurately and ignores offline state', () => {
    expect(
      isDynamicChunkLoadError(
        new TypeError(
          'Failed to fetch dynamically imported module: http://127.0.0.1:4310/assets/feature-agent-chat-old.js'
        )
      )
    ).toBe(true)
    expect(isDynamicChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true)
    expect(
      isDynamicChunkLoadError(new TypeError('error loading dynamically imported module'))
    ).toBe(true)
    expect(
      isDynamicChunkLoadError(new Error('Unable to preload CSS for /assets/feature-agent-chat.css'))
    ).toBe(true)
    expect(isDynamicChunkLoadError(new Error('Unexpected database timeout'))).toBe(false)

    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(
      isDynamicChunkLoadError(
        new TypeError('Failed to fetch dynamically imported module: /assets/x.js')
      )
    ).toBe(false)
  })

  it('requires persistent cooldown storage before reloading', () => {
    const reload = vi.fn()
    setChunkReloadHandlerForTest(reload)
    vi.stubGlobal('sessionStorage', undefined)
    expect(tryAutoReloadForStaleChunk()).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('auto-reloads at most once within cooldown when unprotected, then shows explicit refresh empty state', async () => {
    const reloads = vi.fn()
    setChunkReloadHandlerForTest(reloads)

    const plugin: WorkbenchPlugin = {
      id: 'harbor.chat',
      label: 'nav.agentChat',
      panels: [
        {
          id: 'chat.viewer',
          kind: 'structured',
          commandId: 'chat.open',
          menu: { id: 'chat.sessions', label: 'nav.agentChat' },
          load: async () => {
            throw new TypeError(
              'Failed to fetch dynamically imported module: http://127.0.0.1:4310/assets/feature-agent-chat-OLD.js'
            )
          }
        }
      ]
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Harness plugin={plugin} resources={[CHAT_RESOURCE]} openSessionId="sess-29" />)
      })
      await vi.waitFor(() => expect(reloads).toHaveBeenCalledTimes(1))
      expect(container.textContent).toContain('当前站点已更新前端版本，刷新页面后即可打开Agent 对话')
      expect(container.textContent).toContain('刷新页面')
      expect(container.textContent).not.toContain('无法打开Agent 对话')

      // Mounting another panel hitting a stale chunk inside the 15s anti-loop window MUST NOT auto-reload again
      const container2 = document.createElement('div')
      document.body.appendChild(container2)
      const root2 = createRoot(container2)
      try {
        await act(async () => {
          root2.render(
            <Harness plugin={plugin} resources={[CHAT_RESOURCE]} openSessionId="sess-29" />
          )
        })
        await vi.waitFor(() =>
          expect(container2.textContent).toContain('当前站点已更新前端版本')
        )
        expect(reloads).toHaveBeenCalledTimes(1)

        // Manual click on [刷新页面] triggers reload explicitly
        const refreshBtn = container2.querySelector('v-button')
        expect(refreshBtn?.textContent).toBe('刷新页面')
        await act(async () => {
          refreshBtn?.click()
        })
        expect(reloads).toHaveBeenCalledTimes(2)
      } finally {
        await act(async () => root2.unmount())
        container2.remove()
      }
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('does not auto-reload when active unload protection exists (unsaved settings or uploading files)', async () => {
    const reloads = vi.fn()
    setChunkReloadHandlerForTest(reloads)
    const release = acquireUnloadProtection()

    const plugin: WorkbenchPlugin = {
      id: 'harbor.chat',
      label: 'nav.agentChat',
      panels: [
        {
          id: 'chat.viewer',
          kind: 'structured',
          commandId: 'chat.open',
          menu: { id: 'chat.sessions', label: 'nav.agentChat' },
          load: async () => {
            throw new TypeError('Importing a module script failed.')
          }
        }
      ]
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Harness plugin={plugin} resources={[CHAT_RESOURCE]} openSessionId="sess-29" />)
      })
      await vi.waitFor(() =>
        expect(container.textContent).toContain('当前站点已更新前端版本，刷新页面后即可打开Agent 对话')
      )
      expect(reloads).not.toHaveBeenCalled()
    } finally {
      release()
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('keeps standard retry behavior for non-chunk load failures and render exceptions', async () => {
    const reloads = vi.fn()
    setChunkReloadHandlerForTest(reloads)
    let attempts = 0

    const RecoveredPanel: ComponentType<PanelContext> = () => <div>Recovered Chat #29</div>
    const plugin: WorkbenchPlugin = {
      id: 'harbor.chat',
      label: 'nav.agentChat',
      panels: [
        {
          id: 'chat.viewer',
          kind: 'structured',
          commandId: 'chat.open',
          menu: { id: 'chat.sessions', label: 'nav.agentChat' },
          load: async () => {
            attempts += 1
            if (attempts === 1) throw new Error('Transient local error')
            return RecoveredPanel
          }
        }
      ]
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<Harness plugin={plugin} resources={[CHAT_RESOURCE]} openSessionId="sess-29" />)
      })
      await vi.waitFor(() => expect(container.textContent).toContain('无法打开Agent 对话'))
      expect(reloads).not.toHaveBeenCalled()

      const retryBtn = Array.from(container.querySelectorAll('v-button')).find(
        (b) => b.textContent === '重试'
      )
      expect(retryBtn).toBeDefined()
      await act(async () => {
        retryBtn?.click()
      })
      await vi.waitFor(() => expect(container.textContent).toContain('Recovered Chat #29'))
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('recovers PluginBoundary staleChunkFallback and vite:preloadError events', async () => {
    const reloads = vi.fn()
    setChunkReloadHandlerForTest(reloads)

    const cleanup = installVitePreloadErrorRecovery(window)
    const preloadEvent = new CustomEvent('vite:preloadError', {
      cancelable: true,
      detail: undefined
    }) as CustomEvent & { payload?: unknown }
    preloadEvent.payload = new TypeError('Failed to fetch dynamically imported module: /assets/a.js')
    window.dispatchEvent(preloadEvent)
    expect(preloadEvent.defaultPrevented).toBe(true)
    expect(reloads).toHaveBeenCalledTimes(1)
    cleanup()

    const BrokenLazyChild = (): never => {
      throw new TypeError('Failed to fetch dynamically imported module: /assets/TaskCenter-old.js')
    }
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <PluginBoundary
            fallback={<div>Generic failure</div>}
            staleChunkFallback={<div>Stale chunk refresh prompt</div>}
          >
            <BrokenLazyChild />
          </PluginBoundary>
        )
      })
      expect(container.textContent).toContain('Stale chunk refresh prompt')
      // Cooldown prevents second auto-reload
      expect(reloads).toHaveBeenCalledTimes(1)
    } finally {
      spyErr.mockRestore()
      await act(async () => root.unmount())
      container.remove()
    }
  })
})
