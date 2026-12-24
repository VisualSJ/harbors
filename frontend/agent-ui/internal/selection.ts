import type {
  AgentCatalogEntry,
  AgentKind,
  AgentPluginDiagnostic,
  PermissionTier
} from '@harbor/contracts'
import type { TranslatorFn } from '../../design-system/index.js'

const PREFERRED_AGENT_KINDS: readonly string[] = ['antigravity', 'codex']

export interface GlobalProjectLaunchDefaults {
  readonly agent?: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
}

export interface RejectedAdapterOption {
  readonly value: string
  readonly label: string
  readonly description: string
  readonly disabled: true
}

export function formatRejectedAdapterOptions(
  rejected: readonly AgentPluginDiagnostic[] | undefined,
  t: TranslatorFn
): readonly RejectedAdapterOption[] {
  if (!rejected || rejected.length === 0) return []
  return rejected.map((diag, index) => {
    const tail = diag.pluginDir.split(/[\\/]+/).filter(Boolean).at(-1) ?? 'Adapter'
    const name = diag.displayName ?? diag.id ?? tail
    const suffixKey =
      diag.reason === 'incompatible_plugin_too_old' || diag.reason === 'incompatible_host_too_old'
        ? 'prefs.adaptersSelectRejectedSuffix'
        : 'prefs.adaptersSelectInvalidSuffix'
    return {
      value: `__rejected_adapter_${diag.id ?? index}`,
      label: `⚠ ${name}（${t(suffixKey)}）`,
      description: diag.message,
      disabled: true as const
    }
  })
}

export function pickDefaultCatalogEntry(
  catalog: readonly AgentCatalogEntry[],
  picked?: AgentCatalogEntry['kind']
): AgentCatalogEntry | null {
  if (catalog.length === 0) return null
  const selected = picked && catalog.find(entry => entry.kind === picked)
  if (selected) return selected

  for (const preferred of PREFERRED_AGENT_KINDS) {
    const match = catalog.find(
      (entry) => entry.kind === preferred && entry.installed && entry.supportsStructured
    )
    if (match) return match
  }

  const installedStructured = catalog.find(
    (entry) => entry.installed && entry.supportsStructured
  )
  if (installedStructured) return installedStructured

  const firstInstalled = catalog.find((entry) => entry.installed)
  if (firstInstalled) return firstInstalled

  const firstStructured = catalog.find((entry) => entry.supportsStructured)
  if (firstStructured) return firstStructured

  return catalog[0] ?? null
}

export function resolveInstantProjectLaunch(
  catalog: readonly AgentCatalogEntry[],
  globalDefaults: GlobalProjectLaunchDefaults = {}
): {
  readonly agentKind: AgentKind
  readonly model?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
} | null {
  const { agent: fallbackAgent, model: fallbackModel, effort: fallbackEffort, safetyMode } =
    globalDefaults
  const candidates = catalog.filter((entry) => entry.supportsStructured)
  const defaultMatch =
    fallbackAgent && candidates.find((entry) => entry.kind === fallbackAgent && entry.installed)
  if (defaultMatch) {
    return {
      agentKind: defaultMatch.kind,
      ...(fallbackModel ? { model: fallbackModel } : {}),
      ...(fallbackEffort ? { effort: fallbackEffort } : {}),
      ...(safetyMode ? { safetyMode } : {})
    }
  }
  const picked = pickDefaultCatalogEntry(candidates, fallbackAgent)
  if (picked) {
    const matchesGlobal = picked.kind === fallbackAgent
    return {
      agentKind: picked.kind,
      ...(matchesGlobal && fallbackModel ? { model: fallbackModel } : {}),
      ...(matchesGlobal && fallbackEffort ? { effort: fallbackEffort } : {}),
      ...(safetyMode ? { safetyMode } : {})
    }
  }
  const rawKind = fallbackAgent || 'codex'
  const knownNonStructured = catalog.some(
    (entry) => entry.kind === rawKind && !entry.supportsStructured
  )
  if (knownNonStructured) return null
  const matchesGlobal = rawKind === fallbackAgent
  return {
    agentKind: rawKind,
    ...(matchesGlobal && fallbackModel ? { model: fallbackModel } : {}),
    ...(matchesGlobal && fallbackEffort ? { effort: fallbackEffort } : {}),
    ...(safetyMode ? { safetyMode } : {})
  }
}
