// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { agentPlugin } from '../../../../frontend/feature-agent/index.js'
import { botPlugin } from '../../../../frontend/feature-bot/index.js'
import { availableSettings, settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'

it('keeps full Bot settings parity on mobile, deduplicates memory into unified bot(tab="memory"), and preserves bot-notes alias', () => {
  const mobileSingleHost = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: true }
  const sections = [...settingsPlugin.settings, ...agentPlugin.settings, ...botPlugin.settings]
  expect(availableSettings(settingsPlugin.settings, mobileSingleHost).some((s) => s.target === 'bot')).toBe(false)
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
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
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
          conn={{ state: 'connected', wsUrl: '', error: null, serverInfo: null }}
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

it('consolidates Devices & Connections into the 2-section Hub & Trust page and offers management on mobile', () => {
  const mobileCtx = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: false }
  const desktopCtx = { remote: false, multiHost: false, canManageLan: true, hasPluginActions: false }
  const mobileSections = availableSettings(settingsPlugin.settings, mobileCtx)
  const desktopSections = availableSettings(settingsPlugin.settings, desktopCtx)
  expect(mobileSections.map((s) => s.id)).toEqual(['appearance', 'connection'])
  expect(desktopSections.map((s) => s.id)).toEqual(['appearance', 'connection'])

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={mobileSections}
          initial={{ section: 'nodes' }}
          remote={true}
          canManageLan={false}
          nodesPanel={<div data-testid="nodes-panel">Mesh UI</div>}
          onClose={() => {}}
          conn={{ state: 'connected', wsUrl: 'wss://hub.example.com/ws', error: null, serverInfo: null }}
          sources={{}}
        />
      )
    )
    const page = document.querySelector('.hb-pref-page:not([hidden])')
    expect(page?.querySelectorAll('.hb-pref-devices-stack > section')).toHaveLength(2)
    expect(page?.querySelector('[data-testid="nodes-panel"]')).not.toBeNull()
    expect(page?.querySelector('[data-testid="hub-authorized-browsers"]')).not.toBeNull()
    expect(page?.querySelector('[data-testid="hub-lan-card"]')).not.toBeNull()

    act(() =>
      root.render(
        <settingsPlugin.Center
          sections={desktopSections}
          initial={{ section: 'phone' }}
          remote={false}
          canManageLan={true}
          nodesPanel={<div data-testid="nodes-panel">Mesh UI</div>}
          onClose={() => {}}
          conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4311/ws', error: null, serverInfo: null }}
          sources={{}}
        />
      )
    )
    const desktopPage = document.querySelector('.hb-pref-page:not([hidden])')
    expect(desktopPage?.querySelectorAll('.hb-pref-devices-stack > section')).toHaveLength(2)
    expect(desktopPage?.querySelector('[data-testid="hub-lan-card"]')).not.toBeNull()
    expect(desktopPage?.querySelector('[data-testid="hub-official-card"]')).not.toBeNull()
    expect(desktopPage?.querySelector('[data-testid="hub-upstreams-section"]')).not.toBeNull()
    expect(desktopPage?.querySelector('[data-testid="nodes-panel"]')?.textContent).toBe('Mesh UI')
    expect(desktopPage?.querySelector('[data-testid="hub-authorized-browsers"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
