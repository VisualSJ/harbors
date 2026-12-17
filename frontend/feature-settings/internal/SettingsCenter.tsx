import { PluginBoundary } from '../../design-system/index.js'
import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import {
  Banner, Button, CpuIcon, Field, Input, Modal, PaletteIcon,
  Select, ServerIcon, SettingsIcon, TerminalIcon, useT, type I18nKey
} from '../../design-system/index.js'
import { settingsGroups, settingsLinks } from './navigation.js'
import type { ConnectionSnapshot } from '../../state-settings/index.js'
import type { SettingSection } from '../../plugin-api/index.js'
import { LanManager } from './LanManager.js'
import { ConnectionPage } from './ConnectionModal.js'
import { Appearance, TerminalPreview, useTerminalFields } from './SettingsPanel.js'
import './settings.css'

const Connection = createContext<ConnectionSnapshot | null>(null)
function ConnectionSettings() {
  const conn = useContext(Connection)!
  return <ConnectionPage conn={conn} />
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
    { id: 'phone', group: 'service', label: 'prefs.phone', localOnly: true,
      navigation: { group: { label: 'prefs.devices', order: 40 }, order: 20 },
      visible: ctx => ctx.canManageLan, keywords: '手机 局域网 授权 phone LAN', Page: () => <LanManager /> },
    { id: 'connection', group: 'service', label: 'conn.local', offline: true, localOnly: true,
      navigation: { group: { label: 'prefs.devices', order: 40 }, order: 30, icon: ServerIcon }, Page: ConnectionSettings },
    { id: 'plugins', group: 'service', label: 'prefs.plugins', offline: true, Page: PluginSettings,
      navigation: { group: { label: 'prefs.advanced', order: 50 }, order: 10 }, visible: ctx => ctx.hasPluginActions }
  ] satisfies SettingSection[],
  Center: SettingsCenter
} as const

type Location = { section: string; target?: string; tab?: string }
export type SettingsLocation = Location
type PluginAction = { id:string; label:string; onSelect:()=>void }
const PluginActions = createContext<{actions:readonly PluginAction[]; disabled:boolean}>({actions:[],disabled:false})
function PluginSettings() {
  const {actions,disabled} = useContext(PluginActions)
  return <div className="hb-pref-form">{actions.map(action =>
    <Button key={action.id} disabled={disabled} onClick={action.onSelect}>{action.label}</Button>)}</div>
}

interface TargetSource {
  placeholder: I18nKey
  current?: string
  options: {value: string; label: string}[]
}

interface Props {
  pluginActions?: readonly PluginAction[]
  workbenchActions?: readonly {id:string; label:I18nKey; open:()=>boolean}[]
  sections: SettingSection[]
  onLocation?: (location: Location) => void
  initial: Location
  onClose: () => void
  conn: ConnectionSnapshot
  sources: Record<string, TargetSource>
}
function Fields({ useFields }: { useFields: NonNullable<SettingSection['useFields']> }) {
  const t = useT()
  const fields = useFields()
  return <section className="hb-settings-grid">{fields.map(field => (
    <Field key={field.key} label={t(field.label)} htmlFor={'pref-'+field.key}>
      {field.type === 'select'
        ? <Select id={'pref-'+field.key} value={String(field.value)} options={field.choices ?? []} onValueChange={field.change} />
        : field.type === 'boolean' ? <input id={'pref-'+field.key} type="checkbox" checked={!!field.value}
          onChange={e => field.change(String(e.target.checked))} />
        : <Input id={'pref-'+field.key} type={field.type} min={field.min} max={field.max} value={String(field.value)}
          onChange={e => field.change(e.target.value)} />}
    </Field>
  ))}</section>
}

type Flag = {dirty: boolean; busy: boolean}
function Section({ definition, location, close, report, active }: {
  definition: SettingSection; location: Location; close: () => void; active: boolean
  report: (flag?: Flag) => void
}) {
  const t = useT()
  const { Page, useFields } = definition
  const status = useCallback((dirty: boolean, busy: boolean) => report({dirty, busy}), [report])
  useEffect(() => () => report(), [report])
  return <div className="hb-pref-page" hidden={!active}>
    <PluginBoundary fallback={<Banner variant="danger">{t('workbench.failed',{label:t(definition.label)})}</Banner>}>
      {useFields && <Fields useFields={useFields} />}
      {Page && <Page target={location.target ?? ''} tab={location.tab} close={close} status={status} />}
    </PluginBoundary>
  </div>
}

