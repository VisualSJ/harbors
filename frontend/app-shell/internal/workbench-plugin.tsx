import { useWorkspacesStore } from '../../state-workspaces/index.js'
import { ProjectTree } from './ProjectTree.js'
import { useSidebarOrder } from './sidebar-order.js'
import { FolderIcon, LocaleToggle, PaletteIcon, ThemeToggle, useT } from '../../design-system/index.js'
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

function ProjectExplorer({ ctx }: { ctx: SessionExplorerContext }) {
  const order = useSidebarOrder('project')
  return <ProjectTree
    {...order}
    branch={ctx.branch}
    canMutate={ctx.canMutateHost}
    ptyFor={ctx.ptyFor}
    workspaces={ctx.workspaces}
    hostLabel={ctx.hostLabel}
    hostBadge={ctx.hostBadge}
    sessions={ctx.projectSessions}
    selectedId={ctx.activeWorkspaceId}
    canCreateTerminal={ctx.supportsPty}
    canCreateAgent={ctx.supportsStructured}
    onAdd={ctx.onAddProject}
    onSelect={ctx.onSelectProject}
    onChangeIcon={(ws, nextIcon) => {
      if (!ctx.canMutateHost(ws.workspaceId)) return
      void useWorkspacesStore.getState().updateWorkspace(ws.workspaceId, nextIcon)
    }}
    onRemove={ctx.onRemoveProject}
    onTerminal={ctx.onNewTerminal}
    onAgent={ctx.onNewProjectChat}
    onImportExternal={ctx.onImportExternal}
    onPtyAgent={ctx.onPtyAgent}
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
    create: { label: 'sidebar.addProject', run: actions => actions.onAddProject() },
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
