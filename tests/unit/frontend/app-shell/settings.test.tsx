// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { availableSettings, settingsPlugin } from '../../../../frontend/feature-settings/index.js'
import { botPlugin } from '../../../../frontend/app-shell/internal/bot-plugin.js'
import { ResourceSettings } from '../../../../frontend/app-shell/internal/WorkspaceSidebar.js'

it('keeps Bot notes with the plugin and uses its tabs and access rules in the sidebar', () => {
  const context = { remote: true, multiHost: false, canManageLan: false, hasPluginActions: true }
  const sections = [...settingsPlugin.settings, ...botPlugin.settings]
  expect(availableSettings(settingsPlugin.settings, context).some(s => s.target === 'bot')).toBe(false)
  expect(availableSettings(sections, context).some(s => s.id === 'bot-notes')).toBe(false)
  const bot = availableSettings(sections, { ...context, multiHost: true }).filter(s => s.target === 'bot')
  expect(bot.map(s => s.id)).toEqual(['bot', 'bot-notes', 'bot-run', 'worker'])
  const open = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() => root.render(<ResourceSettings description="" sections={bot} open={open}>{null}</ResourceSettings>))
    act(() => document.querySelectorAll('button').forEach(button => button.click()))
    expect(open.mock.calls).toEqual([
      ['bot','profile'], ['bot','soul'], ['bot','memory'], ['bot-notes',undefined], ['bot-run'], ['worker',undefined]
    ])
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
