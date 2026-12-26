import { settingsRoute, type WorkbenchInspection, type ObjectView, type OpenSessionOutcome, type SettingSection } from '../../plugin-api/index.js'
import { randomUuid, type DiagnosticBuffer, type DiagnosticInput, type TraceContext } from '@harbor/contracts'
import type { ComponentType, ReactNode } from 'react'
import {
  isDynamicChunkLoadError,
  tryAutoReloadForStaleChunk,
  type I18nKey,
  type StatusDotTone
} from '../../design-system/index.js'
import { activate, emptyLayout, panelIds, place, remove, singlePane, visibleIds, type Layout } from './layout.js'
import { loadHiddenSessions, saveHiddenSessions, loadLayout, saveLayout, type PanelRef } from './persistence.js'
import { checkDeclarations, follow, MessageRouter, span, WorkbenchRequestError,
  type Binding, type MessageDeclarations, type WorkbenchMessages } from './messages.js'

export interface ResourceStatusDot {
  readonly tone: StatusDotTone
  readonly pulse?: boolean
  readonly label?: string
}

export interface Resource {
  readonly kind: 'workbench' | 'workspace' | 'structured' | 'pty'
  readonly workspaceId: string
  readonly sessionId?: string
  readonly tabScope?: string
  readonly scopeLabel?: string
  readonly title: string
  readonly statusDot?: ResourceStatusDot
  readonly closable?: boolean
}

// A global view never borrows the project currently selected in the sidebar.
export const workbenchResource: Resource = Object.freeze({ kind: 'workbench', workspaceId: '@workbench', title: '' })

export type { WorkbenchInspection } from '../../plugin-api/index.js'

export interface PanelContext {
  readonly instanceId: string
  readonly resource: Resource
  readonly visible: boolean
  readonly focused: boolean
  readonly connectionKey: string
  readonly reconnectEpoch?: number
  readonly messages: WorkbenchMessages
  readonly trace?: TraceContext
  readonly inspect?: () => WorkbenchInspection
}

export interface Scope {
  readonly onDispose: (cleanup: () => void) => void
  readonly messages: WorkbenchMessages
}

export interface PanelDefinition {
  readonly id: string
  readonly kind: Resource['kind']
  readonly commandId: string
  readonly menu: { readonly id: string; readonly label: I18nKey; readonly icon?: ReactNode }
  readonly load: (scope: Scope) => Promise<ComponentType<PanelContext>>
}

export interface WorkbenchPlugin extends MessageDeclarations {
  readonly id: string
  readonly label: I18nKey
  readonly panels: readonly PanelDefinition[]
  readonly objectViews?: readonly ObjectView[]
  readonly settings?: readonly SettingSection[]
  readonly required?: boolean
  readonly inspect?: boolean
  readonly activate?: (scope: Scope & { onFact(listener: (event: Fact) => void): void }) => void
}

type Fact =
  | { type: 'opened' | 'activated' | 'closed'; id: string }
  | { type: 'visibilityChanged'; id: string; visible: boolean }
  | { type: 'layout.changed' }

interface Diagnostic {
  readonly pluginId: string
  readonly phase: 'register' | 'load' | 'render' | 'dispose' | 'listener'
  readonly error: unknown
}

// A void callback can still be an async function. Observe its rejection
// without delaying the next listener, cleanup, or registration.
function safely(action: () => unknown, failed: (error: unknown) => void = () => {}) {
  try {
    const result = action()
    if (result && typeof result === 'object' && 'then' in result) void Promise.resolve(result).catch(failed)
  } catch (error) { failed(error) }
}

function defaultObserver(event: Diagnostic) {
  const denied = event.error instanceof WorkbenchRequestError && event.error.code === 'FORBIDDEN'
  console.error('Workbench', event.phase, denied ? 'UNAUTHORIZED' : 'INTERNAL')
}

class Lifetime {
  readonly controller = new AbortController()
  private cleanups: Array<() => void> | null = []
  constructor(private readonly failed: (error: unknown) => void) {}

