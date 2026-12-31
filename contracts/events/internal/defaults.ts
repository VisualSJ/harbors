import type { AgentConfigChoice } from './agent-events.js'

export const PERMISSION_TIERS = ['plan', 'default', 'accept-edits', 'auto', 'bypass'] as const
export type PermissionTier = (typeof PERMISSION_TIERS)[number]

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

export type CodexNetwork = 'restricted' | 'localhost' | 'enabled'
export interface RunDefaults {
  codexNetwork?: CodexNetwork
  agent?: string
  model?: string
  effort?: string
  speed?: string
  safetyMode?: PermissionTier
  nativeLaunchMode?: { agent: string; value: string }
}
export type DefaultScope = 'workspace' | 'global' | 'agent' | 'bot'
export interface DefaultsTarget { scope: DefaultScope; id: string }
export interface DefaultsRow extends DefaultsTarget { version: number; values: RunDefaults }
export interface DefaultsStore {
  list(): DefaultsRow[]
  save(row: DefaultsRow): boolean
}
export interface DefaultsModelOptionShape {
  readonly kind: string
  readonly input: 'text' | 'catalog'
  readonly onDemand?: boolean
  readonly speedLevels?: readonly string[]
  readonly effortLevels?: readonly string[]
  readonly models: readonly { readonly name: string; readonly levels: readonly string[]; speeds?: readonly string[] }[]
}
export interface DefaultsContext {
  workspaceId?: string
  botId?: string | null
  createdByBotId?: string | null
  botAgent?: string
  selected?: string
  modelOptions?: readonly DefaultsModelOptionShape[]
}

export function resolveAvailableEffortLevels(
  spec: DefaultsModelOptionShape | undefined,
  effectiveModel?: string,
  fallbackEffortLevels?: readonly string[]
): readonly string[] {
  const declared = spec?.effortLevels?.length ? spec.effortLevels : fallbackEffortLevels
  if (!spec) {
    return declared ? [...declared] : []
  }
  if (spec.input === 'catalog') {
    if (effectiveModel) {
      const matched = spec.models.find((m) => m.name === effectiveModel)
      if (matched) return matched.levels
      if (spec.models.length > 0) return []
      return declared ? [...declared] : []
    }
    if (spec.models.length > 0) {
      const union: string[] = []
      const seen = new Set<string>()
      for (const m of spec.models) {
        for (const lvl of m.levels) {
          if (!seen.has(lvl)) {
            seen.add(lvl)
            union.push(lvl)
          }
        }
      }
      return union
    }
    return declared ? [...declared] : []
  }
  return declared ? [...declared] : []
}

export function isEffortCompatibleWithModel(
  effort: string | undefined,
  agentKind: string | undefined,
  effectiveModel: string | undefined,
  modelOptions?: readonly DefaultsModelOptionShape[],
  fallbackEffortLevels?: readonly string[]
): boolean {
  if (!effort || !agentKind) return true
  const spec = modelOptions?.find((item) => item.kind === agentKind)
  if (!spec) {
    if (fallbackEffortLevels && fallbackEffortLevels.length > 0) {
      return fallbackEffortLevels.includes(effort)
    }
    return true
  }
  if (spec.input === 'catalog') {
    if (effectiveModel) {
      const entry = spec.models.find((m) => m.name === effectiveModel)
      if (entry) return entry.levels.includes(effort)
      if (spec.models.length > 0) return false
      if (spec.effortLevels && spec.effortLevels.length > 0) {
        return spec.effortLevels.includes(effort)
      }
      return true
    }
    if (spec.models.length > 0) {
      return spec.models.some((m) => m.levels.includes(effort))
    }
    if (spec.effortLevels && spec.effortLevels.length > 0) {
      return spec.effortLevels.includes(effort)
    }
    return true
  }
  const declared = spec.effortLevels?.length ? spec.effortLevels : fallbackEffortLevels
  if (declared && declared.length > 0) {
    return declared.includes(effort)
  }
  return true
}

