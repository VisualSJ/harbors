import { useCallback, useContext, useEffect } from 'react'
import type { DefaultsRow } from '@harbor/contracts'
import { RunDefaultsForm } from '../../agent-ui/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { DefaultsContext, settings, useDefaults } from '../../state-settings/index.js'

export function GlobalRunPage({
  target,
  status,
  drafts
}: SettingsPageProps & { drafts?: Map<string, DefaultsRow> }) {
  const host = target
  const local = useContext(DefaultsContext)
  const remote = useDefaults(host ? host : '', host)
  const activeDefaults = host ? remote : local

  const catalog = useAgentsStore((s) => s.catalog)
  const hostPlugins = useAgentsStore((s) => s.pluginsByHost[host || ''])
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)

  useEffect(() => {
    if (!hostPlugins) void loadPlugins(host)
  }, [host, hostPlugins, loadPlugins])

  const agents = (host ? remote.catalog : catalog).filter((a) => a.supportsStructured)
  const draftKey = `global:${host ? `@${host}/` : ''}`

  const handleDiscoverModels = useCallback(
    (kind: string, signal: AbortSignal) => settings.discoverModels(host, kind, signal),
    [host]
  )

  const handleSave = useCallback(
    (row: DefaultsRow) => settings.save(row, host),
    [host]
  )

  return (
    <RunDefaultsForm
      scope="global"
      rowTarget=""
      draftKey={draftKey}
      data={activeDefaults?.data}
      error={activeDefaults?.error}
      reload={() => activeDefaults?.reload()}
      agents={agents}
      rejected={hostPlugins?.snapshot?.rejected}
      onDiscoverModels={handleDiscoverModels}
      onSave={handleSave}
      onStatusChange={status}
      drafts={drafts}
    />
  )
}