  onDispose = (fn: () => void) => {
    if (this.cleanups) this.cleanups.push(fn)
    else this.run(fn)
  }

  private run(fn: () => void) {
    safely(fn, this.failed)
  }

  dispose() {
    this.controller.abort()
    const cleanups = this.cleanups
    this.cleanups = null
    cleanups?.reverse().forEach(fn => this.run(fn))
  }
}

interface Owner {
  readonly plugin: WorkbenchPlugin
  readonly lifetime: Lifetime
  readonly binding: Binding
  facts: number
}

interface Instance extends PanelRef {
  readonly owner: Owner
  readonly definition: PanelDefinition
  readonly lifetime: Lifetime
  readonly binding: Binding
  readonly messages: WorkbenchMessages
  readonly inspect?: () => WorkbenchInspection
  readonly trace?: TraceContext
  readonly revision: number
  readonly phase: 'loading' | 'failed' | 'ready'
  readonly failureKind?: 'stale_chunk' | 'error'
  readonly Panel?: ComponentType<PanelContext>
}

interface Snapshot {
  readonly owners: readonly Owner[]
  readonly instances: readonly Instance[]
  readonly layout: Layout
}

function settingAliasId(alias: NonNullable<SettingSection['aliases']>[number]) {
  return typeof alias === 'string' ? alias : alias.id
}

function ids(plugin: WorkbenchPlugin) {
  const extra = Object.keys(plugin.handlers ?? {}).filter(key => !plugin.panels.some(p => p.commandId === key))
  return [
    plugin.id,
    ...(plugin.settings ?? []).flatMap(s => [
      'settings/' + s.id,
      ...(s.aliases ?? []).map(a => 'settings/' + settingAliasId(a))
    ]),
    ...plugin.panels.flatMap(p => [p.id, p.commandId, p.menu.id]),
    ...(plugin.objectViews ?? []).map(view => 'object-view/' + view.kind),
    ...extra
  ]
}

function matches(ref: Pick<PanelRef, 'workspaceId' | 'sessionId'>, resource: Resource) {
  return ref.workspaceId === resource.workspaceId && ref.sessionId === resource.sessionId
}

export class WorkbenchHost {
  private snapshot: Snapshot = { owners: [], instances: [], layout: emptyLayout() }
  private readonly listeners = new Set<() => void>()
  private readonly facts = new Set<(event: Fact) => void>()
  private readonly stopping = new Set<Owner>()
  private readonly registering = new Set<string>()
  private resources: readonly Resource[] = []
  // A dismissed tab stays in the session catalog, including tabs that were never mounted.
  private dismissed = new Set<string>()
  private readonly lastSession = new Map<string, string>()
  private selectedScope: string | undefined
  private storageKey: string | null = null
  private online = false
  private revision = 0
  private connection = new AbortController()
  private diagnostics?: DiagnosticBuffer
  private readonly router = new MessageRouter({
    settings: (source, target) => {
      const plugin = this.snapshot.owners.find(o => o.plugin === source.manifest)?.plugin
      const section = plugin?.settings?.find(
        s => s.id === target.section || s.aliases?.some(a => settingAliasId(a) === target.section)
      )
      return !!section && (!!section.offline || this.online)
    },
    connection: () => this.online ? this.connection.signal : undefined,
    active: binding => binding.caller.instanceId ?
      this.snapshot.instances.some(i => i.binding === binding) : this.snapshot.owners.some(o => o.binding === binding),
    provider: method => this.snapshot.owners.find(o => !this.stopping.has(o) && o.plugin.handlers?.[method])?.binding,
    open: (...args) => this.openTarget(...args),
    owns: (provider, method, event) => this.snapshot.instances.some(item =>
      item.owner.plugin === provider.manifest && item.phase === 'ready' && item.id === event.instanceId &&
      item.definition.commandId === method && item.workspaceId === event.workspaceId),
    report: (pluginId, error) => this.report({ pluginId, phase: 'listener', error }),
    record: entry => this.record(entry)
  })

