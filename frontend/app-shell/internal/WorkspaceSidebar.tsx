import { lazy, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  ChevronRightIcon,
  RightSidebarIcon,
  SegmentedControl,
  PluginBoundary,
  useT
} from '../../design-system/index.js'
import { liveView, type SettingSection } from '../../plugin-api/index.js'

const Diff = lazy(async () => ({
  default: liveView('diff', 'DiffViewerPane', (await import('../../feature-diff/index.js')).DiffViewerPane)
}))

export type WorkspaceTool = 'workers' | 'sessions' | 'diff' | 'settings'

export function RightSidebarToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const t = useT()
  const title = t(open ? 'tools.collapse' : 'tools.expand')
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={title}
      title={title}
      aria-expanded={open}
      aria-controls="hb-workspace-sidebar"
      onClick={toggle}
    >
      <RightSidebarIcon size={18} aria-hidden />
    </Button>
  )
}

interface WorkspaceSidebarProps {
  open: boolean
  toggle: ReactNode
  name: string
  bot: boolean
  diffWorkspace?: string
  workers?: ReactNode
  tool?: WorkspaceTool
  onToolChange: (tool: WorkspaceTool) => void
  settings: ReactNode
  current?: string
  actions?: ReactNode
  children: ReactNode
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const { open } = props
  const t = useT()
  const panel = useRef<HTMLElement>(null)
  const [mounted, setMounted] = useState(open)
  useLayoutEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    // Keep the contents during the slide, then release session and diff views.
    const transitions = panel.current?.getAnimations?.() ?? []
    if (!transitions.length) {
      setMounted(false)
      return
    }
    let cancelled = false
    void Promise.allSettled(transitions.map(animation => animation.finished)).then(() => {
      if (!cancelled) setMounted(false)
    })
    return () => { cancelled = true }
  }, [open])
  return (
    <aside ref={panel} id="hb-workspace-sidebar" className="hb-workspace-sidebar"
      data-open={open} inert={!open} aria-label={t('tools.name')}>
      {(open || mounted) && <SidebarContents {...props} />}
    </aside>
  )
}

function SidebarContents({
  toggle,
  name,
  bot,
  diffWorkspace,
  workers,
  tool,
  onToolChange,
  settings,
  current,
  actions,
  children
}: WorkspaceSidebarProps) {
  const t = useT()
  const choice = tool ?? 'sessions'
  const selected =
    (choice === 'diff' && !diffWorkspace) || (choice === 'workers' && !workers) ? 'sessions' : choice
  return (
    <>
      <header className="hb-workspace-sidebar__header">
        <SegmentedControl<WorkspaceTool>
          size="sm"
          fullWidth
          ariaLabel={t('tools.name')}
          value={selected}
          onChange={onToolChange}
          options={[
            { value: 'sessions', label: t('tools.sessions') },
            ...(bot && workers ? [{ value: 'workers' as const, label: 'Workers' }] : []),
            ...(diffWorkspace ? [{ value: 'diff' as const, label: t('tools.diff') }] : []),
            { value: 'settings', label: t('settings.title') }
          ]}
        />
        {toggle}
      </header>
      <div className="hb-workspace-sidebar__sessions" hidden={selected !== 'sessions'}>
        <strong className="hb-workspace-sidebar__name" title={name}>
          {name}
        </strong>
        {children}
        {actions && (
          <footer className="hb-workspace-sidebar__footer">
            <div title={current}>{current || t('tools.current')}</div>
            <div className="hb-workspace-sidebar__actions">{actions}</div>
          </footer>
        )}
      </div>
      {workers && (
        <div className="hb-workspace-sidebar__sessions" hidden={selected !== 'workers'}>
          <strong className="hb-workspace-sidebar__name" title={name}>
            {name}
          </strong>
          {workers}
        </div>
      )}
      {selected === 'diff' && diffWorkspace && (
        <PluginBoundary fallback={<p>{t('chat.diffUnavailable')}</p>}>
          <Suspense fallback={<div className="hb-panel-loading" role="status">{t('workbench.loading')}</div>}>
            <Diff key={diffWorkspace} workspaceId={diffWorkspace} />
          </Suspense>
        </PluginBoundary>
      )}
      {selected === 'settings' && (
        <div className="hb-workspace-sidebar__settings">
          <strong>{name}</strong>
          {settings}
        </div>
      )}
    </>
  )
}

export function ResourceSettings({
  description,
  sections,
  defaultsId,
  children,
  open
}: {
  description: string
  sections: readonly SettingSection[]
  defaultsId: string
  children: ReactNode
  open: (section: string, tab?: string) => void
}) {
  const t = useT()
  return (
    <>
      <p>{description}</p>
      {children}
      <button type="button" className="hb-sidebar__item" onClick={() => open(defaultsId)}>
        {t('tools.fullSettings')}
        <ChevronRightIcon size={15} aria-hidden />
      </button>
      {sections.some((s) => s.id === 'bot') &&
        (
          [
            ['profile', 'bot.profile'],
            ['soul', 'bot.persona'],
            ['memory', 'bot.memoryButton']
          ] as const
        ).map(([tab, label]) => (
          <button type="button" key={tab} className="hb-sidebar__item" onClick={() => open('bot', tab)}>
            {t(label)}
            <ChevronRightIcon size={15} aria-hidden />
          </button>
        ))}
      {sections
        .filter((s) => s.id !== 'bot')
        .map((section) => (
          <button
            type="button"
            key={section.id}
            className="hb-sidebar__item"
            onClick={() => open(section.id)}
          >
            {t(section.id === 'worker' ? 'prefs.workerLabel' : section.label)}
            <ChevronRightIcon size={15} aria-hidden />
          </button>
        ))}
    </>
  )
}
