import { enginePermissionChoices, resolveDefaults, type AgentQuotaSnapshot } from '@harbor/contracts'
import { useContext, useEffect, useState } from 'react'
import { Badge, Banner, NavigationTree, NavigationGroup, NavigationItem, BoxIcon, EmptyState, GaugeIcon, RefreshIcon, StatusIcon, useI18n } from '../../design-system/index.js'
import { FeatureContent, usePageShellSlots, type PeerHost } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { computeQuotaAlertTone, formatQuotaPercent, QuotaCard } from './QuotaMenu.js'
import './agents-page.css'

export function AgentsEntry({ active, activeHost = '', onSelect }: {
  active: boolean
  activeHost?: string
  onSelect: () => void
}) {
  const { t } = useI18n()
  const tone = useAgentsStore(s => computeQuotaAlertTone(s.quotasByHost, activeHost))
  const icon = <GaugeIcon size={17} strokeWidth={1.75} aria-hidden />
  const label = t('quota.buttonAria')
  return <v-button type="button" className="hb-rail-btn hb-quota-trigger"
    aria-label={label} title={label} aria-current={active ? 'true' : undefined} onClick={onSelect}>
    {tone ? <StatusIcon tone={tone} title={label}>{icon}</StatusIcon> : icon}
  </v-button>
}

function remaining(snapshot?: AgentQuotaSnapshot) {
  const values = snapshot?.windows.flatMap(w =>
    w.remainingPercent !== undefined && Number.isFinite(w.remainingPercent) ? [w.remainingPercent] : [])
  return values?.length ? formatQuotaPercent(Math.min(...values)) + '%' : '—'
}