  constructor(private readonly observe: (event: Diagnostic) => void = defaultObserver) {}

  configure(diagnostics?: DiagnosticBuffer) {
    this.diagnostics = diagnostics
  }

  private record(event: DiagnosticInput) {
    safely(() => this.diagnostics?.record(event))
  }

  private lifecycle(name: string, phase: 'completed' | 'failed', caller: Binding['caller'], trace = span()) {
    if (trace) this.record({ trace, name, ...caller, source: 'workbench',
      target: name.startsWith('plugin.') ? 'plugin' : 'panel', phase })
  }

  report(event: Diagnostic) {
    if (event.phase === 'render') this.lifecycle('panel.render', 'failed', { pluginId: event.pluginId })
    safely(() => this.observe(event))
  }

  getSnapshot = () => this.snapshot

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onFact(listener: (event: Fact) => void) {
    this.facts.add(listener)
    return () => this.facts.delete(listener)
  }

  private emit(event: Fact) {
    for (const listener of [...this.facts]) {
      if (this.facts.has(listener)) this.notify(() => listener(event))
    }
  }

  private notify(listener: () => void, pluginId = 'workbench') {
    safely(listener, error => this.report({ pluginId, phase: 'listener', error }))
  }

  private publish(next: Snapshot) {
    const prev = this.snapshot
    next = { ...next, layout: singlePane(next.layout) }
    if (prev.layout.focused !== next.layout.focused) {
      const item = next.instances.find(i => i.id === next.layout.focused)
      const resource = item && this.resources.find(r => matches(item, r) && r.kind === item.definition.kind)
      if (resource?.tabScope) {
        this.selectedScope = resource.tabScope
        if (resource.sessionId) {
          this.setHidden(resource.sessionId, false)
          this.lastSession.set(resource.tabScope, resource.sessionId)
        }
      }
    }
    this.snapshot = next
    if (prev.layout !== next.layout) {
      if (this.storageKey && this.online) saveLayout(this.storageKey, next.layout, next.instances)
      const before = new Set(panelIds(prev.layout))
      const after = new Set(panelIds(next.layout))
      for (const id of before) if (!after.has(id)) this.emit({ type: 'closed', id })
      for (const id of after) if (!before.has(id)) this.emit({ type: 'opened', id })
      if (next.layout.focused && prev.layout.focused !== next.layout.focused) {
        this.emit({ type: 'activated', id: next.layout.focused })
      }
      const was = new Set(visibleIds(prev.layout))
      const now = new Set(visibleIds(next.layout))
      for (const id of new Set([...was, ...now])) {
        if (was.has(id) !== now.has(id)) this.emit({ type: 'visibilityChanged', id, visible: now.has(id) })
      }
      this.emit({ type: 'layout.changed' })
    }
    for (const listener of [...this.listeners]) if (this.listeners.has(listener)) this.notify(listener)
  }

  private scope(pluginId: string) {
    return new Lifetime(error => this.report({ pluginId, phase: 'dispose', error }))
  }

