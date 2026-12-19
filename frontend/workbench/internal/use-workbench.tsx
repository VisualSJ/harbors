import type { DiagnosticBuffer } from '@harbor/contracts'
import { Component, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Button, Popover, LayersIcon, DropdownMenu, EmptyState, SlidersIcon, useT, type DropdownMenuItemSpec
} from '../../design-system/index.js'
import { WorkbenchHost, workbenchResource, type Resource, type WorkbenchPlugin } from './host.js'
import { LayoutSurface } from './LayoutSurface.js'

class PanelBoundary extends Component<{
  children: ReactNode
  fallback: ReactNode
  onError: (error: unknown) => void
}> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override componentDidCatch(error: unknown) { this.props.onError(error) }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
}

interface Context {
  readonly hidden?: boolean
  readonly onOpenView?: () => void
  readonly tabActions?: (resource: Resource) => ReactNode
  readonly tabLeading?: ReactNode
  readonly tabSubtitle?: (resource: Resource) => string | undefined
  readonly tabMenuItems?: (resource: Resource) => readonly DropdownMenuItemSpec[]
  readonly tabScope?: string
  readonly workspaceId: string | null
  readonly resources: readonly Resource[]
  readonly storageKey: string | null
  readonly connectionKey: string
  readonly trustedLocal: boolean
  readonly diagnostics?: DiagnosticBuffer
}

