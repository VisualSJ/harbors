import { describe, expect, it } from 'vitest'
import {
  getTerminalTheme,
  getTheme,
  initTheme,
  setTheme,
  subscribeTheme,
  toggleTheme
} from '../../../../frontend/design-system/internal/theme.js'

const ANSI_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite'
] as const

describe('design-system theme controller', () => {
  it('initializes to dark by default and switches cleanly between dark and warm', () => {
    expect(initTheme()).toBe('dark')
    expect(getTheme()).toBe('dark')

    const seen: string[] = []
    const unsub = subscribeTheme((next) => seen.push(next))

    expect(setTheme('warm')).toBe('warm')
    expect(getTheme()).toBe('warm')
    expect(toggleTheme()).toBe('dark')
    expect(getTheme()).toBe('dark')

    unsub()
    expect(seen).toEqual(['warm', 'dark'])
  })

  it('provides complete distinct 16-color xterm themes for dark and warm modes', () => {
    const dark = getTerminalTheme('dark')
    const warm = getTerminalTheme('warm')

    for (const key of ANSI_KEYS) {
      expect(typeof dark[key]).toBe('string')
      expect(typeof warm[key]).toBe('string')
      expect((dark[key] as string).length).toBeGreaterThan(0)
      expect((warm[key] as string).length).toBeGreaterThan(0)
    }

    expect(dark.background).toBe('#0c1017')
    expect(warm.background).toBe('#f8f5ec')
    expect(dark.background).not.toBe(warm.background)
    expect(dark.foreground).not.toBe(warm.foreground)
    // Ensure copies are returned so mutations do not leak across instances
    dark.background = '#000000'
    expect(getTerminalTheme('dark').background).toBe('#0c1017')
  })
})