function SettingsCenter({ initial, onLocation, sections, conn, sources, onClose, pluginActions = [], workbenchActions = [] }: Props) {
  const t = useT()
  const initialTarget = sections.find(s => s.id === initial.section)?.target
  const [current, navigate] = useState(initial)
  const [chosen, choose] = useState<Record<string, string>>({})
  const [query, search] = useState('')
  const [list, showList] = useState(false)
  useEffect(() => {
    navigate(initial)
    if (initial.target && initialTarget) {
      const id = initial.target
      choose(old => old[initialTarget] === id ? old : { ...old, [initialTarget]: id })
    }
    showList(false)
  }, [initial, initialTarget])
  const [confirm, setConfirm] = useState(false)
  const [flags, setFlags] = useState<Record<string, Flag>>({})
  const [reports] = useState(() => new Map<string, (flag?: Flag) => void>())
  const [visited, visit] = useState<Record<string, Location>>({})
  function availablePage(location: Location) {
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
  const definition = sections.find(s => s.id === current.section) ?? sections[0]
  const kind = definition?.target
  const source = kind ? sources[kind] : undefined
  const requested = current.section === definition?.id ? current.target : undefined
  const selected = requested ?? (kind ? chosen[kind] ?? source?.current : undefined)
  const targets = source?.options ?? []
  const target = (selected ? targets.find(x => x.value === selected) : targets[0])?.value
  const tabs = definition?.navigation?.tabs
  const tab = tabs?.length
    ? tabs.find(item => current.section === definition?.id && item.tab === current.tab)?.tab ?? tabs[0]?.tab
    : current.section === definition?.id ? current.tab : undefined
  const key = JSON.stringify([definition?.id, target])
  const offline = conn.state !== 'connected' && !definition?.offline
  const empty = !!definition?.target && !target
  useEffect(() => {
    if (!definition) return
    if (current.section !== definition.id) navigate({ section: definition.id })
    if (offline || empty) return
    if (initial.section !== definition.id || initial.target !== target || initial.tab !== tab)
      onLocation?.({section:definition.id, target, tab})
    visit(old => old[key] && old[key].tab === tab ? old : { ...old, [key]: { section: definition.id, target, tab } })
  }, [key, definition, current.section, target, tab, offline, empty])
  const dirty = Object.values(flags).some(f => f.dirty)
  const busy = Object.values(flags).some(f => f.busy)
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
    <div className="hb-pref-layout" data-list={list}>
      <nav aria-label={t('settings.title')}>
        <Input type="search" value={query} aria-label={t('prefs.search')} placeholder={t('prefs.search')}
          onChange={e => search(e.target.value)} />
        {!groups.length && <p>{t('prefs.none')}</p>}
        {groups.map(group => (
          <div key={group.label}>
            <h4>{t(group.label)}</h4>
            {group.entries.map(({section, tab: pageTab, label}) => {
              const Icon = section.navigation?.icon ?? SettingsIcon
              return <button key={JSON.stringify([section.id,pageTab])} type="button"
                aria-current={definition.id === section.id && tab === pageTab ? 'page' : undefined}
                onClick={() => { navigate({section:section.id,tab:pageTab}); showList(false) }}>
                <Icon size={16} aria-hidden />{t(label)}
                {Object.entries(visited).some(([id,v]) => v.section === section.id && flags[id]?.dirty) && ' •'}
              </button>
            })}
            {group.actions.map(action => <button key={action.id} type="button" disabled={dirty || busy || conn.state !== 'connected'}
              onClick={() => { if(action.open()) onClose() }}><CpuIcon size={16} aria-hidden />{t(action.label)}</button>)}
          </div>
        ))}
      </nav>
      <section className="hb-pref-main">
        <header>
          <button className="hb-pref-back" onClick={() => showList(true)}>‹ {t('prefs.back')}</button>
          <h2>{title}</h2>
          {kind && source && !!targets.length && <Select ariaLabel={title} placeholder={t(source.placeholder)}
            options={targets} value={target ?? ''} onValueChange={value => {
              choose(old => ({ ...old, [kind]: value }))
              navigate({section: definition.id, tab, target: value})
            }} />}
        </header>
        {offline ? <p>{t('prefs.offline')}</p> : empty ? <p>{t(selected ? 'prefs.missing' : 'prefs.noTarget')}</p> : null}
        <Connection.Provider value={conn}><PluginActions.Provider value={{actions:pluginActions,disabled:dirty || busy}}>
          {Object.entries(visited).map(([id, location]) => {
            const s = availablePage(location)
            if (!s) return null
            if (!reports.has(id)) reports.set(id, flag => setFlags(old => {
              const next = { ...old }
              if (flag) next[id] = flag
              else delete next[id]
              return next
            }))
            return <Section key={id} definition={s} location={location} close={close}
              report={reports.get(id)!} active={key === id && !offline} />
          })}
        </PluginActions.Provider></Connection.Provider>
      </section>
    </div>
  </Modal>
}