  start(plugin: WorkbenchPlugin): (() => void) | undefined {
    const taken = new Set(this.snapshot.owners.flatMap(o => ids(o.plugin)))
    const keys = ids(plugin)
    const invalid = keys.find(key => !key.trim() || taken.has(key) || this.registering.has(key))
    const lifetime = this.scope(plugin.id)
    const binding = { caller: Object.freeze({ pluginId: plugin.id }), manifest: plugin, signal: lifetime.controller.signal }
    const owner: Owner = { plugin, lifetime, binding, facts: 0 }
    try {
      if (plugin.inspect && plugin.panels.some(p => p.kind !== 'workbench')) {
        throw new WorkbenchRequestError('FORBIDDEN')
      }
      checkDeclarations(plugin)
      for (const view of plugin.objectViews ?? []) {
        if (!view.kind.trim() || !view.View || ['structured', 'pty'].includes(view.kind)) {
          throw new Error('Invalid or reserved object kind')
        }
      }
      if (plugin.handlers?.[settingsRoute.method] && plugin.id !== settingsRoute.provider) {
        throw new WorkbenchRequestError('FORBIDDEN')
      }
      for (const section of plugin.settings ?? []) {
        if (!section.id.trim() || (!section.Page && !section.useFields)) throw new Error('Invalid settings section')
        if (section.aliases?.some(alias => !settingAliasId(alias).trim())) throw new Error('Invalid settings alias')
      }
      if (invalid !== undefined || new Set(keys).size !== keys.length) {
        throw new Error('Invalid or duplicate contribution ID: ' + (invalid ?? plugin.id))
      }
      for (const key of keys) this.registering.add(key)
      plugin.activate?.({
        messages: this.router.bind(binding),
        onDispose: lifetime.onDispose,
        onFact: listener => {
          if (binding.signal.aborted) return
          owner.facts++
          lifetime.onDispose(this.onFact(event => {
            if (!binding.signal.aborted) this.notify(() => listener(event), plugin.id)
          }))
        }
      })
    } catch (error) {
      lifetime.dispose()
      this.lifecycle('plugin.activate', 'failed', binding.caller)
      this.report({ pluginId: plugin.id, phase: 'register', error })
      return
    } finally {
      if (invalid === undefined) for (const key of keys) this.registering.delete(key)
    }
    this.publish({ ...this.snapshot, owners: [...this.snapshot.owners, owner] })
    this.lifecycle('plugin.activate', 'completed', binding.caller)
    return () => this.stop(owner)
  }

  requestSettings = (pluginId: string, target: import('../../plugin-api/index.js').SettingsTarget) => {
    const source = this.snapshot.owners.find(owner => owner.plugin.id === pluginId)
    if (!source) return Promise.reject(new WorkbenchRequestError('UNAVAILABLE'))
    return this.router.bind(source.binding).request(settingsRoute.method, target)
  }

  private stop(owner: Owner) {
    if (!this.snapshot.owners.includes(owner) || this.stopping.has(owner)) return
    this.stopping.add(owner)
    owner.lifetime.controller.abort()
    this.release(item => item.owner === owner)
    this.publish({ ...this.snapshot, owners: this.snapshot.owners.filter(o => o !== owner) })
    owner.lifetime.dispose()
    this.lifecycle('plugin.deactivate', 'completed', owner.binding.caller)
    this.stopping.delete(owner)
  }

  private release(predicate: (item: Instance) => boolean) {
    const { layout, instances } = this.snapshot
    const retiring = instances.filter(predicate)
    if (!retiring.length) return
    const kept = instances.filter(item => !predicate(item))
    let remaining = retiring.reduce((tree, item) => remove(tree, item.id), layout)
    // Closing a tool or archiving a session must not expose a neighboring Bot or project.
    const scope = this.selectedScope
    if (scope && remaining.root && retiring.some(item => item.id === layout.focused)) {
      const candidates = kept.filter(item => this.resources.some(r => r.tabScope === scope && matches(item, r)))
      const last = this.lastSession.get(scope)
      const target = candidates.find(item => last && item.sessionId === last) ?? candidates[0]
      remaining = target ? activate(remaining, target.id) : { ...remaining, focused: null }
    }
    this.publish({ ...this.snapshot, instances: kept, layout: remaining })
    for (const item of retiring) {
      item.lifetime.dispose()
      this.lifecycle('panel.dispose', 'completed', item.binding.caller)
    }
  }

  close = (id: string) => this.release(item => item.id === id)
  isDismissed = (sessionId: string) => this.dismissed.has(sessionId)

  private setHidden(sessionId: string, hidden: boolean) {
    if (this.isDismissed(sessionId) === hidden) return
    if (hidden) this.dismissed.add(sessionId)
    else this.dismissed.delete(sessionId)
    saveHiddenSessions(this.dismissed)
  }

