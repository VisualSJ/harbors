import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Banner,
  CpuIcon,
  Field,
  NavigationGroup, NavigationItem, NavigationTree,
  PluginBoundary,
  reloadCurrentPage,
  SettingsIcon,
  Tooltip,
  useOverlayHistory,
  useT,
  type I18nKey
} from '../../design-system/index.js'
import { FeatureContent, usePageShellSlots, type SettingSection, type SettingsLocation, type ShellChromeWidget } from '../../plugin-api/index.js'
import { resolveSettingsLocation, settingsGroups, settingsLinks } from './navigation.js'
import './settings.css'

const EMPTY_TARGET_OPTION = '__hb_empty_target__'

function SettingsButton({ open, active }: { open: () => void; active?: boolean }) {
  const t = useT()
  return <Tooltip content={t('settings.title')} side="right">
    <v-button type="button" className="hb-rail-btn" data-settings-entry aria-current={active ? 'true' : undefined} aria-label={t('settings.title')} onClick={open}>
      <SettingsIcon size={17} strokeWidth={1.75} aria-hidden />
    </v-button>
  </Tooltip>
}

export const settingsPlugin = {
  id: 'harbor.settings',
  label: 'settings.title',
  required: true,
  panels: [],
  settings: [] as readonly SettingSection[],
  chromeWidgets: [{
    id: 'settings.open',
    order: 20,
    purpose: 'global',
    render: ctx => <SettingsButton active={ctx.settingsActive} open={() => ctx.openSettings({ section: 'appearance', browse: true })} />
  }] satisfies ShellChromeWidget[],
  Center: SettingsCenter
} as const

export type { SettingsLocation }

export interface SettingsTargetSource {
  readonly placeholder: I18nKey
  readonly current?: string
  readonly options: readonly { readonly value: string; readonly label: string }[]
  readonly hideWhenSingle?: boolean
}

export interface SettingsConnectionState {
  readonly state: string
  readonly wsUrl?: string
  readonly error?: string | null
  readonly serverInfo?: Readonly<Record<string, unknown>> | null
}

interface Props {
  leaveRef?: { current: ((resume?: () => void) => boolean) | null }
  workbenchActions?: readonly { id: string; label: I18nKey; open: () => boolean }[]
  sections: SettingSection[]
  onLocation?: (location: SettingsLocation) => void
  initial: SettingsLocation
  onClose: () => void
  onDirtyChange?: (dirty: boolean) => void
  conn: SettingsConnectionState
  sources: Record<string, SettingsTargetSource>
}

function Fields({ useFields }: { useFields: NonNullable<SettingSection['useFields']> }) {
  const t = useT()
  const fields = useFields()
  return (
    <section className="hb-settings-grid">
      {fields.map((field) => (
        <Field key={field.key} label={t(field.label)} htmlFor={'pref-' + field.key}>
          {field.type === 'select' ? (
            <v-select className="hb-select hb-select--default"
              id={'pref-' + field.key}
              value={String(field.value)}
              options={[...(field.choices ?? [])]}
              onchange={event => field.change(event.detail.value)}
            />
          ) : field.type === 'boolean' ? (
            <v-switch
              id={'pref-' + field.key}
              checked={!!field.value}
              onchange={(e) => field.change(String(e.detail.checked))}
            />
          ) : field.type === 'number' ? (
            <v-number
              id={'pref-' + field.key}
              className="hb-input"
              min={field.min}
              max={field.max}
              value={String(field.value)}
              onchange={({ detail }) => field.change(String(detail.value ?? ''))}
            />
          ) : (
            <v-input className="hb-input"
              id={'pref-' + field.key}
              type={field.type}
              value={String(field.value)}
              oninput={(e) => field.change(e.detail.value)}
            />
          )}
        </Field>
      ))}
    </section>
  )
}

type Flag = { dirty: boolean; busy: boolean; tabs?: readonly string[] }
type FlagReport = (flag?: Flag, activeTab?: string) => void

function Section({
  definition,
  location,
  close,
  report,
  onSelectTab,
  active
}: {
  definition: SettingSection
  location: SettingsLocation
  close: () => void
  active: boolean
  report: FlagReport
  onSelectTab: (tab: string) => void
}) {
  const t = useT()
  const { Page, useFields } = definition
  const activeTabRef = useRef(location.tab)
  activeTabRef.current = location.tab
  const status = useCallback(
    (dirty: boolean, busy: boolean, dirtyTabs?: readonly string[]) => {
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
    },
    [report]
  )
  useEffect(() => () => report(), [report])
  return (
    <div className="hb-pref-page" hidden={!active}>
      <PluginBoundary
        fallback={
          <Banner variant="danger">{t('workbench.failed', { label: t(definition.label) })}</Banner>
        }
        staleChunkFallback={
          <Banner
            variant="warning"
            action={
              <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={() => reloadCurrentPage()}>
                {t('conn.refresh')}
              </v-button>
            }
          >
            {t('workbench.staleChunkTitle', { label: t(definition.label) })}
          </Banner>
        }
      >
        {useFields && <Fields useFields={useFields} />}
        {Page && (
          <Page
            active={active}
            inspect={active ? definition.inspect : undefined}
            target={location.target ?? ''}
            tab={location.tab}
            close={close}
            status={status}
            onSelectTab={onSelectTab}
          />
        )}
      </PluginBoundary>
    </div>
  )
}

