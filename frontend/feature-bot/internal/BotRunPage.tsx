import { useCallback, useContext, useEffect } from 'react'
import { resourceHost, type DefaultsRow } from '@harbor/contracts'
import { RunDefaultsForm } from '../../agent-ui/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import {
  DefaultsContext,
  SettingsResources,
  settings,
  useDefaults
} from '../../state-settings/index.js'

export function BotRunPage({
  target,
  status,
  drafts
}: SettingsPageProps & { drafts?: Map<string, DefaultsRow> }) {
  const resources = useContext(SettingsResources)
  const host = resourceHost(target)
  const local = useContext(DefaultsContext)
  const remote = useDefaults(host ? host : '', host)
  const activeDefaults = host ? remote : local
  const localBots = useBotsStore((s) => s.bots)
  const bots = resources?.bots ?? localBots
  const bot = bots.find((b) => b.botId === target)

  const catalog = useAgentsStore((s) => s.catalog)
  const hostPlugins = useAgentsStore((s) => s.pluginsByHost[host || ''])
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)

  useEffect(() => {
    if (!hostPlugins) void loadPlugins(host)
  }, [host, hostPlugins, loadPlugins])

  const agents = (host ? remote.catalog : catalog).filter((a) => a.supportsStructured)
  const draftKey = `bot:${host ? `@${host}/${target}` : target}`

  const handleDiscoverModels = useCallback(
    (kind: string, signal: AbortSignal) => settings.discoverModels(host, kind, signal),
    [host]
  )

  const handleSave = useCallback(
    async (row: DefaultsRow) => {
      const changingAgent = Boolean(row.values.agent && row.values.agent !== bot?.agentKind)
      const res = await settings.save(row, host)
      if (res.ok && changingAgent && !host) {
        void useBotsStore.getState().loadBots()
      }
      return res
    },
    [host, bot?.agentKind]
  )

  return (
    <RunDefaultsForm
      scope="bot"
      rowTarget={target}
      draftKey={draftKey}
      data={activeDefaults?.data}
      error={activeDefaults?.error}
      reload={() => activeDefaults?.reload()}
      agents={agents}
      rejected={hostPlugins?.snapshot?.rejected}
      botContext={{
        botId: target,
        botAgent: bot?.agentKind
      }}
      onDiscoverModels={handleDiscoverModels}
      onSave={handleSave}
      onStatusChange={status}
      drafts={drafts}
    />
  )
}