  toggleSessionTab = (sessionId: string) => {
    if (!this.resources.some(r => r.sessionId === sessionId && r.closable)) return
    if (this.isDismissed(sessionId)) {
      this.setHidden(sessionId, false)
      if (!this.snapshot.layout.focused) this.openSession(sessionId)
      this.publish({ ...this.snapshot })
      return
    }
    const item = this.snapshot.instances.find(i => i.sessionId === sessionId)
    if (item) this.closeTab(item.id)
    else this.dismissLazyTab(sessionId)
  }

  dismissLazyTab = (sessionId: string) => {
    this.setHidden(sessionId, true)
    this.publish({ ...this.snapshot })
  }

  // Close a view only. Its backing session remains available to openSession.
  closeTab = (id: string) => {
    const item = this.snapshot.instances.find(view => view.id === id)
    if (!item) return
    const resource = this.resources.find(r => matches(item, r))
    if (resource?.closable === false) return
    const active = this.snapshot.layout.focused === id
    if (resource?.sessionId) this.setHidden(resource.sessionId, true)
    this.close(id)
    if (active && !this.snapshot.layout.focused && resource?.tabScope) {
      this.selectScope(resource.tabScope)
    }
  }

  reset = () => this.release(() => true)

  change = (layout: Layout) => {
    const tabs = panelIds(layout)
    const ids = new Set(tabs)
    if (layout === this.snapshot.layout || ids.size !== tabs.length || ids.size !== this.snapshot.instances.length ||
        !this.snapshot.instances.every(item => ids.has(item.id))) return
    this.publish({ ...this.snapshot, layout })
  }

  settingsFor(owner: Owner): readonly SettingSection[] {
    return (owner.plugin.settings ?? []).map(section => ({
      ...section,
      inspect: owner.plugin.inspect ? () => {
        if (!this.online || owner.binding.signal.aborted || !this.snapshot.owners.includes(owner)) {
          throw new WorkbenchRequestError('FORBIDDEN')
        }
        return this.inspectionSnapshot()
      } : undefined
    }))
  }

  private inspect(binding: Binding): WorkbenchInspection {
    if (binding.signal.aborted || !this.online ||
        !this.snapshot.instances.some(item => item.binding === binding && item.owner.plugin.inspect)) {
      throw new WorkbenchRequestError('FORBIDDEN')
    }
    return this.inspectionSnapshot()
  }

  private inspectionSnapshot(): WorkbenchInspection {
    const { owners, instances, layout } = this.snapshot
    const visible = new Set(visibleIds(layout))
    return {
      plugins: owners.map(o => ({ id: o.plugin.id, subscriptions: o.facts + this.router.count(o.binding) })),
      panels: instances.map(i => ({
        id: i.id, pluginId: i.owner.plugin.id, visible: visible.has(i.id), subscriptions: this.router.count(i.binding)
      }))
    }
  }

  private create(owner: Owner, definition: PanelDefinition, ref: PanelRef, trace?: TraceContext): Instance {
    const { id, panelId, workspaceId, sessionId } = ref
    const lifetime = this.scope(owner.plugin.id)
    follow(lifetime.controller, owner.binding.signal)
    const binding: Binding = {
      caller: Object.freeze({ pluginId: owner.plugin.id, instanceId: id }),
      signal: lifetime.controller.signal,
      manifest: owner.plugin, sessionId, workspaceId: definition.kind === 'workbench' ? undefined : workspaceId
    }
    return {
      id, panelId, workspaceId, sessionId, owner, definition, trace,
      binding, lifetime, messages: this.router.bind(binding), revision: ++this.revision, phase: 'loading',
      inspect: definition.kind === 'workbench' && owner.plugin.inspect ? () => this.inspect(binding) : undefined
    }
  }

