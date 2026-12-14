import type { AgentCatalogEntry } from '@harbor/contracts'

const PREFERRED_AGENT_KINDS: readonly string[] = ['antigravity', 'codex']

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
