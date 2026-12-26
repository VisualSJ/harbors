import { resourceHost } from '@harbor/contracts'
import { useEffect } from 'react'
import { BoxIcon, CpuIcon } from '../../design-system/index.js'
import type {
  SettingSection,
  ShellChromeWidget,
  ShellOverlay,
  ShellOverlayContext
} from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useDefaults } from '../../state-settings/index.js'
import { AgentAdaptersPage } from './AgentAdaptersPage.js'
import { AgentLauncher } from './AgentLauncher.js'
import { GlobalRunPage } from './GlobalRunPage.js'
import { QuotaMenu } from './QuotaMenu.js'
import './agent.css'

const agentGroup = { label: 'prefs.agentGroup', order: 15 } as const

function AgentExternalImportOverlay({ ctx }: { readonly ctx: ShellOverlayContext }) {
  const workspaceId = useAgentsStore((s) => s.importModalWorkspaceId)
  const closeExternalImport = useAgentsStore((s) => s.closeExternalImport)
  const loadCatalog = useAgentsStore((s) => s.loadCatalog)
  const loadPlugins = useAgentsStore((s) => s.loadPlugins)
  const pluginsByHost = useAgentsStore((s) => s.pluginsByHost)

  const workspace = workspaceId
    ? ctx.workspaces.find((w) => w.workspaceId === workspaceId)
    : undefined
  const host = resourceHost(workspaceId)
  const remoteDefaults = useDefaults(
    workspace && host ? ctx.connectionKey : '',
    host
  )

  useEffect(() => {
    if (!workspace) return
    void loadCatalog()
    void loadPlugins(host)
  }, [workspace, host, loadCatalog, loadPlugins])

  if (!workspace) return null

  const remoteCatalog = host
    ? (pluginsByHost[host]?.snapshot?.catalog ?? remoteDefaults.catalog)
    : undefined

  return (
    <AgentLauncher
      key={workspace.workspaceId}
      remoteCatalog={remoteCatalog}
      workspace={
        ctx.hasConfiguredPeers
          ? { ...workspace, name: `${workspace.name} · ${ctx.hostLabel(workspace.workspaceId)}` }
          : workspace
      }
      open={Boolean(workspaceId)}
      connected={Boolean(ctx.connectionKey)}
      nowMs={ctx.nowMs}
      supports={ctx.supports}
      onClose={closeExternalImport}
      onCreated={(session) => {
        closeExternalImport()
        ctx.onProjectSessionCreated(session)
      }}
    />
  )
}

export const agentPlugin = {
  id: 'harbor.agent',
  label: 'prefs.agentGroup' as const,
  required: true,
  panels: [],
  settings: [
    {
      id: 'global',
      group: 'runtime',
      target: 'host',
      label: 'prefs.global',
      navigation: { group: agentGroup, order: 10, icon: CpuIcon },
      keywords: 'model reasoning effort permission safety default Agent 模型 推理 思考 权限 默认',
      Page: GlobalRunPage
    },
    {
      id: 'adapters',
      group: 'runtime',
      target: 'host',
      label: 'prefs.adapters',
      navigation: { group: agentGroup, order: 20, icon: BoxIcon },
      keywords:
        'adapter agent plugin custom cursor opencode aider 适配器 插件 自定义 版本 兼容',
      Page: AgentAdaptersPage
    }
  ] satisfies SettingSection[],
  overlays: [
    {
      id: 'agent.external-import',
      render: (ctx) => <AgentExternalImportOverlay ctx={ctx} />
    }
  ] satisfies ShellOverlay[]
} as const

export const usagePlugin = {
  id: 'harbor.usage',
  label: 'quota.buttonAria',
  panels: [],
  chromeWidgets: [
    {
      id: 'agent.quota',
      order: 10,
      purpose: 'global',
      render: (ctx) =>
        ctx.connectionKey ? (
          <QuotaMenu hosts={ctx.hosts} defaultHost={ctx.activeHost} compact={ctx.compact} />
        ) : null
    }
  ] satisfies ShellChromeWidget[]
} as const
