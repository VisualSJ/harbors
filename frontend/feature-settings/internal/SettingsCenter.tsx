import { PluginBoundary } from '../../design-system/index.js'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Banner, BoxIcon, Button, CpuIcon, Field, FolderIcon, Input, Modal, PaletteIcon,
  Select, ServerIcon, SettingsIcon, TerminalIcon, useOverlayHistory, useT, type I18nKey
} from '../../design-system/index.js'
import { resolveSettingsLocation, settingsGroups, settingsLinks } from './navigation.js'
import { SettingsResources, type ConnectionSnapshot } from '../../state-settings/index.js'
import type { SettingSection, SettingsLocation } from '../../plugin-api/index.js'
import { AgentAdaptersPage } from './AgentAdaptersPage.js'
import { ResourceRootsPage } from './ResourceRootsPage.js'
import { AuthorizedBrowsersSection, HubGatewaySection, useHubStatusController } from './LanManager.js'
import { Appearance, TerminalPreview, useTerminalFields } from './SettingsPanel.js'
import './settings.css'

const EMPTY_TARGET_OPTION = '__hb_empty_target__'

interface DevicesContextValue {
  readonly conn: ConnectionSnapshot
  readonly remote: boolean
  readonly canManageLan: boolean
  readonly nodesPanel?: ReactNode
  readonly renderTargetNodesPanel?: (host: string) => ReactNode
  readonly remoteHostsPanel?: ReactNode
}

const DevicesContext = createContext<DevicesContextValue | null>(null)

function DevicesAndConnectionsSettings() {
  const t = useT()
  const ctx = useContext(DevicesContext)!
  const resources = useContext(SettingsResources)
  const [host, setHost] = useState('')
  const hubController = useHubStatusController(ctx.conn.state === 'connected', host)

  return (
    <div className="hb-pref-devices-stack">
      {resources?.hosts && <Select ariaLabel={t('prefs.targetHost')} options={resources.hosts.map(item => ({ value: item.id || 'local', label: item.name }))} value={host || 'local'} onValueChange={value => setHost(value === 'local' ? '' : value)} />}
      <section className="hb-settings-group" aria-label={t('prefs.hubSection')}>
        <h3>1. {t('prefs.hubSection')}</h3>
        <HubGatewaySection conn={ctx.conn} remote={ctx.remote} controller={hubController} host={host} />
      </section>

      <section className="hb-settings-group" aria-label={t('prefs.trustSection')}>
        <h3>2. {t('prefs.trustSection')}</h3>
        {host ? ctx.renderTargetNodesPanel?.(host) : ctx.nodesPanel}
        {ctx.remote && ctx.remoteHostsPanel}
        <AuthorizedBrowsersSection controller={hubController} />
      </section>
    </div>
  )
}

export const terminalSection: SettingSection = {
  id: 'terminal', group: 'device', label: 'nav.terminal', keywords: 'font size palette 字体 字号 配色',
  navigation: { group: { label: 'prefs.general', order: 10 }, order: 30, icon: TerminalIcon },
  offline: true, useFields: useTerminalFields, Page: TerminalPreview
}
export const settingsPlugin = {
  id: 'harbor.settings', label: 'settings.title', required: true, panels: [],
  settings: [
    { id: 'appearance', group: 'device', label: 'settings.appearance', keywords: 'theme language 语言 主题',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 10, icon: PaletteIcon },
      offline: true, Page: Appearance },
    { id: 'adapters', group: 'runtime', label: 'prefs.adapters',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 35, icon: BoxIcon },
      keywords: 'adapter agent plugin custom cursor opencode aider 适配器 插件 自定义 版本 兼容',
      Page: AgentAdaptersPage },
    { id: 'resources', group: 'runtime', label: 'prefs.resourceRoots',
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 38, icon: FolderIcon },
      keywords: 'resource roots folder directory path preview HARBOR_RESOURCE_ROOTS 授权 目录 资源 预览 文件',
      Page: ResourceRootsPage },
    { id: 'connection', group: 'service', label: 'prefs.devices', offline: true,
      aliases: ['nodes', 'phone'],
      navigation: { group: { label: 'prefs.general', order: 10 }, order: 40, icon: ServerIcon },
      keywords: '设备 连接 主机 节点 手机 局域网 配对 Hub E2EE SAS connection device host node phone LAN',
      Page: DevicesAndConnectionsSettings },
    { id: 'plugins', group: 'service', label: 'prefs.plugins', offline: true, Page: PluginSettings,
      navigation: { group: { label: 'prefs.advanced', order: 50 }, order: 10 }, visible: ctx => ctx.hasPluginActions }
  ] satisfies SettingSection[],
  Center: SettingsCenter
} as const

