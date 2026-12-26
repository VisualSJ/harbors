import { setTheme as setElementTheme } from '@itharbors/ui-core'
import type { ITheme } from '@xterm/xterm'
import { useCallback, useSyncExternalStore } from 'react'

export type HarborTheme = 'dark' | 'warm'

const THEME_STORAGE_KEY = 'harbor.theme'
const DEFAULT_THEME: HarborTheme = 'dark'

type ThemeListener = (theme: HarborTheme) => void

let currentTheme: HarborTheme = DEFAULT_THEME
let initialized = false
const listeners = new Set<ThemeListener>()

function isHarborTheme(value: unknown): value is HarborTheme {
  return value === 'dark' || value === 'warm'
}

function readStoredTheme(): HarborTheme | null {
  if (typeof window === 'undefined') return null
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return isHarborTheme(stored) ? stored : null
  } catch {
    return null
  }
}

function writeStoredTheme(theme: HarborTheme): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

const THEME_COLOR_FALLBACKS: Readonly<Record<HarborTheme, string>> = {
  dark: '#19191c',
  warm: '#eceef2'
}

export function themeColorSchemeValue(theme: HarborTheme): 'light only' | 'dark' {
  return theme === 'warm' ? 'light only' : 'dark'
}

function syncColorSchemeMeta(scheme: 'light only' | 'dark'): void {
  if (typeof document === 'undefined') return
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'color-scheme'
    document.head?.appendChild(meta)
  }
  meta.content = scheme
}

export function syncThemeColorMeta(fallbackTheme?: HarborTheme): string {
  if (typeof document === 'undefined' || typeof window === 'undefined') return ''
  const root = document.documentElement
  const computed = window.getComputedStyle(root).getPropertyValue('--bg-app').trim()
  const resolvedTheme: HarborTheme = fallbackTheme
    ? fallbackTheme
    : isHarborTheme(root.dataset.theme)
      ? root.dataset.theme
      : currentTheme
  const color = computed || THEME_COLOR_FALLBACKS[resolvedTheme]
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head?.appendChild(meta)
  }
  meta.content = color
  return color
}

function applyThemeToDocument(theme: HarborTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const scheme = themeColorSchemeValue(theme)
  root.dataset.theme = theme
  setElementTheme(theme === 'warm' ? 'light' : 'dark')
  root.style.colorScheme = scheme
  syncColorSchemeMeta(scheme)
  const hasComputedBg =
    typeof window !== 'undefined' &&
    window.getComputedStyle(root).getPropertyValue('--bg-app').trim().length > 0
  syncThemeColorMeta(theme)
  if (!hasComputedBg && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      syncThemeColorMeta(currentTheme)
    })
  }
}

function notifyListeners(theme: HarborTheme): void {
  for (const listener of listeners) {
    listener(theme)
  }
}

export function initTheme(): HarborTheme {
  if (!initialized) {
    initialized = true
    const stored = readStoredTheme()
    if (stored) {
      currentTheme = stored
    } else if (typeof document !== 'undefined' && isHarborTheme(document.documentElement.dataset.theme)) {
      currentTheme = document.documentElement.dataset.theme
    } else {
      currentTheme = DEFAULT_THEME
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (event) => {
        if (event.key !== THEME_STORAGE_KEY) return
        if (!isHarborTheme(event.newValue) || event.newValue === currentTheme) return
        currentTheme = event.newValue
        applyThemeToDocument(currentTheme)
        notifyListeners(currentTheme)
      })
    }
  }

  applyThemeToDocument(currentTheme)
  return currentTheme
}

export function getTheme(): HarborTheme {
  if (!initialized) {
    return initTheme()
  }
  return currentTheme
}

export function setTheme(theme: HarborTheme): HarborTheme {
  if (!isHarborTheme(theme)) return currentTheme
  initialized = true
  const changed = currentTheme !== theme
  currentTheme = theme
  writeStoredTheme(theme)
  applyThemeToDocument(theme)
  if (changed) {
    notifyListeners(theme)
  }
  return currentTheme
}

export function toggleTheme(): HarborTheme {
  return setTheme(getTheme() === 'dark' ? 'warm' : 'dark')
}

export function subscribeTheme(listener: ThemeListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useHarborTheme(): {
  readonly theme: HarborTheme
  readonly setTheme: (next: HarborTheme) => void
  readonly toggleTheme: () => void
} {
  const theme = useSyncExternalStore(
    (onStoreChange) => subscribeTheme(() => onStoreChange()),
    getTheme,
    () => DEFAULT_THEME
  )

  const handleSetTheme = useCallback((next: HarborTheme) => {
    setTheme(next)
  }, [])

  const handleToggleTheme = useCallback(() => {
    toggleTheme()
  }, [])

  return {
    theme,
    setTheme: handleSetTheme,
    toggleTheme: handleToggleTheme
  }
}

const DARK_TERMINAL_THEME: Readonly<ITheme> = Object.freeze({
  background: '#0c1017',
  foreground: '#e2e8f0',
  cursor: '#58a6ff',
  cursorAccent: '#0c1017',
  selectionBackground: 'rgba(88, 166, 255, 0.28)',
  selectionForeground: '#f8fafc',
  black: '#1b2230',
  red: '#f07178',
  green: '#4fd18b',
  yellow: '#e8b954',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#3ec8d8',
  white: '#d6dde8',
  brightBlack: '#687790',
  brightRed: '#ff969b',
  brightGreen: '#7ee7ad',
  brightYellow: '#f6d482',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#7ae2ee',
  brightWhite: '#f4f7fb'
})

const WARM_TERMINAL_THEME: Readonly<ITheme> = Object.freeze({
  background: '#f8f5ec',
  foreground: '#1f1b16',
  cursor: '#1f6f6d',
  cursorAccent: '#f8f5ec',
  selectionBackground: 'rgba(31, 111, 109, 0.20)',
  selectionForeground: '#1f1b16',
  black: '#1f1b16',
  red: '#af3029',
  green: '#3e6b2c',
  yellow: '#9e6b05',
  blue: '#205ea6',
  magenta: '#8b3a6c',
  cyan: '#1d7069',
  white: '#6f675b',
  brightBlack: '#7c7264',
  brightRed: '#c94036',
  brightGreen: '#4f8238',
  brightYellow: '#b57d0c',
  brightBlue: '#2f72bd',
  brightMagenta: '#a34980',
  brightCyan: '#27857d',
  brightWhite: '#2c2720'
})

export function getTerminalTheme(theme: HarborTheme): ITheme {
  return theme === 'warm' ? { ...WARM_TERMINAL_THEME } : { ...DARK_TERMINAL_THEME }
}