  private async load(item: Instance) {
    // Simultaneous opens can update the trace while the same load is pending.
    // The binding changes only on close, retry or a new activation.
    const current = () => !item.binding.signal.aborted && this.snapshot.instances.some(i => i.binding === item.binding)
    if (!current()) return
    let Panel: ComponentType<PanelContext> | undefined
    let staleChunk = false
    try {
      Panel = await item.definition.load({ onDispose: item.lifetime.onDispose, messages: item.messages })
    } catch (error) {
      if (!current()) return
      staleChunk = isDynamicChunkLoadError(error)
      this.report({ pluginId: item.owner.plugin.id, phase: 'load', error })
      if (staleChunk) {
        tryAutoReloadForStaleChunk()
      }
    }
    if (!current()) return
    this.lifecycle('panel.load', Panel ? 'completed' : 'failed', item.binding.caller, span(item.trace))
    this.publish({
      ...this.snapshot,
      instances: this.snapshot.instances.map(i =>
        i.binding === item.binding
          ? {
              ...i,
              phase: Panel ? 'ready' : 'failed',
              failureKind: Panel ? undefined : staleChunk ? 'stale_chunk' : 'error',
              Panel
            }
          : i
      )
    })
    if (!Panel) item.lifetime.dispose()
  }

  retry(item: Instance) {
    if (!this.snapshot.instances.includes(item) || this.stopping.has(item.owner)) return
    const next = this.create(item.owner, item.definition, item)
    this.publish({ ...this.snapshot, instances: this.snapshot.instances.map(i => i === item ? next : i) })
    item.lifetime.dispose()
    void this.load(next)
  }