export type { SettingsLocation }
type PluginAction = { id: string; label: string; onSelect: () => void }
const PluginActions = createContext<{ actions: readonly PluginAction[]; disabled: boolean }>({ actions: [], disabled: false })
function PluginSettings() {
  const { actions, disabled } = useContext(PluginActions)
  return <div className="hb-pref-form">{actions.map(action =>
    <Button key={action.id} disabled={disabled} onClick={action.onSelect}>{action.label}</Button>)}</div>
}

export interface SettingsTargetSource {
  readonly placeholder: I18nKey
  readonly current?: string
  readonly options: readonly { readonly value: string; readonly label: string }[]
  readonly hideWhenSingle?: boolean
}

interface Props {
  pluginActions?: readonly PluginAction[]
  workbenchActions?: readonly { id: string; label: I18nKey; open: () => boolean }[]
  sections: SettingSection[]
  onLocation?: (location: SettingsLocation) => void
  initial: SettingsLocation
  onClose: () => void
  onDirtyChange?: (dirty: boolean) => void
  conn: ConnectionSnapshot
  sources: Record<string, SettingsTargetSource>
  remote?: boolean
  canManageLan?: boolean
  nodesPanel?: ReactNode
  renderTargetNodesPanel?: (host: string) => ReactNode
  remoteHostsPanel?: ReactNode
}
function Fields({ useFields }: { useFields: NonNullable<SettingSection['useFields']> }) {
  const t = useT()
  const fields = useFields()
  return <section className="hb-settings-grid">{fields.map(field => (
    <Field key={field.key} label={t(field.label)} htmlFor={'pref-' + field.key}>
      {field.type === 'select'
        ? <Select id={'pref-' + field.key} value={String(field.value)} options={field.choices ?? []} onValueChange={field.change} />
        : field.type === 'boolean' ? <input id={'pref-' + field.key} type="checkbox" checked={!!field.value}
          onChange={e => field.change(String(e.target.checked))} />
        : <Input id={'pref-' + field.key} type={field.type} min={field.min} max={field.max} value={String(field.value)}
          onChange={e => field.change(e.target.value)} />}
    </Field>
  ))}</section>
}

type Flag = { dirty: boolean; busy: boolean; tabs?: readonly string[] }
type FlagReport = (flag?: Flag, activeTab?: string) => void

