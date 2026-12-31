// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import {
  DEFAULT_TERMINAL_PREFERENCES,
  TERMINAL_FONTS,
  TerminalPreview,
  parseTerminalPreferences,
  setTerminalPreferences,
  terminalPlugin,
  terminalSection
} from '../../../../frontend/feature-terminal/index.js'

afterEach(() => {
  localStorage.clear()
  setTerminalPreferences(DEFAULT_TERMINAL_PREFERENCES)
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('restores valid terminal preferences and falls back for unsupported values or broken storage', () => {
  for (const raw of [
    null,
    '{',
    'null',
    '{"fontFamily":"url(invalid)","fontSize":999,"palette":"custom"}'
  ]) {
    expect(parseTerminalPreferences(raw)).toEqual(DEFAULT_TERMINAL_PREFERENCES)
  }
  const prefs = { fontFamily: TERMINAL_FONTS.Menlo, fontSize: 20, palette: 'dark' }
  expect(parseTerminalPreferences(JSON.stringify(prefs))).toEqual(prefs)
})

it('exports full harbor.terminal plugin and renders live TerminalPreview with reset support', () => {
  expect(terminalPlugin.id).toBe('harbor.terminal')
  expect(terminalPlugin.settings).toEqual([terminalSection])
  expect(terminalPlugin.panels[0]?.kind).toBe('pty')

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    act(() => {
      setTerminalPreferences({ fontSize: 19, fontFamily: TERMINAL_FONTS.Monaco })
      root.render(<TerminalPreview />)
    })
    const sample = document.querySelector<HTMLElement>('.hb-terminal-sample')!
    expect(sample).not.toBeNull()
    expect(sample.style.fontSize).toBe('19px')

    const resetBtn = document.querySelector<HTMLButtonElement>('.hb-pref-actions :is(button, v-button)')!
    act(() => resetBtn.click())
    expect(sample.style.fontSize).toBe(`${DEFAULT_TERMINAL_PREFERENCES.fontSize}px`)
  } finally {
    act(() => root.unmount())
  }
})
