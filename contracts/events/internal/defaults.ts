import type { AgentConfigChoice } from './agent-events.js'

export const PERMISSION_TIERS = ['plan', 'default', 'accept-edits', 'auto', 'bypass'] as const
export type PermissionTier = (typeof PERMISSION_TIERS)[number]
export type LegacySafetyMode = PermissionTier | 'compat'

const PERMISSION_TIER_SET: ReadonlySet<string> = new Set(PERMISSION_TIERS)

export function isPermissionTier(value: unknown): value is PermissionTier {
  return typeof value === 'string' && PERMISSION_TIER_SET.has(value)
}

export function normalizePermissionTier(
  raw: string | null | undefined,
  agentKind?: string | null
): PermissionTier | undefined {
  if (!raw) return undefined
  const key = raw.trim().toLowerCase()
  switch (key) {
    case 'plan':
    case 'read-only':
    case 'readonly':
      return 'plan'
    case 'default':
    case 'untrusted':
    case 'manual':
    case 'request-review':
    case 'request_review':
      return 'default'
    case 'accept-edits':
    case 'accept_edits':
    case 'acceptedits':
    case 'workspace-write':
    case 'workspace_write':
      return 'accept-edits'
    case 'auto':
    case 'full-auto':
    case 'full_auto':
      return 'auto'
    case 'bypass':
    case 'bypasspermissions':
    case 'bypass-permissions':
    case 'bypass_permissions':
    case 'always-proceed':
    case 'always_proceed':
    case 'turbo':
    case 'danger-full-access':
    case 'danger_full_access':
    case 'full-access':
    case 'dontask':
      return 'bypass'
    case 'compat':
      return agentKind === 'antigravity' ? 'auto' : 'default'
    default:
      return undefined
  }
}

export function enginePermissionChoices(agentKind?: string | null): readonly AgentConfigChoice[] {
  if (agentKind === 'antigravity') {
    return [
      { value: 'plan', name: 'Plan' },
      { value: 'default', name: 'Request Review' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypass', name: 'Turbo' }
    ]
  }
  if (agentKind === 'claude') {
    return [
      { value: 'plan', name: 'Plan' },
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypass', name: 'Bypass Permissions' }
    ]
  }
  if (agentKind === 'codex') {
    return [
      { value: 'plan', name: 'Read-only' },
      { value: 'default', name: 'Request Review' },
      { value: 'accept-edits', name: 'Workspace Write' },
      { value: 'auto', name: 'Full Auto' },
      { value: 'bypass', name: 'Full Access (Turbo)' }
    ]
  }
  return [
    { value: 'plan', name: 'Plan' },
    { value: 'default', name: 'Default' },
    { value: 'accept-edits', name: 'Accept Edits' },
    { value: 'auto', name: 'Auto' },
    { value: 'bypass', name: 'Turbo / Bypass' }
  ]
}

export interface RunDefaults {
  agent?: string
  modelAgent?: string
  model?: string
  effort?: string
  safetyMode?: PermissionTier
  nativeLaunchMode?: { agent: string; value: string }
  resourceRoots?: string[]
}
export type DefaultScope = 'global' | 'bot'
export interface DefaultsTarget { scope: DefaultScope; id: string }
export interface DefaultsRow extends DefaultsTarget { version: number; values: RunDefaults }
export interface DefaultsStore {
  list(): DefaultsRow[]
  save(row: DefaultsRow): boolean
}
export interface DefaultsContext {
  workspaceId?: string
  botId?: string | null
  createdByBotId?: string | null
  botAgent?: string
  botSafetyMode?: LegacySafetyMode | 'inherit'
  selected?: string
}

// Two-tier defaults: Global fallback -> Bot profile (inherited by both Bot chats and its same-host Workers).
// Legacy 'workspace' / 'worker' rows are ignored; explicit launcher selections win without crossing adapter boundaries.
export function resolveDefaults(rows: readonly { scope: string; id: string; values: RunDefaults }[], context: DefaultsContext) {
  const targetBotId = context.botId || context.createdByBotId || undefined
  const layers: DefaultsTarget[] = [{ scope: 'global', id: '' }]
  if (targetBotId) layers.push({ scope: 'bot', id: targetBotId })

  let agent: string | undefined
  let agentSource: DefaultScope | 'identity' | 'session' | undefined
  const stack = layers.map(({ scope, id }) => rows.find(row => row.scope === scope && row.id === id))
  for (const layer of stack) {
    if (layer?.values.agent) {
      agent = layer.values.agent
      agentSource = layer.scope as DefaultScope
    }
  }
  if (context.botAgent && agentSource !== 'bot') {
    agent = context.botAgent
    agentSource = 'identity'
  }
  if (context.selected) {
    agent = context.selected
    agentSource = 'session'
  }
  const profile = [...stack].reverse().find(row => agent && row?.values.modelAgent === agent && row.values.model)

  let safetyMode: PermissionTier | undefined
  let nativeLaunchMode: string | undefined
  let safetySource: DefaultScope | 'identity' | undefined
  for (const layer of stack) {
    const normalized = normalizePermissionTier(layer?.values.safetyMode, agent)
    if (normalized) {
      safetyMode = normalized
      nativeLaunchMode = undefined
      safetySource = layer!.scope as DefaultScope
    }
    const native = layer?.values.nativeLaunchMode
    if (native && native.agent === agent) {
      nativeLaunchMode = native.value
      safetyMode = undefined
      safetySource = layer!.scope as DefaultScope
    }
  }
  if (targetBotId && context.botSafetyMode && context.botSafetyMode !== 'inherit' && safetySource !== 'bot') {
    const normalized = normalizePermissionTier(context.botSafetyMode, agent)
    if (normalized) {
      safetyMode = normalized
      nativeLaunchMode = undefined
      safetySource = 'bot'
    }
  }

  return {
    agent,
    agentSource,
    model: profile?.values.model,
    effort: profile?.values.effort,
    modelSource: profile?.scope as DefaultScope | undefined,
    safetyMode,
    nativeLaunchMode,
    safetySource
  }
}

// Ordinary delegation uses the target Bot's profile, independent of the caller.
export function resolveBotDelegation(
  rows: readonly DefaultsRow[],
  bot: { botId: string; agentKind: string; safetyMode?: LegacySafetyMode }
) {
  const defaults = resolveDefaults(rows, {
    botId: bot.botId, botAgent: bot.agentKind, botSafetyMode: bot.safetyMode
  })
  const kind = defaults.agent ?? bot.agentKind
  const tier = defaults.safetyMode ?? normalizePermissionTier(bot.safetyMode, kind) ?? 'default'
  return {
    kind, model: defaults.model, effort: defaults.effort, tier,
    explicitTier: Boolean(defaults.safetyMode || (bot.safetyMode && bot.safetyMode !== 'compat')),
    nativeLaunchMode: defaults.nativeLaunchMode ? { agent: kind, value: defaults.nativeLaunchMode } : undefined
  }
}
