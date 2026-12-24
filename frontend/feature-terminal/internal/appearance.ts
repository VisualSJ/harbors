import type { Terminal } from '@xterm/xterm'
import { getTerminalTheme, type HarborTheme } from '../../design-system/index.js'
import type { TerminalPreferences } from './terminal-preferences.js'

export function terminalAppearance({ fontFamily, fontSize, palette }: TerminalPreferences, theme: HarborTheme) {
  return { fontFamily, fontSize, theme: getTerminalTheme(palette === 'auto' ? theme : palette) }
}

export function updateTerminalAppearance(
  terminal: Pick<Terminal, 'options'>,
  next: ReturnType<typeof terminalAppearance>,
  scheduleFit: () => void
) {
  const { options } = terminal
  options.theme = next.theme
  if (options.fontFamily === next.fontFamily && options.fontSize === next.fontSize) return
  options.fontFamily = next.fontFamily
  options.fontSize = next.fontSize
  scheduleFit()
}
