import { isPermissionTier, type PermissionTier } from './defaults.js'

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export const SPEED_LEVELS = ['standard', 'fast'] as const
export interface CustomOption {
  readonly type: 'custom'
  readonly adapter: string
  readonly value: string
}
export interface AgentRunConfig {
  readonly agent: string
  readonly permission: PermissionTier | CustomOption
  readonly model: 'default' | CustomOption
  readonly effort: (typeof EFFORT_LEVELS)[number] | CustomOption | null
  readonly speed: (typeof SPEED_LEVELS)[number] | CustomOption | null
}

function choice<T extends string>(agent: string, values: readonly T[], raw?: string) {
  if (!raw || raw === 'cli-default') return null
  return values.find(v => v === raw) ?? { type: 'custom' as const, adapter: agent, value: raw }
}

// Old session snapshots contain the adapter's local strings.
export function readRunConfig(agent: string, launch: {
  model?: string; effort?: string; speed?: string; safetyMode?: PermissionTier
  nativeLaunchMode?: string; runtimeNativeMode?: string
}): AgentRunConfig {
  const mode = launch.runtimeNativeMode ?? launch.nativeLaunchMode ?? launch.safetyMode ?? 'default'
  return {
    agent,
    permission: isPermissionTier(mode) ? mode : { type: 'custom', adapter: agent, value: mode },
    model: choice(agent, [] as const, launch.model) ?? 'default',
    effort: choice(agent, EFFORT_LEVELS, launch.effort),
    speed: choice(agent, SPEED_LEVELS, launch.speed)
  }
}

export function transferRunConfig(config: AgentRunConfig, agent: string): AgentRunConfig {
  if (agent === config.agent) return config
  return {
    agent, model: 'default',
    permission: typeof config.permission === 'string' ? config.permission : 'plan',
    effort: config.effort && typeof config.effort !== 'string' ? 'low' : config.effort,
    speed: config.speed && typeof config.speed !== 'string' ? 'standard' : config.speed
  }
}

export function availableSpeeds(spec?: {
  speedLevels?: readonly string[]
  models: readonly { name: string; speeds?: readonly string[] }[]
}, model?: string): readonly string[] {
  if (!spec) return []
  if (model) return spec.models.find(m => m.name === model)?.speeds ?? spec.speedLevels ?? []
  return spec.speedLevels ?? [...new Set(spec.models.flatMap(m => m.speeds ?? []))]
}

export function configSelection(agent: string, id: string, value: string) {
  switch (id) {
    case 'mode': return readRunConfig(agent, { runtimeNativeMode: value }).permission
    case 'model': return readRunConfig(agent, { model: value }).model
    case 'thought_level': return choice(agent, EFFORT_LEVELS, value)
    case 'speed': return choice(agent, SPEED_LEVELS, value)
    default: return undefined
  }
}

export function matchesSelection(agent: string, id: string, value: string, selection: unknown): boolean {
  const expected = configSelection(agent, id, value)
  if (expected === undefined) return false
  if (!expected || typeof expected === 'string') return expected === selection
  return !!selection && typeof selection === 'object' &&
    'type' in selection && selection.type === 'custom' &&
    'adapter' in selection && selection.adapter === agent &&
    'value' in selection && selection.value === expected.value
}

// The target adapter owns its model IDs. Never use another model's capabilities
// to authorize a choice when a specific target model has been selected.
export function transferModelSettings(
  source: AgentRunConfig,
  target: string,
  defaults: { model?: string; effort?: string; speed?: string },
  spec?: {
    effortLevels?: readonly string[]
    speedLevels?: readonly string[]
    models: readonly { name: string; levels: readonly string[]; speeds?: readonly string[] }[]
  }
) {
  const config = transferRunConfig(source, target)
  const levels = (defaults.model
    ? spec?.models.find(m => m.name === defaults.model)?.levels
    : undefined) ?? spec?.effortLevels ?? (!defaults.model ? spec?.models.flatMap(m => m.levels) : undefined)
  const speeds = availableSpeeds(spec, defaults.model)
  return {
    model: defaults.model,
    effort: typeof config.effort === 'string' && levels?.includes(config.effort)
      ? config.effort : defaults.effort,
    speed: typeof config.speed === 'string' && speeds.includes(config.speed)
      ? config.speed : defaults.speed
  }
}
