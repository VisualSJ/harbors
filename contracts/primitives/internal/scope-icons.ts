export const SCOPE_ICON_KEYS = [
  'anchor',
  'bot',
  'terminal',
  'cpu',
  'sparkles',
  'rocket',
  'box',
  'git-branch',
  'shield',
  'book',
  'wrench',
  'bug',
  'zap',
  'compass',
  'layers',
  'database',
  'globe',
  'folder',
  'code',
  'palette',
  'brain',
  'workflow',
  'flame',
  'telescope'
] as const

export type ScopeIconKey = (typeof SCOPE_ICON_KEYS)[number]

const SCOPE_ICON_SET = new Set<string>(SCOPE_ICON_KEYS)

const BOT_DEFAULT_POOL: readonly ScopeIconKey[] = [
  'bot',
  'sparkles',
  'brain',
  'compass',
  'zap',
  'shield',
  'rocket',
  'anchor',
  'cpu',
  'wrench',
  'flame',
  'book'
]

const PROJECT_DEFAULT_POOL: readonly ScopeIconKey[] = [
  'code',
  'terminal',
  'git-branch',
  'layers',
  'box',
  'database',
  'globe',
  'workflow',
  'bug',
  'palette',
  'folder',
  'telescope'
]

export function isScopeIconKey(value: unknown): value is ScopeIconKey {
  return typeof value === 'string' && SCOPE_ICON_SET.has(value)
}

export function hashScopeSeed(seed: string): number {
  let hash = 2166136261
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function defaultScopeIconKey(kind: 'bot' | 'project', seed: string): ScopeIconKey {
  const pool = kind === 'bot' ? BOT_DEFAULT_POOL : PROJECT_DEFAULT_POOL
  const normalized = `${kind}:${seed.trim().toLowerCase()}`
  return pool[hashScopeSeed(normalized) % pool.length]!
}

export function resolveScopeIconKey(
  kind: 'bot' | 'project',
  icon: string | null | undefined,
  seed: string
): ScopeIconKey {
  if (isScopeIconKey(icon)) return icon
  return defaultScopeIconKey(kind, seed)
}