function Section({ definition, location, close, report, active }: {
  definition: SettingSection; location: SettingsLocation; close: () => void; active: boolean
  report: FlagReport
}) {
  const t = useT()
  const { Page, useFields } = definition
  const activeTabRef = useRef(location.tab)
  activeTabRef.current = location.tab
  const status = useCallback((dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => {
    report(
      {
        dirty,
        busy,
        ...(dirtyTabs !== undefined
          ? { tabs: dirty ? [...dirtyTabs] : [] }
          : !dirty
            ? { tabs: [] }
            : {})
      },
      activeTabRef.current
    )
  }, [report])
  useEffect(() => () => report(), [report])
  return <div className="hb-pref-page" hidden={!active}>
    <PluginBoundary fallback={<Banner variant="danger">{t('workbench.failed', { label: t(definition.label) })}</Banner>}>
      {useFields && <Fields useFields={useFields} />}
      {Page && <Page target={location.target ?? ''} tab={location.tab} close={close} status={status} />}
    </PluginBoundary>
  </div>
}

function SettingsCenter({
  initial: rawInitial,
  onLocation,
  sections,
  conn,
  sources,
  onClose,
  onDirtyChange,
  pluginActions = [],
  workbenchActions = [],
  remote = false,
  canManageLan = false,
  nodesPanel,
  renderTargetNodesPanel,
  remoteHostsPanel
}: Props) {
  const t = useT()
  const sectionsRef = useRef(sections)
  sectionsRef.current = sections
  const lastEmittedRef = useRef<SettingsLocation | null>(null)
  const [current, navigate] = useState<SettingsLocation>(() => resolveSettingsLocation(rawInitial, sections))
  const [chosen, choose] = useState<Record<string, string>>(() => {
    const resolved = resolveSettingsLocation(rawInitial, sections)
    const initialKind = sections.find(s => s.id === resolved.section)?.target
    return resolved.target !== undefined && initialKind ? { [initialKind]: resolved.target } : {}
  })
  const [query, search] = useState('')
  const [list, showList] = useState(() => Boolean(rawInitial.browse))
  const [narrowSettings, setNarrowSettings] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 720px)').matches
      : false
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 720px)')
    const sync = () => setNarrowSettings(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  const mountedInitialRef = useRef(false)
  useEffect(() => {
    if (!mountedInitialRef.current) {
      mountedInitialRef.current = true
      return
    }
    const emitted = lastEmittedRef.current
    if (
      emitted &&
      emitted.section === rawInitial.section &&
      emitted.target === rawInitial.target &&
      emitted.tab === rawInitial.tab &&
      emitted.browse === rawInitial.browse
    ) {
      return
    }
    const resolved = resolveSettingsLocation(rawInitial, sectionsRef.current)
    const resolvedKind = sectionsRef.current.find(s => s.id === resolved.section)?.target
    navigate(resolved)
    if (resolved.target !== undefined && resolvedKind) {
      const id = resolved.target
      choose(old => old[resolvedKind] === id ? old : { ...old, [resolvedKind]: id })
    }
    showList(Boolean(rawInitial.browse))
  }, [rawInitial.section, rawInitial.target, rawInitial.tab, rawInitial.browse])
  const [confirm, setConfirm] = useState(false)
  const [flags, setFlags] = useState<Record<string, Flag>>({})
  const [reports] = useState(() => new Map<string, FlagReport>())
  const [visited, visit] = useState<Record<string, SettingsLocation>>({})
  function availablePage(location: SettingsLocation) {
    const section = sections.find(s => s.id === location.section)
    if (section?.target && !sources[section.target]?.options.some(option => option.value === location.target)) return
    return section
  }
  useEffect(() => {
    const removed = Object.keys(visited).filter(id => !availablePage(visited[id]!))
    if (!removed.length) return
    visit(old => {
      const next = { ...old }
      for (const id of removed) delete next[id]
      return next
    })
    for (const id of removed) reports.delete(id)
  }, [sections, sources, visited])
  const resolvedCurrent = resolveSettingsLocation(current, sections)
  const definition = sections.find(s => s.id === resolvedCurrent.section) ?? sections[0]
  const kind = definition?.target
  const source = kind ? sources[kind] : undefined
  const requested = resolvedCurrent.section === definition?.id ? resolvedCurrent.target : undefined
  const selected =
    requested !== undefined
      ? requested
      : kind
        ? chosen[kind] !== undefined
          ? chosen[kind]
          : source?.current
        : undefined
  const targets = source?.options ?? []
  const matchedTarget = selected !== undefined ? targets.find(x => x.value === selected) : targets[0]
  const target = matchedTarget?.value
  const tabs = definition?.navigation?.tabs
  const tab = tabs?.length
    ? tabs.find(item => resolvedCurrent.section === definition?.id && item.tab === resolvedCurrent.tab)?.tab ?? tabs[0]?.tab
    : resolvedCurrent.section === definition?.id ? resolvedCurrent.tab : undefined
  const key = JSON.stringify([definition?.id, target])
  const offline = conn.state !== 'connected' && !definition?.offline
  const empty = !!definition?.target && target === undefined
  const showTargetSelect = Boolean(
    kind &&
      source &&
      targets.length > 0 &&
      !(targets.length <= 1 && (source.hideWhenSingle ?? (kind === 'host' && !remote)))
  )
  useEffect(() => {
    if (!definition) return
    if (current.section !== definition.id) navigate({ section: definition.id, target: resolvedCurrent.target, tab: resolvedCurrent.tab })
    if (offline || empty) return
    if (rawInitial.section !== definition.id || rawInitial.target !== target || rawInitial.tab !== tab) {
      const nextLoc: SettingsLocation = {
        section: definition.id,
        target,
        tab,
        ...(list && rawInitial.browse ? { browse: true } : {})
      }
      lastEmittedRef.current = nextLoc
      onLocation?.(nextLoc)
    }
    visit(old => old[key] && old[key].tab === tab ? old : { ...old, [key]: { section: definition.id, target, tab } })
  }, [key, definition, current.section, resolvedCurrent.target, resolvedCurrent.tab, target, tab, offline, empty, list, rawInitial.browse, rawInitial.section, rawInitial.target, rawInitial.tab, onLocation])
  const dirty = Object.values(flags).some(f => f.dirty)
  const busy = Object.values(flags).some(f => f.busy)
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])
  useOverlayHistory(true, () => {
    if (busy) return false
    if (dirty) {
      setConfirm(true)
      return false
    }
    onClose()
    return true
  })
  useOverlayHistory(narrowSettings && !list, () => {
    showList(true)
    return true
  })
  function close() {
    if (busy) return
    if (dirty) setConfirm(true)
    else onClose()
  }
  if (!definition) return null
  const title = t(settingsLinks(definition).find(link => link.tab === tab)?.label ?? definition.label)
  const term = query.trim().toLowerCase()
  const groups = Array.from(settingsGroups(sections, t, term), ([label, entries]) => ({
    label, entries, actions: label === 'prefs.advanced'
      ? workbenchActions.filter(action => t(action.label).toLowerCase().includes(term)) : []
  })).filter(group => group.entries.length || group.actions.length)
  return <Modal open title={t('settings.title')} className="hb-prefs" onClose={close} closeOnBackdrop={!dirty}
    footer={confirm ? <>
      <span>{t('bot.confirmDiscard')}</span>
      <Button onClick={() => setConfirm(false)}>{t('bot.keepEditing')}</Button>
      <Button variant="danger" disabled={busy} onClick={onClose}>{t('bot.discard')}</Button>
    </> : undefined}>
    <div className="hb-pref-layout" data-list={list} data-confirm={confirm ? 'true' : undefined}>
      <nav aria-label={t('settings.title')}>
        <Input type="search" value={query} aria-label={t('prefs.search')} placeholder={t('prefs.search')}
          onChange={e => search(e.target.value)} />
        {!groups.length && <p>{t('prefs.none')}</p>}
        {groups.map(group => (
          <div key={group.label}>
            <h4>{t(group.label)}</h4>
            {group.entries.map(({ section, tab: pageTab, label }) => {
              const Icon = section.navigation?.icon ?? SettingsIcon
              const entryDirty = Object.entries(visited).some(([id, v]) => {
                if (v.section !== section.id) return false
                const flag = flags[id]
                if (!flag?.dirty) return false
                if (pageTab === undefined) return true
                return flag.tabs !== undefined ? flag.tabs.includes(pageTab) : v.tab === pageTab
              })
              return <button key={JSON.stringify([section.id, pageTab])} type="button"
                aria-current={definition.id === section.id && tab === pageTab ? 'page' : undefined}
                onClick={() => { navigate({ section: section.id, tab: pageTab }); showList(false) }}>
                <Icon size={16} aria-hidden />{t(label)}
                {entryDirty && ' •'}
              </button>
            })}
            {group.actions.map(action => <button key={action.id} type="button" disabled={dirty || busy || conn.state !== 'connected'}
              onClick={() => { if (action.open()) onClose() }}><CpuIcon size={16} aria-hidden />{t(action.label)}</button>)}
          </div>
        ))}
      </nav>
      <section className="hb-pref-main">
        <header>
          <button className="hb-pref-back" type="button" onClick={() => showList(true)}>‹ {t('prefs.back')}</button>
          <h2>{title}</h2>
          {showTargetSelect && kind && source && <Select
            ariaLabel={t(source.placeholder)}
            placeholder={t(source.placeholder)}
            options={targets.map(option => ({
              value: option.value === '' ? EMPTY_TARGET_OPTION : option.value,
              label: option.label
            }))}
            value={target === undefined ? '' : target === '' ? EMPTY_TARGET_OPTION : target}
            onValueChange={value => {
              const decoded = value === EMPTY_TARGET_OPTION ? '' : value
              choose(old => ({ ...old, [kind]: decoded }))
              navigate({ section: definition.id, tab, target: decoded })
            }} />}
        </header>
        {offline ? <p>{t('prefs.offline')}</p> : empty ? <p>{t(selected !== undefined ? 'prefs.missing' : 'prefs.noTarget')}</p> : null}
        <DevicesContext.Provider value={{ conn, remote, canManageLan, nodesPanel, renderTargetNodesPanel, remoteHostsPanel }}><PluginActions.Provider value={{ actions: pluginActions, disabled: dirty || busy }}>
          {Object.entries(visited).map(([id, location]) => {
            const s = availablePage(location)
            if (!s) return null
            if (!reports.has(id)) reports.set(id, (flag, activeTab) => setFlags(old => {
              const next = { ...old }
              if (!flag) {
                delete next[id]
                return next
              }
              const prev = old[id]
              let nextTabs = flag.tabs
              if (nextTabs === undefined) {
                if (!flag.dirty) nextTabs = []
                else if (prev?.dirty && prev.tabs && prev.tabs.length > 0) nextTabs = prev.tabs
                else if (activeTab !== undefined) nextTabs = [activeTab]
              }
              next[id] = { dirty: flag.dirty, busy: flag.busy, ...(nextTabs !== undefined ? { tabs: nextTabs } : {}) }
              return next
            }))
            return <Section key={id} definition={s} location={location} close={close}
              report={reports.get(id)!} active={key === id && !offline} />
          })}
        </PluginActions.Provider></DevicesContext.Provider>
      </section>
    </div>
  </Modal>
}
