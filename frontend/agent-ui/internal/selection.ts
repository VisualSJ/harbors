import {
  pickProjectAgent,
  type AgentCatalogEntry,
  type AgentPluginDiagnostic
} from '@harbor/contracts'
import type { TranslatorFn } from '../../design-system/index.js'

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

  const structured = pickProjectAgent(catalog)
  if (structured) return catalog.find(entry => entry.kind === structured) ?? null

  const firstInstalled = catalog.find((entry) => entry.installed)
  if (firstInstalled) return firstInstalled

  const firstStructured = catalog.find((entry) => entry.supportsStructured)
  if (firstStructured) return firstStructured

  return catalog[0] ?? null
}
