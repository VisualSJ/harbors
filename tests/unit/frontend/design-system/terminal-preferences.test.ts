import { expect, it } from 'vitest'
import { parseTerminalPreferences, DEFAULT_TERMINAL_PREFERENCES, TERMINAL_FONTS } from '../../../../frontend/design-system/internal/terminal-preferences.js'

it('restores valid terminal preferences and falls back for unsupported values or broken storage', () => {
  for (const raw of [null, '{', 'null', '{"fontFamily":"url(invalid)","fontSize":999,"palette":"custom"}']) {
    expect(parseTerminalPreferences(raw)).toEqual(DEFAULT_TERMINAL_PREFERENCES)
  }
  const prefs = { fontFamily: TERMINAL_FONTS.Menlo, fontSize: 20, palette: 'dark' }
  expect(parseTerminalPreferences(JSON.stringify(prefs))).toEqual(prefs)
})