export function useWorkbench(plugins: readonly WorkbenchPlugin[], context: Context) {
  const t = useT()
  const { resources, workspaceId, storageKey, connectionKey, trustedLocal, diagnostics } = context
  const [host] = useState(() => new WorkbenchHost())
  const previousKey = useRef<string | null>(null)
  const [disabled, setDisabled] = useState<readonly WorkbenchPlugin[]>([])
  const [registrations] = useState(() => new Map<WorkbenchPlugin, () => void>())
  const { owners, instances, layout } = useSyncExternalStore(host.subscribe, host.getSnapshot, host.getSnapshot)

  useLayoutEffect(() => {
    // Disconnecting keeps the same views. A different authenticated daemon
    // retires plugin subscriptions too, without saving over the old layout.
    const changed = storageKey && previousKey.current && previousKey.current !== storageKey
    if (storageKey) previousKey.current = storageKey
    if (changed || !storageKey) host.sync(null, [])
    host.configure(trustedLocal, diagnostics)
    for (const [plugin, stop] of registrations) {
      if (changed || !plugins.includes(plugin) || disabled.includes(plugin) || (plugin.localOnly && !trustedLocal)) {
        stop()
        registrations.delete(plugin)
      }
    }
    for (const plugin of plugins) {
      if (registrations.has(plugin) || disabled.includes(plugin) || (plugin.localOnly && !trustedLocal)) continue
      const stop = host.start(plugin)
      if (stop) registrations.set(plugin, stop)
    }
  }, [host, plugins, registrations, disabled, trustedLocal, diagnostics, storageKey])

  useLayoutEffect(() => {
    if (storageKey) host.sync(storageKey, resources)
  }, [host, storageKey, resources])

  useLayoutEffect(() => () => {
    host.dispose()
    registrations.clear()
  }, [host, registrations])

  const [viewsOpen, setViewsOpen] = useState(false)
  const pluginActions = plugins
    .filter(plugin => !plugin.required && (trustedLocal || !plugin.localOnly))
    .map(plugin => ({
      id: plugin.id,
      label: t(disabled.includes(plugin) ? 'layout.enable' : 'layout.disable', { label: t(plugin.label) }),
      onSelect: () => setDisabled(list => list.includes(plugin) ? list.filter(p => p !== plugin) : [...list, plugin])
    }))
  const workbenchActions = owners.flatMap(owner => owner.plugin.panels
    .filter(def => def.kind === 'workbench' && (!owner.plugin.localOnly || trustedLocal))
    .map(def => ({
      id: def.id, label: def.menu.label,
      open: () => {
        if (!storageKey || !host.execute(owner, def.commandId, workbenchResource)) return false
        context.onOpenView?.()
        return true
      }
    })))
  const menu = (
    <Popover open={viewsOpen} onOpenChange={setViewsOpen} side="top" trigger={
      <Button variant="ghost" size="sm" aria-label={t('nav.workspaceViews')} title={t('nav.workspaceViews')}>
        <LayersIcon size={16} aria-hidden />
      </Button>
    }>
      <nav className="hb-workspace-tools" aria-label={t('nav.workspaceViews')}>
        {owners.flatMap(owner => owner.plugin.localOnly && !trustedLocal ? [] : owner.plugin.panels.filter(def => def.kind === 'workbench').map(def => {
          const { menu } = def
          const label = t(menu.label)
          return (
            <Button key={menu.id} size="sm" disabled={!storageKey}
              onClick={() => {
                setViewsOpen(false)
                if (host.execute(owner, def.commandId, workbenchResource)) context.onOpenView?.()
              }} aria-label={label} title={label}>
              {menu.icon}<span>{label}</span>
            </Button>
          )
        }))}
        <DropdownMenu trigger={
          <Button size="sm" variant="ghost" aria-label={t('layout.tools')} title={t('layout.tools')}>
            <SlidersIcon size={15} aria-hidden /><span>{t('layout.tools')}</span>
          </Button>
        } items={[
          { id: 'reset', label: t('layout.reset'), onSelect: host.reset, disabled: !layout.root || !storageKey },
          ...pluginActions
        ]} />
      </nav>
    </Popover>
  )

  const views = new Map(instances.map(item => {
    const resource = item.definition.kind === 'workbench' ? workbenchResource : resources.find(r => r.workspaceId === item.workspaceId &&
      r.sessionId === item.sessionId && r.kind === item.definition.kind)
    return [item.id, { item, resource }] as const
  }))
  const focusedView = layout.focused ? views.get(layout.focused) : undefined

  const panel = layout.root && (
    <LayoutSurface
      layout={context.hidden ? { ...layout, focused: null } : layout}
      onChange={host.change}
      onClose={id => host.closeTab(id)}
      tabLeading={context.tabLeading}
      scope={id => views.get(id)?.resource?.tabScope}
      statusDot={id => views.get(id)?.resource?.statusDot}
      subtitle={id => {
        const resource = views.get(id)?.resource
        return resource && (context.tabSubtitle?.(resource) ?? resource.scopeLabel)
      }}
      menuItems={id => {
        const resource = views.get(id)?.resource
        return resource ? [...(context.tabMenuItems?.(resource) ?? [])] : []
      }}
      fullTitle={id => {
        const resource = views.get(id)?.resource
        return resource?.scopeLabel ? resource.scopeLabel + ' · ' + resource.title : undefined
      }}
      actions={id => {
        const resource = views.get(id)?.resource
        return resource && context.tabActions?.(resource)
      }}
      title={id => {
        const view = views.get(id)
        if (!view?.resource) return ''
        if (view.resource.kind === 'workbench') return t(view.item.definition.menu.label)
        return view.resource.sessionId ? view.resource.title :
          view.resource.title + ' · ' + t(view.item.definition.menu.label)
      }}
      renderPanel={(id, visible, focused) => {
        const view = views.get(id)
        if (!view?.resource) return null
        const { item, resource } = view
        if (item.owner.plugin.localOnly && !trustedLocal) return null
        if (item.phase === 'loading') return <div className="hb-panel-loading" role="status">{t('workbench.loading')}</div>
        const retry = (
          <EmptyState title={t('workbench.failed', { label: t(item.definition.menu.label) })}
            actions={<Button onClick={() => host.retry(item)}>{t('workbench.retry')}</Button>} />
        )
        if (!item.Panel || item.phase === 'failed') return retry
        return (
          <PanelBoundary key={item.revision} fallback={retry}
            onError={error => host.report({ pluginId: item.owner.plugin.id, phase: 'render', error })}>
            <item.Panel instanceId={id} resource={resource} visible={visible} focused={focused}
              messages={item.messages} trace={item.trace} inspect={item.inspect} connectionKey={connectionKey} />
          </PanelBoundary>
        )
      }}
    />
  )

  return {
    menu, panel, pluginActions, workbenchActions, hasSelection: Boolean(layout.focused),
    selectScope: host.selectScope,
    focusedResource: focusedView?.resource,
    requestSettings: host.requestSettings,
    activePlugins: owners.map(owner => owner.plugin),
    settings: owners.flatMap(owner => owner.plugin.settings ?? []),
    focusedSessionId: context.hidden ? undefined : focusedView?.resource?.sessionId,
    openSession: host.openSession,
    supports: (kind: Resource['kind']) => owners.some(o => o.plugin.panels.some(p => p.kind === kind)),
    workspaceId
  }
}
