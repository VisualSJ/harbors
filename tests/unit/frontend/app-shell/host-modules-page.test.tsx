// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHOD, type PluginStatus } from '@harbor/contracts'
import {
  HostModulesPage,
  projectHostBusinessModules,
  subscribeLocalHostModules
} from '../../../../frontend/app-shell/internal/HostModulesPage.js'
import { t } from '../../../../frontend/design-system/index.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useTaskList } from '../../../../frontend/state-tasks/index.js'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function TaskProbe({ active }: { readonly active: boolean }) {
  const feed = useTaskList(active)
  return (
    <div>
      <span data-testid="task-error">{feed.loadError}</span>
      <span data-testid="task-count">{feed.rows.length}</span>
    </div>
  )
}

describe('HostModulesPage & task/bot disable synchronization', () => {
  it('toggles task/bot host modules via daemon.plugins and broadcasts projected local state', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const initialRows: PluginStatus[] = [
      {
        id: 'task',
        revision: 'builtin',
        rollback: false,
        business: { version: 1, enabled: true, generation: 'gen-1', execution: 1 }
      },
      {
        id: 'bot',
        revision: 'builtin',
        rollback: false,
        business: { version: 1, enabled: true, generation: 'gen-1', execution: 1 }
      }
    ]
    const disabledTaskRows: PluginStatus[] = [
      {
        id: 'task',
        revision: 'builtin',
        rollback: false,
        business: { version: 1, enabled: false, generation: 'gen-2', execution: null }
      },
      initialRows[1]!
    ]

    expect(projectHostBusinessModules(initialRows)).toEqual({ task: true, bot: true })
    expect(projectHostBusinessModules(disabledTaskRows)).toEqual({ task: false, bot: true })

    const callHostSpy = vi
      .spyOn(sharedProtocolClient, 'callHost')
      .mockResolvedValueOnce({ ok: true, value: initialRows })
      .mockResolvedValueOnce({ ok: true, value: disabledTaskRows })

    const updates: Array<{ readonly task: boolean; readonly bot: boolean }> = []
    const unsub = subscribeLocalHostModules((m) => updates.push(m))

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<HostModulesPage target="" close={() => {}} status={() => {}} />)
      })

      expect(callHostSpy).toHaveBeenCalledWith('', RPC_METHOD.DAEMON_PLUGINS, {
        action: 'status',
        businessVersion: 1
      })
      expect(updates.at(-1)).toEqual({ task: true, bot: true })

      const taskRow = document.querySelector('[data-testid="host-module-row-task"]')!
      const disableBtn = [...taskRow.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')].find((b) =>
        b.textContent?.includes(t('plugins.disable'))
      )!
      await act(async () => disableBtn.click())

      expect(callHostSpy).toHaveBeenCalledWith('', RPC_METHOD.DAEMON_PLUGINS, {
        action: 'setEnabled',
        id: 'task',
        revision: 'builtin',
        businessVersion: 1,
        generation: 'gen-1',
        enabled: false
      })
      expect(updates.at(-1)).toEqual({ task: false, bot: true })
    } finally {
      unsub()
      act(() => root.unmount())
    }
  })

  it('stops task.list polling and suppresses red error banner when task module is disabled on host', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({
      state: 'connected',
      wsUrl: 'ws://127.0.0.1:4311',
      error: null,
      serverInfo: null
    })
    vi.spyOn(sharedProtocolClient, 'onConnectionState').mockReturnValue(() => {})
    vi.spyOn(sharedProtocolClient, 'onServerEvent').mockReturnValue(() => {})

    const callHostSpy = vi.spyOn(sharedProtocolClient, 'callHost').mockResolvedValue({
      ok: false,
      error: { code: 'UNAVAILABLE', message: 'Task management is disabled on this host' }
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(<TaskProbe active />)
      })
      expect(callHostSpy).toHaveBeenCalledTimes(1)
      expect(document.querySelector('[data-testid="task-error"]')?.textContent).toBe('')

      // Advance timer across multiple 4s poll ticks -> zero further task.list calls while disabled!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16_000)
      })
      expect(callHostSpy).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      vi.useRealTimers()
    }
  })
})
