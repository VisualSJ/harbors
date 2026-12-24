import { expect, it, vi } from 'vitest'
import { getTerminalTheme } from '../../../../frontend/design-system/index.js'
import { terminalAppearance, updateTerminalAppearance } from '../../../../frontend/feature-terminal/internal/appearance.js'
import { DEFAULT_TERMINAL_PREFERENCES, TERMINAL_FONTS } from '../../../../frontend/feature-terminal/internal/terminal-preferences.js'

it('follows the app theme only in automatic mode without refitting or changing input ownership', () => {
  const terminal = { options: { ...terminalAppearance(DEFAULT_TERMINAL_PREFERENCES, 'dark'), disableStdin: true } }
  const fit = vi.fn()
  updateTerminalAppearance(terminal, terminalAppearance(DEFAULT_TERMINAL_PREFERENCES, 'warm'), fit)
  expect(terminal.options.theme).toEqual(getTerminalTheme('warm'))
  const pinned = { ...DEFAULT_TERMINAL_PREFERENCES, palette: 'dark' as const }
  updateTerminalAppearance(terminal, terminalAppearance(pinned, 'warm'), fit)
  expect(terminal.options.theme).toEqual(getTerminalTheme('dark'))
  expect(terminal.options.disableStdin).toBe(true)
  expect(fit).not.toHaveBeenCalled()
})

it('applies both font settings to an existing terminal before scheduling a single fit', () => {
  const terminal = { options: terminalAppearance(DEFAULT_TERMINAL_PREFERENCES, 'dark') }
  const next = terminalAppearance({
    fontSize: 18, fontFamily: TERMINAL_FONTS.Menlo, palette: 'auto'
  }, 'dark')
  const fit = vi.fn(() => expect(terminal.options).toEqual(next))
  updateTerminalAppearance(terminal, next, fit)
  updateTerminalAppearance(terminal, next, fit)
  expect(fit).toHaveBeenCalledTimes(1)
})
