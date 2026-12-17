import type { DiagnosticBuffer } from '@harbor/contracts'
import { Component, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Button, Popover, LayersIcon, DropdownMenu, EmptyState, SlidersIcon, useT, type DropdownMenuItemSpec
} from '../../design-system/index.js'
import { WorkbenchHost, workbenchResource, type Resource, type WorkbenchPlugin } from './host.js'
import { LayoutSurface, type ExtraScopeTab } from './LayoutSurface.js'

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
  readonly tabTrailing?: (resource: Resource) => ReactNode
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

  const [beside, setBeside] = useState<string>()
  const [pins, setPins] = useState<string[]>([])
  useLayoutEffect(() => {
    setBeside(undefined)
    if (!storageKey) return
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey + '.pins') ?? '[]')
      setPins(Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : [])
    } catch { setPins([]) }
  }, [storageKey])
  useLayoutEffect(() => {
    if (beside && !instances.some(item => item.id === beside)) setBeside(undefined)
  }, [beside, instances])
  function pin(session: string, value: boolean) {
    const next = value ? [...pins, session] : pins.filter(id => id !== session)
    setPins(next)
    if (storageKey) sessionStorage.setItem(storageKey + '.pins', JSON.stringify(next))
    if (value && host.isDismissed(session)) host.toggleSessionTab(session)
  }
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
        {owners.flatMap(owner => owner.plugin.localOnly && !trustedLocal ? [] : owner.plugin.panels.map(def => {
          const { menu } = def
          const candidates = def.kind === 'workbench' ? [workbenchResource] :
            resources.filter(r => r.workspaceId === workspaceId && r.kind === def.kind &&
              (!context.tabScope || r.tabScope === context.tabScope))
          const label = t(menu.label)
          const open = (resource: Resource) => {
            setViewsOpen(false)
            if (host.execute(owner, def.commandId, resource)) context.onOpenView?.()
          }
          const target = candidates[0]
          return def.kind === 'workspace' || def.kind === 'workbench' ? (
            <Button key={menu.id} size="sm" disabled={!target || !storageKey}
              onClick={() => target && open(target)} aria-label={label} title={label}>
              {menu.icon}<span>{label}</span>
            </Button>
          ) : (
            <DropdownMenu key={menu.id} trigger={
              <Button size="sm" disabled={!storageKey} aria-label={label} title={label}>
                {menu.icon}<span>{label}</span>
              </Button>
            } items={candidates.length ? candidates.map(r => ({
              id: r.sessionId!, label: r.title, onSelect: () => open(r)
            })) : [{ id: 'empty', label: t('layout.noSessions'), disabled: true, onSelect: () => {} }]} />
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
  const panel = layout.root && (
    <LayoutSurface
      layout={context.hidden ? { ...layout, focused: null } : layout}
      onChange={host.change}
      beside={beside}
      onSplitChange={setBeside}
      showTab={id => {
        const session = views.get(id)?.resource?.sessionId
        return !session || pins.includes(session)
      }}
      onClose={id => {
        const session = views.get(id)?.resource?.sessionId
        if (session && pins.includes(session)) pin(session, false)
        if (id === beside) setBeside(undefined)
        host.closeTab(id)
      }}
      tabLeading={context.tabLeading}
      scope={id => views.get(id)?.resource?.tabScope}
      statusDot={id => views.get(id)?.resource?.statusDot}
      closable={id => views.get(id)?.resource?.closable !== false}
      extraTabs={(activeId, openTabIds): readonly ExtraScopeTab[] => {
        const activeResource = views.get(activeId)?.resource
        const activeScope = activeResource?.tabScope
        if (!activeScope) return []
        const openSessionIds = new Set(
          openTabIds.map((id) => views.get(id)?.resource?.sessionId).filter((s): s is string => Boolean(s))
        )
        return resources
          .filter((r) => r.tabScope === activeScope && r.sessionId && pins.includes(r.sessionId) && !openSessionIds.has(r.sessionId) && !host.isDismissed(r.sessionId))
          .map((r) => ({
            id: r.sessionId!,
            onClose: r.closable ? () => pin(r.sessionId!, false) : undefined,
            title: r.title,
            fullTitle: r.scopeLabel ? r.scopeLabel + ' · ' + r.title : r.title,
            statusDot: r.statusDot,
            onSelect: () => host.openSession(r.sessionId!)
          }))
      }}
      tabTrailing={id => {
        const resource = views.get(id)?.resource
        return resource && context.tabTrailing?.(resource)
      }}
      menuItems={id => {
        const resource = views.get(id)?.resource
        if (!resource) return []
        const items = [...(context.tabMenuItems?.(resource) ?? [])]
        const session = resource.sessionId
        if (session) items.push({
          id: 'pin', label: t(pins.includes(session) ? 'tabs.hideSession' : 'tabs.showSession'),
          onSelect: () => pin(session, !pins.includes(session))
        })
        return items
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
    focusedResource: views.get(layout.focused ?? '')?.resource,
    requestSettings: host.requestSettings,
    activePlugins: owners.map(owner => owner.plugin),
    settings: owners.flatMap(owner => owner.plugin.settings ?? []),
    focusedSessionId: context.hidden ? undefined : views.get(layout.focused ?? '')?.resource?.sessionId,
    openSession: host.openSession,
    openWorkspaceView: (command: string, id: string) => {
      const owner = owners.find(o => o.plugin.panels.some(p => p.kind === 'workspace' && p.commandId === command))
      const resource = resources.find(r => r.workspaceId === id && r.kind === 'workspace')
      if (owner && resource && storageKey) host.execute(owner, command, resource)
    },
    toggleSessionTab: (session: string) => pin(session, !pins.includes(session)),
    pinned: (session: string) => pins.includes(session),
    isBeside: (session: string) => !!beside && views.get(beside)?.resource?.sessionId === session,
    endComparison: () => setBeside(undefined),
    compareWorkspace: () => setBeside(layout.focused ?? undefined),
    supports: (kind: Resource['kind']) => owners.some(o => o.plugin.panels.some(p => p.kind === kind))
  }
}
