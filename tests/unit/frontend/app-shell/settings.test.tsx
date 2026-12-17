// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { availableSettings, settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { botPlugin } from '../../../../frontend/app-shell/internal/bot-plugin.js'
import type { SettingSection } from '../../../../frontend/plugin-api/index.js'

it('keeps Bot notes with the plugin and opens every settings link on the requested Bot', () => {
  const context = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: true }
  const sections = [...settingsPlugin.settings, ...botPlugin.settings]
  expect(availableSettings(settingsPlugin.settings, context).some(s => s.target === 'bot')).toBe(false)
  expect(availableSettings(sections, context).some(s => s.id === 'bot-notes')).toBe(false)
  const bot = availableSettings(sections, { ...context, multiHost: true }).filter(s => s.target === 'bot')
  expect(bot.map(s => s.id)).toEqual(['bot', 'bot-notes', 'bot-run', 'worker'])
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
      'second:bot-notes:', 'second:bot-run:', 'second:worker:'
    ])
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
