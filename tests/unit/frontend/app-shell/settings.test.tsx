// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { availableSettings, settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { botPlugin } from '../../../../frontend/app-shell/internal/bot-plugin.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'

it('keeps full Bot settings parity on mobile and opens every settings link on the requested Bot', () => {
  const mobileSingleHost = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: true }
  const sections = [...settingsPlugin.settings, ...botPlugin.settings]
  expect(availableSettings(settingsPlugin.settings, mobileSingleHost).some(s => s.target === 'bot')).toBe(false)
  const bot = availableSettings(sections, mobileSingleHost).filter(s => s.target === 'bot')
  expect(sections.some(s => 'target' in s && (s.target as string) === 'project')).toBe(false)
  expect(bot.map(s => s.id)).toEqual(['bot', 'bot-notes', 'bot-run'])
  const pages: SettingSection[] = bot.map(section => ({
    ...section, Page: ({target, tab}) => <output>{target}:{section.id}:{tab}</output>
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() => root.render(<settingsPlugin.Center sections={pages}
      initial={{section:'bot',target:'second',tab:'profile'}} onClose={() => {}}
      conn={{state:'connected', wsUrl:'', error:null, serverInfo:null}}
      sources={{bot:{placeholder:'prefs.chooseBot', current:'first',
        options:['first','second'].map(value => ({value,label:value}))}}} />))
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('nav button')]
    expect(buttons.map(button => {
      act(() => button.click())
      return document.querySelector('.hb-pref-page:not([hidden]) output')?.textContent
    })).toEqual([
      'second:bot:profile', 'second:bot:soul', 'second:bot:memory',
      'second:bot-notes:', 'second:bot-run:'
    ])
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('consolidates Devices & Connections into one 3-section page and shows read-only host notices on mobile', () => {
  const mobileCtx = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: false }
  const desktopCtx = { remote: false, multiHost: false, canManageLan: true, hasPluginActions: false }
  const mobileSections = availableSettings(settingsPlugin.settings, mobileCtx)
  const desktopSections = availableSettings(settingsPlugin.settings, desktopCtx)
  expect(mobileSections.map(s => s.id)).toEqual(['appearance', 'adapters', 'connection'])
  expect(desktopSections.map(s => s.id)).toEqual(['appearance', 'adapters', 'connection'])

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    // Legacy 'nodes' / 'phone' locations normalize directly to the unified 'connection' page.
    act(() => root.render(
      <settingsPlugin.Center
        sections={mobileSections}
        initial={{ section: 'nodes' }}
        remote={true}
        canManageLan={false}
        nodesPanel={<div data-testid="nodes-panel">Mesh UI</div>}
        onClose={() => {}}
        conn={{ state: 'connected', wsUrl: 'wss://host:4310/ws', error: null, serverInfo: null }}
        sources={{}}
      />
    ))
    const page = document.querySelector('.hb-pref-page:not([hidden])')
    expect(page?.querySelectorAll('.hb-pref-devices-stack > section')).toHaveLength(3)
    expect(page?.querySelector('[data-testid="nodes-panel"]')).toBeNull()
    expect(page?.querySelectorAll('.hb-banner')).toHaveLength(2)

    act(() => root.render(
      <settingsPlugin.Center
        sections={desktopSections}
        initial={{ section: 'phone' }}
        remote={false}
        canManageLan={false}
        nodesPanel={<div data-testid="nodes-panel">Mesh UI</div>}
        onClose={() => {}}
        conn={{ state: 'connected', wsUrl: 'ws://127.0.0.1:4300/ws', error: null, serverInfo: null }}
        sources={{}}
      />
    ))
    const desktopPage = document.querySelector('.hb-pref-page:not([hidden])')
    expect(desktopPage?.querySelector('[data-testid="nodes-panel"]')?.textContent).toBe('Mesh UI')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