function SettingsCenter({
  initial: rawInitial,
  leaveRef,
  onLocation,
  sections,
  conn,
  sources,
  onClose,
  onDirtyChange,
  workbenchActions = []
}: Props) {
  const t = useT()
  const sectionsRef = useRef(sections)
  sectionsRef.current = sections
  const lastEmittedRef = useRef<SettingsLocation | null>(null)
  const [current, navigate] = useState<SettingsLocation>(() =>
    resolveSettingsLocation(rawInitial, sections)
  )
  const [chosen, choose] = useState<Record<string, string>>(() => {
    const resolved = resolveSettingsLocation(rawInitial, sections)
    const initialKind = sections.find((s) => s.id === resolved.section)?.target
    return resolved.target !== undefined && initialKind ? { [initialKind]: resolved.target } : {}
  })
  const [query, search] = useState('')
  const slots = usePageShellSlots()
  const destination = useRef<(() => void) | null>(null)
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
    const resolvedKind = sectionsRef.current.find((s) => s.id === resolved.section)?.target
    navigate(resolved)
    if (resolved.target !== undefined && resolvedKind) {
      const id = resolved.target
      choose((old) => (old[resolvedKind] === id ? old : { ...old, [resolvedKind]: id }))
    }
  }, [rawInitial.section, rawInitial.target, rawInitial.tab, rawInitial.browse])
  const [confirm, setConfirm] = useState(false)
  const [flags, setFlags] = useState<Record<string, Flag>>({})
  const [reports] = useState(() => new Map<string, FlagReport>())
  const [visited, visit] = useState<Record<string, SettingsLocation>>({})
  function availablePage(location: SettingsLocation) {
    const section = sections.find((s) => s.id === location.section)
    if (
      section?.target &&
      !sources[section.target]?.options.some((option) => option.value === location.target)
    ) {
      return
    }
    return section
  }
  useEffect(() => {
    const removed = Object.keys(visited).filter((id) => !availablePage(visited[id]!))
    if (!removed.length) return
    visit((old) => {
      const next = { ...old }
      for (const id of removed) delete next[id]
      return next
    })
    for (const id of removed) reports.delete(id)
  }, [sections, sources, visited])
  const resolvedCurrent = resolveSettingsLocation(current, sections)
  const definition = sections.find((s) => s.id === resolvedCurrent.section) ?? sections[0]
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
  const matchedTarget =
    selected !== undefined ? targets.find((x) => x.value === selected) : targets[0]
  const target = matchedTarget?.value
  const tabs = definition?.navigation?.tabs
  const tab = tabs?.length
    ? (tabs.find((item) => resolvedCurrent.section === definition?.id && item.tab === resolvedCurrent.tab)
        ?.tab ?? tabs[0]?.tab)
    : resolvedCurrent.section === definition?.id
      ? resolvedCurrent.tab
      : undefined
  const key = JSON.stringify([definition?.id, target])
  const offline = conn.state !== 'connected' && !definition?.offline
  const empty = !!definition?.target && target === undefined
  const showTargetSelect = Boolean(
    kind &&
      source &&
      targets.length > 0 &&
      !(targets.length <= 1 && source.hideWhenSingle)
  )
  useEffect(() => {
    if (!definition) return
    if (current.section !== definition.id) {
      navigate({ section: definition.id, target: resolvedCurrent.target, tab: resolvedCurrent.tab })
    }
    if (offline || empty) return
    if (rawInitial.section !== definition.id || rawInitial.target !== target || rawInitial.tab !== tab) {
      const nextLoc: SettingsLocation = {
        section: definition.id,
        target,
        tab
      }
      lastEmittedRef.current = nextLoc
      onLocation?.(nextLoc)
    }
    visit((old) =>
      old[key] && old[key].tab === tab ? old : { ...old, [key]: { section: definition.id, target, tab } }
    )
  }, [
    key,
    definition,
    current.section,
    resolvedCurrent.target,
    resolvedCurrent.tab,
    target,
    tab,
    offline,
    empty,
    rawInitial.browse,
    rawInitial.section,
    rawInitial.target,
    rawInitial.tab,
    onLocation
  ])
  const dirty = Object.values(flags).some((f) => f.dirty)
  const busy = Object.values(flags).some((f) => f.busy)
  useEffect(() => {
    onDirtyChange?.(dirty || busy)
    return () => onDirtyChange?.(false)
  }, [dirty, busy, onDirtyChange])
  function leave(resume?: () => void) {
    if (busy) return false
    if (dirty) {
      destination.current = resume ?? null
      setConfirm(true)
      return false
    }
    onClose()
    return true
  }
  useOverlayHistory(!leaveRef, () => leave())
  useLayoutEffect(() => {
    if (!leaveRef) return
    leaveRef.current = leave
    return () => { leaveRef.current = null }
  })
  function close() { leave() }
  function select(location: SettingsLocation) {
    navigate(location)
    slots?.onNavigate?.()
  }
  useEffect(() => {
    if (!dirty) setConfirm(false)
  }, [dirty])
  if (!definition) return null
  const title = t(settingsLinks(definition).find((link) => link.tab === tab)?.label ?? definition.label)
  const term = query.trim().toLowerCase()
  const groups = Array.from(settingsGroups(sections, t, term), ([label, entries]) => ({
    label,
    entries,
    actions:
      label === 'prefs.advanced'
        ? workbenchActions.filter((action) => t(action.label).toLowerCase().includes(term))
        : []
  })).filter((group) => group.entries.length || group.actions.length)

  const explorer = (
    <NavigationTree label={t('settings.title')}>
      <v-input className="hb-input"
        type="search"
        value={query}
        aria-label={t('prefs.search')}
        placeholder={t('prefs.search')}
        oninput={(e) => search(e.detail.value)}
      />
      {!groups.length && <p>{t('prefs.none')}</p>}
      {groups.map((group) => (
        <NavigationGroup key={JSON.stringify([group.label, term])} memoryKey={term ? undefined : group.label} label={t(group.label)}>
          {group.entries.map(({ section, tab: pageTab, label }) => {
            const Icon = section.navigation?.icon ?? SettingsIcon
            const entryDirty = Object.entries(visited).some(([id, v]) => {
              if (v.section !== section.id) return false
              const flag = flags[id]
              if (!flag?.dirty) return false
              if (pageTab === undefined) return true
              return flag.tabs !== undefined ? flag.tabs.includes(pageTab) : v.tab === pageTab
            })
            return (
              <NavigationItem key={JSON.stringify([section.id, pageTab])} label={t(label)}
                icon={<Icon size={16} aria-hidden />}
                active={definition.id === section.id && tab === pageTab}
                trailing={entryDirty && <small>•</small>}
                onSelect={() => select({ section: section.id, tab: pageTab })} />
            )
          })}
          {group.actions.map(action => (
            <NavigationItem key={action.id} label={t(action.label)} icon={<CpuIcon size={16} aria-hidden />}
              disabled={dirty || busy || conn.state !== 'connected'}
              onSelect={() => { if (action.open()) onClose() }} />
          ))}
        </NavigationGroup>
      ))}
    </NavigationTree>
  )
  const targetSelect = showTargetSelect && kind && source && (
    <v-select className="hb-select hb-select--default hb-pref-target"
      aria-label={t(source.placeholder)}
      placeholder={t(source.placeholder)}
      options={targets.map((option) => ({
        value: option.value === '' ? EMPTY_TARGET_OPTION : option.value,
        label: option.label
      }))}
      value={target === undefined ? '' : target === '' ? EMPTY_TARGET_OPTION : target}
      onchange={({ detail: { value } }) => {
        const decoded = value === EMPTY_TARGET_OPTION ? '' : value
        choose((old) => ({ ...old, [kind]: decoded }))
        navigate({ section: definition.id, tab, target: decoded })
      }}
    />
  )
  return (
    <div className="hb-pref-layout" data-confirm={confirm ? 'true' : undefined}>
      {slots ? <FeatureContent explorer={explorer} title={title} actions={targetSelect} /> : explorer}
      <section className="hb-pref-main" aria-label={title}>
        {!slots && <header><h2>{title}</h2>{targetSelect}</header>}
        {confirm && <div className="hb-pref-confirm" role="alert">
          <span>{t('prefs.confirmDiscard')}</span>
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={() => {
            destination.current = null
            setConfirm(false)
          }}>{t('prefs.keepEditing')}</v-button>
          <v-button className="hb-btn hb-btn--danger hb-btn--sm" size="sm" disabled={busy} onClick={() => {
            const resume = destination.current
            if (leaveRef) leaveRef.current = null
            onClose()
            resume?.()
          }}>{t('prefs.discard')}</v-button>
        </div>}
        {offline ? (
          <p>{t('prefs.offline')}</p>
        ) : empty ? (
          <p>{t(selected !== undefined ? 'prefs.missing' : 'prefs.noTarget')}</p>
        ) : null}
        {Object.entries(visited).map(([id, location]) => {
          const s = availablePage(location)
          if (!s) return null
          if (!reports.has(id)) {
            reports.set(id, (flag, activeTab) =>
              setFlags((old) => {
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
                next[id] = {
                  dirty: flag.dirty,
                  busy: flag.busy,
                  ...(nextTabs !== undefined ? { tabs: nextTabs } : {})
                }
                return next
              })
            )
          }
          return (
            <Section
              key={id}
              definition={s}
              location={location}
              close={close}
              report={reports.get(id)!}
              onSelectTab={(nextTab) => {
                select({ section: s.id, tab: nextTab, target: location.target })
              }}
              active={key === id && !offline}
            />
          )
        })}
      </section>
    </div>
  )
}
