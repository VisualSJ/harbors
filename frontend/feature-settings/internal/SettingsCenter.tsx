import { PluginBoundary } from '../../design-system/index.js'
import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import {
  Banner, BotIcon, Button, CpuIcon, Field, FolderIcon, Input, LayersIcon, Modal, PaletteIcon,
  Select, ServerIcon, SettingsIcon, TerminalIcon, useT, type I18nKey
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import type { ConnectionSnapshot } from '../../state-settings/index.js'
import type { SettingSection } from '../../plugin-api/index.js'
import { LanManager } from './LanManager.js'
import { ConnectionPage } from './ConnectionModal.js'
import { Appearance, TerminalPreview, useTerminalFields } from './SettingsPanel.js'
import { MemoryPage } from './MemoryPage.js'
import { RunPage } from './RunDefaults.js'
import { SettingsResources } from '../../state-settings/index.js'
import './settings.css'

const Connection = createContext<ConnectionSnapshot | null>(null)
function ConnectionSettings() {
  const conn = useContext(Connection)!
  return <ConnectionPage conn={conn} />
}

export const terminalSection: SettingSection = {
  id: 'terminal', group: 'device', label: 'nav.terminal', keywords: 'font size palette 字体 字号 配色',
  offline: true, useFields: useTerminalFields, Page: TerminalPreview
}
export const settingsPlugin = {
  id: 'harbor.settings', label: 'settings.title', required: true, panels: [],
  settings: [
    { id: 'appearance', group: 'device', label: 'settings.appearance', keywords: 'theme language 语言 主题', offline: true, Page: Appearance },
    { id: 'global', group: 'runtime', label: 'prefs.global', Page: props => <RunPage {...props} scope="global" /> },
    { id: 'project', group: 'runtime', label: 'prefs.project', target: 'workspace', Page: props => <RunPage {...props} scope="workspace" /> },
    { id: 'project-memory', group: 'runtime', label: 'memory.project', target: 'workspace', localOnly: true,
      Page: props => <MemoryPage {...props} /> },
    { id: 'bot-notes', group: 'runtime', label: 'memory.bot', target: 'bot', localOnly: true,
      Page: props => <MemoryPage {...props} bot /> },
    { id: 'phone', group: 'service', label: 'prefs.phone', localOnly: true,
      keywords: '手机 局域网 授权 phone LAN', Page: () => <LanManager /> },
    { id: 'connection', group: 'service', label: 'conn.local', offline: true, localOnly: true, Page: ConnectionSettings },
    { id: 'plugins', group: 'service', label:'prefs.plugins', offline:true, Page: PluginSettings }
  ] satisfies SettingSection[],
  Center: SettingsCenter
} as const

const icons: Record<string, typeof SettingsIcon> = {
  appearance: PaletteIcon, terminal: TerminalIcon, global: CpuIcon, project: FolderIcon, 'project-memory': FolderIcon, 'bot-notes': BotIcon,
  bot: BotIcon, 'bot-run': CpuIcon, worker: LayersIcon, connection: ServerIcon
}
type Location = { section: string; target?: string; tab?: string }
export type SettingsLocation = Location
type PluginAction = { id:string; label:string; onSelect:()=>void }
const PluginActions = createContext<{actions:readonly PluginAction[]; disabled:boolean}>({actions:[],disabled:false})
function PluginSettings() {
  const {actions,disabled} = useContext(PluginActions)
  return <div className="hb-pref-form">{actions.map(action =>
    <Button key={action.id} disabled={disabled} onClick={action.onSelect}>{action.label}</Button>)}</div>
}

const navGroups = [
  {label:'prefs.general', ids:['appearance','global','terminal']},
  {label:'sidebar.bots', ids:['bot','bot-notes','bot-run','worker']},
  {label:'sidebar.projects', ids:['project','project-memory']},
  {label:'prefs.devices', ids:['nodes','phone','connection']},
  {label:'prefs.advanced', ids:['plugins','releases']}
] as const
const botTabs = [
  {tab:'profile',label:'bot.profile'},
  {tab:'soul',label:'bot.persona'},
  {tab:'memory',label:'bot.memoryButton'}
] as const
const sectionLabels:Record<string,I18nKey> = {
  'bot-run':'prefs.botRunLabel',worker:'prefs.workerLabel',project:'prefs.projectLabel',nodes:'nodes.manage'
}

interface Props {
  pluginActions?: readonly PluginAction[]
  workbenchActions?: readonly {id:string; label:I18nKey; open:()=>boolean}[]
  sections: SettingSection[]
  onLocation?: (location: Location) => void
  initial: Location
  onClose: () => void
  remote: boolean
  conn: ConnectionSnapshot
  workspace?: string
  bot?: string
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

function SettingsCenter({ initial, onLocation, sections, conn, remote, bot, workspace, onClose, pluginActions = [], workbenchActions = [] }: Props) {
  const t = useT()
  const resources = useContext(SettingsResources)
  const localBots = useBotsStore(s => s.bots)
  const localSpaces = useWorkspacesStore(s => s.workspaces)
  const bots = resources?.bots ?? localBots
  const spaces = resources?.projects ?? localSpaces
  const label = (name:string,id:string) => resources ? name+' · '+resources.hostLabel(id) : name
  const initialTarget = sections.find(s => s.id === initial.section)?.target
  const [current, navigate] = useState(initial)
  const [chosenBot, chooseBot] = useState(initialTarget === 'bot' ? initial.target ?? bot : bot)
  const [chosenProject, chooseProject] = useState(initialTarget === 'workspace' ? initial.target ?? workspace : workspace)
  const [query, search] = useState('')
  const [list, showList] = useState(false)
  useEffect(() => {
    navigate(initial)
    if (initial.target && initialTarget === 'workspace') chooseProject(initial.target)
    if (initial.target && initialTarget === 'bot') chooseBot(initial.target)
    showList(false)
  }, [initial, initialTarget])
  const [confirm, setConfirm] = useState(false)
  const [flags, setFlags] = useState<Record<string, Flag>>({})
  const [reports] = useState(() => new Map<string, (flag?: Flag) => void>())
  const [visited, visit] = useState<Record<string, Location>>({})
  const available = sections.filter(s => !(remote && s.localOnly && !(conn.serverInfo?.multiHost === true && ['project-memory','bot-notes'].includes(s.id))) &&
    (s.id !== 'phone' || conn.serverInfo?.canManageLan === true) && (s.id !== 'plugins' || pluginActions.length))
  const definition = available.find(s => s.id === current.section) ?? available[0]
  const targets = definition?.target === 'bot' ? bots.map(b => ({value:b.botId, label:label(b.name,b.botId)}))
    : definition?.target === 'workspace' ? spaces.filter(w => w.workspaceId !== '__harbor_bots__').map(w => ({value:w.workspaceId, label:label(w.name,w.workspaceId)})) : []
  const selected = definition?.target === 'bot' ? chosenBot : definition?.target === 'workspace' ? chosenProject : undefined
  const target = (selected ? targets.find(x => x.value === selected) : targets[0])?.value
  const key = JSON.stringify([definition?.id, target])
  const offline = conn.state !== 'connected' && !definition?.offline
  const empty = !!definition?.target && !target
  useEffect(() => {
    if (!definition || offline || empty) return
    if (initial.section !== definition.id || initial.target !== target || initial.tab !== current.tab)
      onLocation?.({section:definition.id, target, tab:current.tab})
    visit(old => old[key] && old[key].tab === current.tab ? old : { ...old, [key]: { section: definition.id, target, tab: current.tab } })
  }, [key, definition, target, current.tab, offline, empty])
  const dirty = Object.values(flags).some(f => f.dirty)
  const busy = Object.values(flags).some(f => f.busy)
  function close() {
    if (busy) return
    if (dirty) setConfirm(true)
    else onClose()
  }
  if (!definition) return null
  const tab = definition.id === 'bot' ? current.tab ?? 'profile' : undefined
  const title = t(botTabs.find(item => item.tab === tab)?.label ?? sectionLabels[definition.id] ?? definition.label)
  const term = query.trim().toLowerCase()
  const groups = navGroups.map(group => {
    const advanced = group.label === 'prefs.advanced'
    const ids: string[] = [...group.ids]
    if (advanced) ids.push(...available.filter(s => !navGroups.some(g => g.ids.some(id => id === s.id))).map(s => s.id))
    const entries = ids.flatMap(id => {
      const section = available.find(s => s.id === id)
      if (!section) return []
      const links: {tab?:string; label:I18nKey}[] = id === 'bot' ? [...botTabs] : [{label:sectionLabels[id] ?? section.label}]
      return links.filter(link => [id, t(group.label), t(link.label), t(section.label), section.keywords,
        section.group === 'runtime' ? '模型 推理 model reasoning Agent' : ''].join(' ').toLowerCase().includes(term))
        .map(link => ({...link,id}))
    })
    const actions = advanced ? workbenchActions.filter(action => t(action.label).toLowerCase().includes(term)) : []
    return {label:group.label, entries, actions}
  }).filter(group => group.entries.length || group.actions.length)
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
            {group.entries.map(s => {
              const Icon = icons[s.id] ?? SettingsIcon
              return <button key={s.tab ?? s.id} type="button" aria-current={definition.id === s.id && tab === s.tab ? 'page' : undefined}
                onClick={() => { navigate({section:s.id,tab:s.tab}); showList(false); setConfirm(false) }}>
                <Icon size={16} aria-hidden />{t(s.label)}
                {Object.entries(visited).some(([id,v]) => v.section === s.id && flags[id]?.dirty) && ' •'}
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
          {!!targets.length && <Select ariaLabel={title} placeholder={t(definition.target === 'bot' ? 'prefs.chooseBot' : 'prefs.chooseProject')} options={targets} value={target ?? ''}
            onValueChange={definition.target === 'bot' ? chooseBot : chooseProject} />}
        </header>
        {offline ? <p>{t('prefs.offline')}</p> : empty ? <p>{t(selected ? 'prefs.missing' : 'prefs.noTarget')}</p> : null}
        <Connection.Provider value={conn}><PluginActions.Provider value={{actions:pluginActions,disabled:dirty || busy}}>
          {Object.entries(visited).map(([id, location]) => {
            const s = available.find(v => v.id === location.section)
            if (!s || (s.target === 'bot' && !bots.some(b => b.botId === location.target)) ||
              (s.target === 'workspace' && !spaces.some(w => w.workspaceId === location.target))) return null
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