// Only installed structured engines can serve a new project chat.
export function pickProjectAgent(
  catalog: readonly { kind: string; installed: boolean; supportsStructured: boolean }[],
  configured?: string,
  previous?: string
) {
  const available = catalog.filter(entry => entry.installed && entry.supportsStructured)
  return [configured, previous, 'antigravity', 'codex'].find(kind =>
    kind && available.some(entry => entry.kind === kind)
  ) ?? available[0]?.kind
}

// Bot and workspace are peers. Legacy global preferences never select an engine.
export function resolveDefaults(
  rows: readonly { scope: string; id: string; values: RunDefaults }[],
  context: DefaultsContext
) {
  const targetBotId = context.botId || context.createdByBotId || undefined
  const scope = targetBotId ? 'bot' : 'workspace'
  const id = targetBotId || context.workspaceId
  const profile = id ? rows.find(row => row.scope === scope && row.id === id) : undefined
  const boundAgent = profile?.values.agent ?? context.botAgent
  const agent = context.selected ?? boundAgent
  const agentSource: DefaultScope | 'identity' | 'session' | undefined =
    context.selected ? 'session' : profile?.values.agent ? scope : context.botAgent ? 'identity' : undefined
  const agentRow = agent ? rows.find(row => row.scope === 'agent' && row.id === agent) : undefined
  const overrides = agent && (boundAgent === agent || (targetBotId && !boundAgent))
    ? profile?.values : undefined

  let model: string | undefined
  let modelSource: DefaultScope | undefined
  if (overrides?.model) {
    model = overrides.model
    modelSource = scope
  } else if (agentRow?.values.model) {
    model = agentRow.values.model
    modelSource = 'agent'
  }

  let effort: string | undefined
  let effortSource: DefaultScope | undefined
  if (overrides?.effort) {
    effort = overrides.effort
    effortSource = scope
  } else if (
    agentRow?.values.effort &&
    isEffortCompatibleWithModel(
      agentRow.values.effort,
      agent,
      model,
      context.modelOptions
    )
  ) {
    effort = agentRow.values.effort
    effortSource = 'agent'
  }

  let safetyMode: PermissionTier | undefined
  let nativeLaunchMode: string | undefined
  let safetySource: DefaultScope | undefined

  if (agentRow) {
    const agentNative = agentRow.values.nativeLaunchMode
    if (agentNative && agentNative.agent === agent) {
      nativeLaunchMode = agentNative.value
      safetyMode = undefined
      safetySource = 'agent'
    } else {
      const normalized = normalizePermissionTier(agentRow.values.safetyMode, agent)
      if (normalized) {
        safetyMode = normalized
        nativeLaunchMode = undefined
        safetySource = 'agent'
      }
    }
  }

  if (overrides) {
    const profileNative = overrides.nativeLaunchMode
    if (profileNative && profileNative.agent === agent) {
      nativeLaunchMode = profileNative.value
      safetyMode = undefined
      safetySource = scope
    } else {
      const normalized = normalizePermissionTier(overrides.safetyMode, agent)
      if (normalized) {
        safetyMode = normalized
        nativeLaunchMode = undefined
        safetySource = scope
      }
    }
  }

  const codexNetwork = agent === 'codex'
    ? overrides?.codexNetwork ?? agentRow?.values.codexNetwork : undefined
  return {
    ...(codexNetwork ? { codexNetwork } : {}),
    agent,
    agentSource,
    model,
    effort,
    modelSource,
    effortSource,
    speed: overrides?.speed ?? agentRow?.values.speed,
    safetyMode,
    nativeLaunchMode,
    safetySource
  }
}

// Ordinary delegation uses the target Bot's profile, independent of the caller.
export function resolveBotDelegation(
  rows: readonly DefaultsRow[],
  bot: { botId: string; agentKind: string }
) {
  const defaults = resolveDefaults(rows, {
    botId: bot.botId,
    botAgent: bot.agentKind
  })
  const kind = defaults.agent ?? bot.agentKind
  const tier: PermissionTier = defaults.safetyMode ?? 'default'
  return {
    kind,
    model: defaults.model,
    effort: defaults.effort,
    speed: defaults.speed,
    tier,
    explicitTier: Boolean(defaults.safetyMode),
    nativeLaunchMode: defaults.nativeLaunchMode
      ? { agent: kind, value: defaults.nativeLaunchMode }
      : undefined
  }
}
