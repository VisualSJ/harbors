import { useSyncExternalStore } from 'react'

export const TERMINAL_FONTS = {
  default: "'JetBrains Mono', 'SF Mono', 'Berkeley Mono', Menlo, Monaco, Consolas, monospace",
  Menlo: 'Menlo, Monaco, monospace',
  Monaco: 'Monaco, Menlo, monospace',
  Consolas: 'Consolas, monospace',
  'Courier New': '"Courier New", monospace',
  monospace: 'monospace'
} as const

export interface TerminalPreferences {
  readonly fontFamily: string
  readonly fontSize: number
  readonly palette: 'auto' | 'dark' | 'warm'
}
export const DEFAULT_TERMINAL_PREFERENCES: TerminalPreferences = {
  fontFamily: TERMINAL_FONTS.default, fontSize: 13, palette: 'auto'
}

const KEY = 'harbor.terminal.v1'
const listeners = new Set<() => void>()
let current: TerminalPreferences | undefined

export function parseTerminalPreferences(raw: string | null): TerminalPreferences {
  if (!raw) return DEFAULT_TERMINAL_PREFERENCES
  try {
    const data = JSON.parse(raw)
    return {
      fontFamily: Object.values(TERMINAL_FONTS).find(f => f === data?.fontFamily) ?? TERMINAL_FONTS.default,
      fontSize: Number.isInteger(data?.fontSize) && data.fontSize >= 10 && data.fontSize <= 24
        ? data.fontSize : DEFAULT_TERMINAL_PREFERENCES.fontSize,
      palette: data?.palette === 'dark' || data?.palette === 'warm' ? data.palette : 'auto'
    }
  } catch { return DEFAULT_TERMINAL_PREFERENCES }
}

function snapshot() {
  if (!current) {
    try { current = parseTerminalPreferences(window.localStorage.getItem(KEY)) }
    catch { current = DEFAULT_TERMINAL_PREFERENCES }
  }
  return current
}
function publish(next: TerminalPreferences) {
  current = next
  for (const listener of listeners) listener()
}
function onStorage(event: StorageEvent) {
  if (event.key === KEY || event.key === null) publish(parseTerminalPreferences(event.newValue))
}
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener('storage', onStorage)
    current = undefined
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) window.removeEventListener('storage', onStorage)
  }
}
export function setTerminalPreferences(patch: Partial<TerminalPreferences>) {
  const next = parseTerminalPreferences(JSON.stringify({ ...snapshot(), ...patch }))
  try { window.localStorage.setItem(KEY, JSON.stringify(next)) } catch { /* in-memory settings still work */ }
  publish(next)
}
export function useTerminalPreferences(): TerminalPreferences {
  return useSyncExternalStore(subscribe, snapshot, () => DEFAULT_TERMINAL_PREFERENCES)
}
