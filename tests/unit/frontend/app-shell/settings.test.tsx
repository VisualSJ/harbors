// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { workbenchPlugin } from '../../../../frontend/app-shell/index.js'
import { agentPlugin } from '../../../../frontend/feature-agent/index.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { connectionPlugin } from '../../../../frontend/feature-connection/index.js'
import { availableSettings, settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { NodesContext, publishConnectionRuntime, resetConnectionRuntime } from '../../../../frontend/state-connection/index.js'
import { botHomeLink } from '../../../../frontend/app-shell/internal/navigation.js'

it('keeps object editors out of global settings on both desktop and mobile', () => {
  const sections = [
    ...workbenchPlugin.settings, ...connectionPlugin.settings, ...agentPlugin.settings, ...botPlugin.settings
  ]
  for (const remote of [true, false]) {
    expect(availableSettings(sections, { remote }).some(s => s.target === 'bot')).toBe(false)
  }
})

it('routes saved Bot locations to the editor on the original Bot home', () => {
  for (const [section, tab, editor] of [
    ['bot', 'profile', 'profile'], ['bot', 'soul', 'soul'], ['bot', 'memory', 'memory'],
    ['bot-notes', undefined, 'memory'], ['bot-run', undefined, 'run']
  ] as const) {
    expect(botHomeLink({ section, tab, target: 'second' })).toEqual({ target: 'second', editor })
  }
  expect(botHomeLink({ section: 'appearance' })).toBeUndefined()
})

it('splits Devices & Connections into two tabs (nodes, access) and resolves autostart/phone/nodes/devices aliases on desktop and mobile', async () => {
  const mobileCtx = { remote: true }
  const desktopCtx = { remote: false }
  const sections = [...workbenchPlugin.settings, ...connectionPlugin.settings]
  const mobileSections = availableSettings(sections, mobileCtx)
  const desktopSections = availableSettings(sections, desktopCtx)
  expect(mobileSections.map((s) => s.id)).toEqual(['appearance', 'autostart', 'connection'])
  expect(desktopSections.map((s) => s.id)).toEqual(['appearance', 'autostart', 'connection'])

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const nodeStatus = {
    pairingVersion: 3 as const,
    enabled: true,
    discovery: false,
    nodeId: 'a'.repeat(64),
    name: 'Studio Mac',
    port: 8787,
    hosts: ['192.168.1.10'],
    nearby: [],
    peers: []
  }
  const hostSources = {
    host: {
      placeholder: 'prefs.targetHost' as const,
      current: '',
      hideWhenSingle: true,
      options: [{ value: '', label: 'Studio Mac' }]
    }
  }
  publishConnectionRuntime({
    conn: { state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null },
    remote: false,
    connectionKey: 'boot-1',
    localName: 'Studio Mac',
    writableHosts: [],
    nodes: {
      targetHost: '',
      status: nodeStatus,
      error: '',
      linkState: 'connected',
      preferred: '',
      changed: () => {}
    },
    catalogItems: {}
  })

  try {
    // 1. 'nodes' alias jumps directly to the Multi-host mesh tab
    await act(async () => {
      root.render(
        <NodesContext.Provider
          value={{
            targetHost: '',
            status: nodeStatus,
            error: '',
            linkState: 'connected',
            preferred: '',
            changed: () => {}
          }}
        >
          <settingsPlugin.Center
            sections={mobileSections}
            initial={{ section: 'nodes' }}
            onClose={() => {}}
            conn={{ state: 'connected' }}
            sources={hostSources}
          />
        </NodesContext.Provider>
      )
      await Promise.resolve()
    })
    const page = () => document.querySelector('.hb-pref-page:not([hidden])')!
    expect(page().querySelector('[data-testid="connection-tab-nodes"]')?.hasAttribute('hidden')).toBe(false)
    expect(page().querySelector('[data-testid="connection-tab-access"]')?.hasAttribute('hidden')).toBe(true)
    expect(page().querySelector('[data-testid="nodes-panel"]')).not.toBeNull()

    // 2. 'autostart' opens the dedicated general setting
    await act(async () => {
      root.render(
        <settingsPlugin.Center
          sections={desktopSections}
          initial={{ section: 'autostart' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={hostSources}
        />
      )
      await Promise.resolve()
    })
    expect(page().querySelector('[data-autostart-card]')).not.toBeNull()

    // 3. 'devices' alias opens Remote access with authorized browsers
    await act(async () => {
      root.render(
        <settingsPlugin.Center
          sections={desktopSections}
          initial={{ section: 'devices' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={hostSources}
        />
      )
      await Promise.resolve()
    })
    expect(page().querySelector('[data-testid="connection-tab-access"]')?.hasAttribute('hidden')).toBe(false)
    await act(async () => {
      page().querySelector<HTMLElement>('.hb-disclosure__trigger')!.click()
    })
    expect(page().querySelector('[data-testid="hub-lan-card"]')).not.toBeNull()
    expect(page().querySelector('[data-testid="hub-official-card"]')).not.toBeNull()
    expect(page().querySelector('[data-testid="hub-upstreams-section"]')).not.toBeNull()

    expect(page().querySelector('[data-testid="hub-authorized-browsers"]')).not.toBeNull()
  } finally {
    resetConnectionRuntime()
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