  private async openTarget(
    provider: Binding, command: string, workspaceId: string, controller: AbortController, trace?: TraceContext
  ): Promise<string> {
    const { signal } = controller
    const owner = this.snapshot.owners.find(o => o.binding === provider)
    const resource = this.resources.find(r => r.kind === 'workspace' && r.workspaceId === workspaceId)
    if (!owner || !resource) throw new WorkbenchRequestError('UNAVAILABLE')
    const id = this.execute(owner, command, resource, trace)
    const item = this.snapshot.instances.find(i => i.id === id)
    if (!item) throw new WorkbenchRequestError('UNAVAILABLE')
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        const current = this.snapshot.instances.find(i => i.binding === item.binding)
        if (!signal.aborted && current?.phase === 'loading') return
        off()
        signal.removeEventListener('abort', check)
        if (signal.aborted || !current) reject(new WorkbenchRequestError('CANCELLED'))
        else if (current.phase === 'failed') reject(new WorkbenchRequestError('HANDLER_FAILED'))
        else resolve()
      }
      const off = this.subscribe(check)
      signal.addEventListener('abort', check, { once: true })
      check()
    })
    follow(controller, item.binding.signal)
    if (signal.aborted) throw new WorkbenchRequestError('CANCELLED')
    if (trace) this.record({ name: command, trace, ...item.binding.caller,
      workspaceId, source: 'plugin', target: 'panel', phase: 'committed' })
    return item.id
  }

  execute(owner: Owner, commandId: string, resource: Resource, trace?: TraceContext) {
    if (!this.online || !this.snapshot.owners.includes(owner) || this.stopping.has(owner)) return
    const def = owner.plugin.panels.find(p => p.commandId === commandId)
    if (!def || def.kind !== resource.kind) return
    if (def.kind === 'workbench' ? !matches(workbenchResource, resource) :
        !this.resources.some(r => r.kind === def.kind && matches(r, resource))) return
    const { layout, instances } = this.snapshot
    const found = instances.find(i => matches(i, resource) &&
      (i.panelId === def.id || (def.kind === 'pty' && i.definition.kind === 'pty')))
    if (found) {
      const next = activate(layout, found.id)
      if (trace) this.publish({ ...this.snapshot, layout: next,
        instances: instances.map(i => i === found ? { ...i, trace } : i) })
      else this.change(next)
      return found.id
    }
    const id = randomUuid()
    const item = this.create(owner, def, {
      id, panelId: def.id, workspaceId: resource.workspaceId, sessionId: resource.sessionId
    }, trace)
    this.publish({ ...this.snapshot, instances: [...instances, item],
      layout: place(layout, id) })
    void this.load(item)
    return id
  }

  isOnline = () => this.online

  openSession = (sessionId: string) => {
    const resource = this.resources.find(r => r.sessionId === sessionId)
    if (!resource) return
    for (const owner of this.snapshot.owners) {
      const panel = owner.plugin.panels.find(p => p.kind === resource.kind)
      if (panel) return this.execute(owner, panel.commandId, resource)
    }
  }

  openSessionOutcome = (sessionId: string): OpenSessionOutcome => {
    if (!this.online) return { status: 'unavailable', reason: 'host_not_ready' }
    const resource = this.resources.find(r => r.sessionId === sessionId)
    if (!resource) return { status: 'unavailable', reason: 'not_found' }
    for (const owner of this.snapshot.owners) {
      const panel = owner.plugin.panels.find(p => p.kind === resource.kind)
      if (!panel) continue
      if (this.stopping.has(owner)) return { status: 'unavailable', reason: 'host_not_ready' }
      return this.execute(owner, panel.commandId, resource)
        ? { status: 'opened' }
        : { status: 'unavailable', reason: 'host_not_ready' }
    }
    return { status: 'unavailable', reason: 'host_not_ready' }
  }

  // Resource details keep existing tabs mounted, including unsent drafts and live terminals.
  showScopeHome = (scope: string) => {
    this.selectedScope = scope
    const { layout } = this.snapshot
    if (layout.focused) this.change({ ...layout, focused: null })
  }

  selectScope = (scope: string, preferred?: string, priority?: string) => {
    if (!this.online) return
    this.selectedScope = scope
    const sessions = this.resources.filter(r => r.tabScope === scope && r.sessionId && !this.isDismissed(r.sessionId))
    const choices = [priority, this.lastSession.get(scope), preferred, ...sessions.map(r => r.sessionId)]
    for (const id of new Set(choices)) {
      if (id && sessions.some(r => r.sessionId === id) && this.openSession(id)) return
    }
    // Keep tabs mounted but hide the previous selection while the shell displays its empty state.
    const { layout } = this.snapshot
    if (layout.focused) this.change({ ...layout, focused: null })
  }

  // null means disconnected or still validating the new connection. Never prune on partial lists.
  sync(key: string | null, resources: readonly Resource[]) {
    this.online = false
    if (!key || key !== this.storageKey) {
      this.connection.abort()
      this.connection = new AbortController()
    }
    if (!key) return
    this.resources = resources
    const valid = (ref: PanelRef, def: PanelDefinition) =>
      def.kind === 'workbench' ? matches(ref, workbenchResource) : resources.some(r => r.kind === def.kind && matches(ref, r))
    if (key === this.storageKey) {
      this.online = true
      this.release(item => !valid(item, item.definition))
      return
    }
    this.reset()
    this.lastSession.clear()
    this.dismissed = loadHiddenSessions()
    this.selectedScope = undefined
    this.storageKey = key
    this.online = true
    const definitions = new Map(this.snapshot.owners.flatMap(owner =>
      owner.plugin.panels.map(def => [def.id, { owner, def }] as const)))
    const restored = loadLayout(key,
      ref => {
        const entry = definitions.get(ref.panelId)
        return !!entry && (!ref.sessionId || !this.isDismissed(ref.sessionId)) && valid(ref, entry.def)
      },
      ref => definitions.get(ref.panelId)?.def.kind === 'pty'
    )
    if (!restored) return
    const instances = restored.instances.map(ref => {
      const entry = definitions.get(ref.panelId)!
      return this.create(entry.owner, entry.def, ref)
    })
    this.publish({ ...this.snapshot, instances, layout: restored.layout })
    for (const item of instances) void this.load(item)
  }

  dispose() {
    this.online = false
    this.connection.abort()
    this.storageKey = null
    for (const owner of this.snapshot.owners) this.stop(owner)
    this.facts.clear()
    this.listeners.clear()
  }
}