export function AgentsPage({ active, hosts = [], localName, activeHost = '', onOpenSettings }: {
  active: boolean
  hosts?: readonly PeerHost[]
  localName?: string
  activeHost?: string
  onOpenSettings?: (section: string, target?: string) => void
}) {
  const { locale, t } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const slots = usePageShellSlots()
  const selection = active ? slots?.navigation?.selection : undefined
  const [chosenKind, setChosenKind] = useState<string>()
  const [chosenHost, setChosenHost] = useState(activeHost)
  const [collapsedHost, collapse] = useState<string>()
  const host = selection?.host ?? chosenHost
  const options: PeerHost[] = [{ id: '', name: localName || l('本机', 'Local') }, ...hosts]
  const current = options.find(h => h.id === host)
  const offline = !current || !!current.offline
  const plugins = useAgentsStore(s => s.pluginsByHost[host])
  const localCatalog = useAgentsStore(s => s.catalog)
  const quota = useAgentsStore(s => s.quotasByHost[host])
  const localDefaults = useContext(DefaultsContext)
  const remoteDefaults = useDefaults(active && !offline && (host || !localDefaults) ? 'agents' : '', host)
  const defaults = host ? remoteDefaults : localDefaults ?? remoteDefaults
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (!active || offline) return
    const store = useAgentsStore.getState()
    void store.loadPlugins(host)
    void store.loadQuotas(host)
  }, [active, host, offline])
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 60000)
    return () => window.clearInterval(timer)
  }, [active, quota?.fetchedAtMs])

  if (!active) return null
  const catalog = plugins?.snapshot?.catalog ?? (host ? defaults.catalog : localCatalog)
  const quotas = new Map(quota?.items.map(item => [item.agentKind, item]))
  const names = new Map(catalog.map(entry => [entry.kind, entry.displayName]))
  for (const [id, item] of quotas) if (!names.has(id)) names.set(id, item.displayName || id)
  const kind = selection?.id ?? chosenKind ?? catalog.find(entry => entry.installed)?.kind ?? names.keys().next().value
  const agent = catalog.find(entry => entry.kind === kind)
  const snapshot = kind ? quotas.get(kind) : undefined
  const config = agent?.supportsStructured && defaults.data ? resolveDefaults(defaults.data.rows, { selected: agent.kind }) : null
  const permission = config?.nativeLaunchMode
    ? agent?.nativeLaunchModes?.find(choice => choice.value === config.nativeLaunchMode)?.name ?? config.nativeLaunchMode
    : agent && enginePermissionChoices(agent.kind).find(choice => choice.value === (config?.safetyMode ?? 'default'))?.name
      || config?.safetyMode || t('prefs.factory')
  const network = config?.codexNetwork
  const networkLabel = network === 'restricted' ? l('禁止网络访问', 'Block network')
    : network === 'localhost' ? l('仅本机（代理）', 'Localhost only (proxy)')
    : network === 'enabled' ? l('允许网络访问', 'Allow network') : t('prefs.cliDefault')
  const loading = !!plugins?.loading || !!quota?.loading
  const refresh = <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
    aria-label={t('quota.refreshAll')} title={t('quota.refreshAll')}
    disabled={offline || loading || !!quota?.refreshingKind}
    onClick={() => void useAgentsStore.getState().loadQuotas(host, { refresh: true })}>
    <RefreshIcon size={15} className={quota?.loading ? 'hb-quota__spin' : undefined} aria-hidden />
  </v-button>
  const explorer = <NavigationTree label={t('quota.buttonAria')}>
    {options.map(option => (
      <NavigationGroup key={option.id} label={option.offline ? option.name + ' · ' + t('nodes.offline') : option.name}
        open={host === option.id && collapsedHost !== host}
        onOpenChange={open => {
          collapse(open ? undefined : option.id)
          if (!open || host === option.id) return
          setChosenKind(undefined)
          setChosenHost(option.id)
          slots?.navigation?.clear?.()
        }}>
        {host === option.id && Array.from(names, ([id, name]) => (
          <NavigationItem key={id} label={name} active={kind === id} icon={<BoxIcon size={15} aria-hidden />}
            trailing={<small title={l('各周期中的最低剩余比例', 'Lowest remaining quota across windows')}>
              {offline ? '—' : remaining(quotas.get(id))}
            </small>}
            onSelect={() => {
              if (slots?.navigation) {
                const result = slots.navigation.open({ id, host })
                if (result.status === 'opened') slots.onNavigate?.()
              } else setChosenKind(id)
            }} />
        ))}
      </NavigationGroup>
    ))}
  </NavigationTree>
  return <>
    {slots ? <FeatureContent title={kind && names.get(kind)} explorer={explorer} toolbar={refresh} /> : explorer}
    <div className="hb-agent-preview" key={JSON.stringify([host, kind])}>
      <div className="hb-agent-preview__body">
        {offline ? <Banner>{t('quota.hostOffline')}</Banner> : plugins?.error && <Banner variant="danger">{plugins.error}</Banner>}
        {kind && names.has(kind) ? <>
          <header>
            <h2>{names.get(kind)}</h2>
            {agent && <Badge variant={agent.installed ? 'success' : 'neutral'}>
              {t(agent.installed ? 'agentModal.installedBadge' : 'agentModal.notInstalledBadge')}
            </Badge>}
          </header>
          {agent && <p>{locale === 'zh' ? agent.descriptionZh || agent.description : agent.description}</p>}
          <dl>
            <dt>{t('quota.hostLabel')}</dt><dd>{current?.name ?? host}</dd>
            {agent && <>
              <dt>{l('适配器版本', 'Adapter version')}</dt><dd>{agent.version ?? plugins?.snapshot?.harborVersion ?? '—'}</dd>
              {agent.detectedCliVersion && <><dt>{l('CLI 版本', 'CLI version')}</dt><dd>{agent.detectedCliVersion}</dd></>}
            </>}
          </dl>
          {!offline && quota?.error && <Banner variant="danger">{quota.error}</Banner>}
          {snapshot ? <QuotaCard snapshot={snapshot} nowMs={now} locale={locale} t={t}
            refreshing={!!quota?.loading || quota?.refreshingKind === kind}
            disabled={offline || !!quota?.refreshingKind}
            onRefresh={() => void useAgentsStore.getState().loadQuotas(host, { refresh: true, agentKind: kind })} />
            : <section><h3>{t('quota.title')}</h3><p>{offline ? t('quota.hostOffline') : quota?.loading ? t('quota.loading') : t('quota.unsupported')}</p></section>}
          <section>
            <header className="hb-agent-preview__defaults">
              <h3>{agent?.supportsStructured ? l('运行默认值', 'Run defaults') : t('prefs.adapters')}</h3>
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={offline}
                onClick={() => onOpenSettings?.('adapters', host)}>{l('打开设置', 'Open settings')}</v-button>
            </header>
            {agent?.supportsStructured && !config && !defaults.error && !offline && <p>{l('正在读取默认值…', 'Loading defaults…')}</p>}
            {defaults.error && !offline && <Banner variant="danger">{defaults.error}</Banner>}
            {config && <dl>
              <dt>{l('模型', 'Model')}</dt><dd>{config.model ?? t('prefs.cliDefault')}</dd>
              {config.speed && <><dt>{l('速度', 'Speed')}</dt><dd>{config.speed}</dd></>}
              <dt>{l('推理强度', 'Reasoning effort')}</dt><dd>{config.effort ?? t('prefs.cliDefault')}</dd>
              <dt>{l('执行权限', 'Permissions')}</dt><dd>{permission}</dd>
              {agent?.kind === 'codex' && <>
                <dt>{l('沙箱网络', 'Sandbox network')}</dt>
                <dd>{networkLabel}{config.safetyMode !== 'auto' && config.safetyMode !== 'accept-edits' &&
                  l('（仅 Workspace Write 和 Full Auto 生效）', ' (Workspace Write and Full Auto only)')}</dd>
              </>}
            </dl>}
          </section>
        </> : <EmptyState title={loading ? l('正在加载 Agent…', 'Loading agents…') : l('没有可用的 Agent', 'No agents available')} />}
      </div>
    </div>
  </>
}
