import { createContext, useContext } from 'react'
import type { AgentCatalogEntry, SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { ProjectTree } from './ProjectTree.js'
import { HostModulesPage } from './HostModulesPage.js'
import { useSidebarOrder } from './sidebar-order.js'
import { FolderIcon, LayersIcon, LocaleToggle, PaletteIcon, ThemeToggle, useT } from '../../design-system/index.js'
import type { SessionExplorerContext, SessionFeature, SettingSection } from '../../plugin-api/index.js'

export function AppearancePage() {
  const t = useT()
  return (
    <section className="hb-settings-group">
      <p>{t('settings.scope')}</p>
      <h3>{t('locale.ariaLabel')}</h3>
      <LocaleToggle />
      <h3>{t('theme.ariaLabel')}</h3>
      <ThemeToggle className="hb-theme-samples" />
    </section>
  )
}

export const ProjectExplorerAdapter = createContext<{
  readonly workspaces: readonly WorkspaceInfo[]
  readonly projectSessions: readonly SessionRecord[]
  readonly ptyFor: (id: string) => readonly AgentCatalogEntry[]
  readonly onAddProject: () => void
  readonly onSelectProject: (id: string) => void
  readonly onRemoveProject: (workspace: WorkspaceInfo) => void
  readonly onNewTerminal: (id: string) => void
  readonly onNewProjectChat: (id: string) => void
  readonly onImportExternal: (id: string) => void
  readonly onPtyAgent: (id: string, entry: AgentCatalogEntry) => void
} | null>(null)

function ProjectExplorer({ ctx, select }: { ctx: SessionExplorerContext; select: (id: string) => void }) {
  const project = useContext(ProjectExplorerAdapter)!
  const order = useSidebarOrder('project')
  return <ProjectTree
    {...order}
    branch={ctx.branch}
    canMutate={ctx.canMutateHost}
    ptyFor={project.ptyFor}
    workspaces={project.workspaces}
    hostLabel={ctx.hostLabel}
    hostBadge={ctx.hostBadge}
    sessions={project.projectSessions}
    selectedId={ctx.activeId ?? null}
    canCreateTerminal={ctx.supportsPty}
    canCreateAgent={ctx.supportsStructured}
    onAdd={project.onAddProject}
    onSelect={select}
    onChangeIcon={(ws, nextIcon) => {
      if (!ctx.canMutateHost(ws.workspaceId)) return
      void useWorkspacesStore.getState().updateWorkspace(ws.workspaceId, nextIcon)
    }}
    onRemove={project.onRemoveProject}
    onTerminal={project.onNewTerminal}
    onAgent={project.onNewProjectChat}
    onImportExternal={project.onImportExternal}
    onPtyAgent={project.onPtyAgent}
  />
}

export const workbenchPlugin = {
  id: 'harbor.workbench',
  label: 'settings.appearance' as const,
  required: true,
  panels: [],
  feature: {
    kind: 'sessions',
    root: 'project',
    children: ['structured', 'pty'],
    label: 'sidebar.projects',
    icon: <FolderIcon size={18} />,
    order: 20,
    delegation: 'separate',
    fallback: true,
    loadPeerAgents: true,
    activeResource: scope => scope?.startsWith('project:') ? scope.slice(8) : undefined,
    resourceId: row => row.botId ? undefined : row.workspaceId,
    useActions() {
      const project = useContext(ProjectExplorerAdapter)!
      return { select: project.onSelectProject, create: { label: 'sidebar.addProject', run: project.onAddProject } }
    },
    Explorer: ProjectExplorer
  } satisfies SessionFeature,
  settings: [
    {
      id: 'appearance',
      group: 'device',
      label: 'settings.appearance',
      keywords: 'theme language 语言 主题 外观',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 10, icon: PaletteIcon },
      offline: true,
      Page: AppearancePage
    }
  ] satisfies SettingSection[]
} as const

export const hostModulesPlugin = {
  id: 'harbor.modules',
  label: 'plugins.title' as const,
  required: true,
  panels: [],
  settings: [
    {
      id: 'modules',
      aliases: ['plugins', 'releases'],
      group: 'service',
      target: 'host',
      label: 'plugins.title',
      keywords: 'module plugin task bot enable disable 功能 模块 任务 启用 停用 开关',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 30, icon: LayersIcon },
      Page: HostModulesPage
    }
  ] satisfies SettingSection[]
} as const
