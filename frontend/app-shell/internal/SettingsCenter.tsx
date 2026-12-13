import { Component, createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import {
  Banner, BotIcon, Button, CpuIcon, Field, FolderIcon, Input, LayersIcon, Modal, PaletteIcon,
  Select, ServerIcon, SettingsIcon, SmartphoneIcon, TerminalIcon, useT
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import type { ConnectionSnapshot } from '../../protocol-client/index.js'
import type { SettingSection, SettingsPageProps, WorkbenchPlugin } from '../../workbench/index.js'
import { ConnectionPage } from './ConnectionModal.js'
import { LanManager } from './LanManager.js'
import { BotSettings } from './BotSettings.js'
import { BotSidebarSection } from './BotSidebarSection.js'
import { Appearance, TerminalPreview, useTerminalFields } from './SettingsPanel.js'
import { RunPage } from './RunDefaults.js'
import './settings.css'

const Connection = createContext<ConnectionSnapshot | null>(null)
function ConnectionSettings({ close }: SettingsPageProps) {
  const conn = useContext(Connection)!
  return <ConnectionPage conn={conn} onClose={close} />
}
function BotProfile({ target, tab, status }: SettingsPageProps) {
  const bot = useBotsStore(s => s.bots.find(b => b.botId === target))
  return bot && <BotSettings bot={bot} initialTab={tab === 'memory' || tab === 'soul' ? tab : 'profile'} status={status} />
}

export const botPlugin = {
  id: 'harbor.bot', requests: ['settings.open'], label: 'sidebar.bots', panels: [],
  settings: [
    { id: 'bot', group: 'runtime', label: 'bot.settings', target: 'bot', Page: BotProfile, keywords: 'persona soul memory 人格 记忆 资料' },
    { id: 'bot-run', group: 'runtime', label: 'prefs.botRun', target: 'bot', Page: props => <RunPage {...props} scope="bot" /> },
    { id: 'worker', group: 'runtime', label: 'prefs.worker', target: 'bot', Page: props => <RunPage {...props} scope="worker" /> }
  ],
  Sidebar: BotSidebarSection
} satisfies WorkbenchPlugin & { Sidebar: typeof BotSidebarSection }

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
    { id: 'connection', group: 'service', label: 'conn.settings', offline: true, localOnly: true, Page: ConnectionSettings },
    { id: 'lan', group: 'service', label: 'lan.title', localOnly: true, keywords: '手机 局域网 授权 phone', Page: () => <LanManager /> }
  ],
  Center: SettingsCenter
} satisfies WorkbenchPlugin & { Center: typeof SettingsCenter }

const icons: Record<string, typeof SettingsIcon> = {
  appearance: PaletteIcon, terminal: TerminalIcon, global: CpuIcon, project: FolderIcon,
  bot: BotIcon, 'bot-run': CpuIcon, worker: LayersIcon, connection: ServerIcon, lan: SmartphoneIcon
}
type Location = { section: string; target?: string; tab?: string }
export type SettingsLocation = Location
interface Props {
  sections: SettingSection[]
  initial: Location
  onClose: () => void
  remote: boolean
  conn: ConnectionSnapshot
  workspace?: string
  bot?: string
}
class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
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
    <Boundary fallback={<Banner variant="danger">{t('workbench.failed',{label:t(definition.label)})}</Banner>}>
      {useFields && <Fields useFields={useFields} />}
      {Page && <Page target={location.target ?? ''} tab={location.tab} close={close} status={status} />}
    </Boundary>
  </div>
}

function SettingsCenter({ initial, sections, conn, remote, bot, workspace, onClose }: Props) {
  const t = useT()
  const bots = useBotsStore(s => s.bots)
  const spaces = useWorkspacesStore(s => s.workspaces)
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
  const available = sections.filter(s => !(remote && s.localOnly) && (s.id !== 'lan' || conn.serverInfo?.canManageLan))
  const definition = available.find(s => s.id === current.section) ?? available[0]
  const targets = definition?.target === 'bot' ? bots.map(b => ({value:b.botId, label:b.name}))
    : definition?.target === 'workspace' ? spaces.filter(w => w.workspaceId !== '__harbor_bots__').map(w => ({value:w.workspaceId, label:w.name})) : []
  const selected = definition?.target === 'bot' ? chosenBot : chosenProject
  const target = (targets.find(x => x.value === selected) ?? targets[0])?.value
  const key = JSON.stringify([definition?.id, target])
  const offline = conn.state !== 'connected' && !definition?.offline
  const empty = !!definition?.target && !target
  useEffect(() => {
    if (!definition || offline || empty) return
    visit(old => old[key] ? old : { ...old, [key]: { section: definition.id, target, tab: current.tab } })
  }, [key, definition, target, current.tab, offline, empty])
  const dirty = Object.values(flags).some(f => f.dirty)
  const busy = Object.values(flags).some(f => f.busy)
  function close() {
    if (busy) return
    if (dirty) setConfirm(true)
    else onClose()
  }
  if (!definition) return null
  const groups = ['device','runtime','service'] as const
  const matches = available.filter(s => [s.id,t(s.label),s.keywords, s.group === 'runtime' ? '模型 推理 model reasoning Agent' : '']
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()))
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
        {!matches.length && <p>{t('prefs.none')}</p>}
        {groups.map(group => {
          const entries = matches.filter(s => s.group === group)
          return entries.length > 0 && <div key={group}>
            <h4>{t(group === 'runtime' ? 'prefs.runtime' : group === 'device' ? 'prefs.device' : 'prefs.service')}</h4>
            {entries.map(s => {
              const Icon = icons[s.id] ?? SettingsIcon
              return <button key={s.id} type="button" aria-current={definition.id === s.id ? 'page' : undefined}
                onClick={() => { navigate({section:s.id}); showList(false); setConfirm(false) }}>
                <Icon size={16} aria-hidden />{t(s.label)}
                {Object.entries(visited).some(([id,v]) => v.section === s.id && flags[id]?.dirty) && ' •'}
              </button>
            })}
          </div>
        })}
      </nav>
      <section className="hb-pref-main">
        <header>
          <button className="hb-pref-back" onClick={() => showList(true)}>‹ {t('prefs.back')}</button>
          <h2>{t(definition.label)}</h2>
          {!!targets.length && <Select ariaLabel={t(definition.label)} options={targets} value={target ?? ''}
            onValueChange={definition.target === 'bot' ? chooseBot : chooseProject} />}
        </header>
        {offline ? <p>{t('prefs.offline')}</p> : empty ? <p>{t('prefs.noTarget')}</p> : null}
        <Connection.Provider value={conn}>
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
        </Connection.Provider>
      </section>
    </div>
  </Modal>
}
