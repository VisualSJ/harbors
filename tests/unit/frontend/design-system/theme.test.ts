// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  getTerminalTheme,
  getTheme,
  initTheme,
  setTheme,
  subscribeTheme,
  syncThemeColorMeta,
  themeColorSchemeValue,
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
    window.localStorage.removeItem('harbor.theme')
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.style.removeProperty('--bg-app')
    expect(initTheme()).toBe('dark')
    expect(getTheme()).toBe('dark')

    const seen: string[] = []
    const unsub = subscribeTheme((next) => seen.push(next))

    expect(setTheme('warm')).toBe('warm')
    expect(getTheme()).toBe('warm')
    expect(document.documentElement.style.colorScheme).toBe('light only')
    expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      'light only'
    )
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#eceef2'
    )

    expect(toggleTheme()).toBe('dark')
    expect(getTheme()).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      'dark'
    )
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#19191c'
    )

    unsub()
    expect(seen).toEqual(['warm', 'dark'])
    expect(themeColorSchemeValue('warm')).toBe('light only')
    expect(themeColorSchemeValue('dark')).toBe('dark')
    expect(syncThemeColorMeta('warm')).toBe('#eceef2')
    expect(syncThemeColorMeta('dark')).toBe('#19191c')
  })

  it('synchronizes color-scheme (light only) and first-paint theme-color fallback in theme-init.js and tokens.css 4-color status palette', () => {
    const initScript = readFileSync(
      resolve(process.cwd(), 'frontend/public/theme-init.js'),
      'utf8'
    )
    document.head.innerHTML =
      '<meta name="color-scheme" content="dark" /><meta name="theme-color" content="#19191c" />'
    window.localStorage.setItem('harbor.theme', 'warm')
    runInNewContext(initScript, { window, document })

    expect(document.documentElement.dataset.theme).toBe('warm')
    expect(document.documentElement.style.colorScheme).toBe('light only')
    expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      'light only'
    )
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#eceef2'
    )

    window.localStorage.setItem('harbor.theme', 'dark')
    runInNewContext(initScript, { window, document })
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content).toBe(
      'dark'
    )
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      '#19191c'
    )
    window.localStorage.removeItem('harbor.theme')

    const tokensCss = readFileSync(
      resolve(process.cwd(), 'frontend/design-system/internal/tokens.css'),
      'utf8'
    )
    expect(tokensCss).toContain('color-scheme: light only;')
    // Dark 4-color alignment: running == idle (#34d399), waiting == warning (#f59e0b)
    expect(tokensCss).toContain('--status-idle: #34d399;')
    expect(tokensCss).toContain('--status-running: #34d399;')
    expect(tokensCss).toContain('--status-warning: #f59e0b;')
    expect(tokensCss).toContain('--status-waiting: #f59e0b;')
    // Warm 4-color alignment: running == idle (#2d7a47), waiting == warning (#b86b09)
    expect(tokensCss).toContain('--status-idle: #2d7a47;')
    expect(tokensCss).toContain('--status-running: #2d7a47;')
    expect(tokensCss).toContain('--status-warning: #b86b09;')
    expect(tokensCss).toContain('--status-waiting: #b86b09;')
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
