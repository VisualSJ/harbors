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
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'

it('keeps full Bot settings parity on mobile, deduplicates memory into unified bot(tab="memory"), and preserves bot-notes alias', () => {
  const mobileSingleHost = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: true }
  const sections = [
    ...workbenchPlugin.settings,
    ...connectionPlugin.settings,
    ...agentPlugin.settings,
    ...botPlugin.settings
  ]
  expect(settingsPlugin.settings).toEqual([])
  const bot = availableSettings(sections, mobileSingleHost).filter((s) => s.target === 'bot')
  expect(sections.some((s) => 'target' in s && (s.target as string) === 'project')).toBe(false)
  expect(bot.map((s) => s.id)).toEqual(['bot', 'bot-run'])
  const pages: SettingSection[] = bot.map((section) => ({
    ...section,
    Page: ({ target, tab }) => <output>{target}:{section.id}:{tab}</output>
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={pages}
          initial={{ section: 'bot', target: 'second', tab: 'profile' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={{
            bot: {
              placeholder: 'prefs.chooseBot',
              current: 'first',
              options: ['first', 'second'].map((value) => ({ value, label: value }))
            }
          }}
        />
      )
    )
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('nav button')]
    expect(
      buttons.map((button) => {
        act(() => button.click())
        return document.querySelector('.hb-pref-page:not([hidden]) output')?.textContent
      })
    ).toEqual([
      'second:bot:profile',
      'second:bot:soul',
      'second:bot:memory',
      'second:bot-run:'
    ])

    // Legacy 'bot-notes' deep link resolves cleanly to 'bot' with tab='memory'
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={pages}
          initial={{ section: 'bot-notes', target: 'second' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={{
            bot: {
              placeholder: 'prefs.chooseBot',
              current: 'first',
              options: ['first', 'second'].map((value) => ({ value, label: value }))
            }
          }}
        />
      )
    )
    expect(document.querySelector('.hb-pref-page:not([hidden]) output')?.textContent).toBe(
      'second:bot:memory'
    )
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('splits Devices & Connections into 3 focused tabs (access, nodes, devices) and resolves autostart/phone/nodes/devices aliases on desktop and mobile', () => {
  const mobileCtx = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: false }
  const desktopCtx = { remote: false, multiHost: false, canManageLan: true, hasPluginActions: false }
  const sections = [...workbenchPlugin.settings, ...connectionPlugin.settings]
  const mobileSections = availableSettings(sections, mobileCtx)
  const desktopSections = availableSettings(sections, desktopCtx)
  expect(mobileSections.map((s) => s.id)).toEqual(['appearance', 'connection'])
  expect(desktopSections.map((s) => s.id)).toEqual(['appearance', 'connection'])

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
    canManageLan: true,
    multiHost: false,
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
    act(() =>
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
    )
    const page = () => document.querySelector('.hb-pref-page:not([hidden])')!
    expect(page().querySelector('[data-testid="connection-tab-nodes"]')?.hasAttribute('hidden')).toBe(false)
    expect(page().querySelector('[data-testid="connection-tab-access"]')?.hasAttribute('hidden')).toBe(true)
    expect(page().querySelector('[data-testid="nodes-panel"]')).not.toBeNull()

    // 2. 'autostart' alias jumps directly to the Access & autostart tab
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={desktopSections}
          initial={{ section: 'autostart' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={hostSources}
        />
      )
    )
    expect(page().querySelector('[data-testid="connection-tab-access"]')?.hasAttribute('hidden')).toBe(false)
    expect(page().querySelector('[data-testid="hub-lan-card"]')).not.toBeNull()
    expect(page().querySelector('[data-testid="hub-official-card"]')).not.toBeNull()
    expect(page().querySelector('[data-testid="hub-upstreams-section"]')).not.toBeNull()

    // 3. 'devices' alias jumps directly to the Authorized devices tab
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={desktopSections}
          initial={{ section: 'devices' }}
          onClose={() => {}}
          conn={{ state: 'connected' }}
          sources={hostSources}
        />
      )
    )
    expect(page().querySelector('[data-testid="connection-tab-devices"]')?.hasAttribute('hidden')).toBe(false)
    expect(page().querySelector('[data-testid="hub-authorized-browsers"]')).not.toBeNull()
  } finally {
    resetConnectionRuntime()
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
