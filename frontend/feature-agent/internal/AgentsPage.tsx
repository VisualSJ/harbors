import { enginePermissionChoices, resolveDefaults, type AgentQuotaSnapshot } from '@harbor/contracts'
import { useContext, useEffect, useState } from 'react'
import { Badge, Banner, NavigationTree, TreeDisclosure, Tooltip, ServerIcon, NavigationItem, BoxIcon, EmptyState, GaugeIcon, PlusIcon, RefreshIcon, StatusIcon, useI18n } from '../../design-system/index.js'
import { FeatureContent, usePageShellSlots, type PeerHost } from '../../plugin-api/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { computeQuotaAlertTone, formatQuotaPercent, QuotaCard } from './QuotaMenu.js'
import { AgentInstall } from '../../agent-ui/index.js'
import { AgentAdaptersPage, AgentManagementDialog } from './AgentAdaptersPage.js'
import { UsageStats } from './UsageStats.js'
import './agents-page.css'

const MARKET = '@market'
const HOST_DETAIL = '@host'

export function AgentsEntry({ active, activeHost = '', onSelect }: {
  active: boolean
  activeHost?: string
  onSelect: () => void
}) {
  const { t } = useI18n()
  const tone = useAgentsStore(s => computeQuotaAlertTone(s.quotasByHost, activeHost))
  const icon = <GaugeIcon size={17} strokeWidth={1.75} aria-hidden />
  const label = t('quota.buttonAria')
  return <Tooltip content={label} side="right" dismissOnClick><v-button type="button" className="hb-rail-btn hb-quota-trigger"
    aria-label={label} aria-current={active ? 'true' : undefined} onClick={onSelect}>
    {tone ? <StatusIcon tone={tone}>{icon}</StatusIcon> : icon}
  </v-button></Tooltip>
}

function remaining(snapshot?: AgentQuotaSnapshot) {
  const values = snapshot?.windows.flatMap(w =>
    w.remainingPercent !== undefined && Number.isFinite(w.remainingPercent) ? [w.remainingPercent] : [])
  return values?.length ? formatQuotaPercent(Math.min(...values)) + '%' : '—'
}

export function AgentsPage({ active, hosts = [], localName, activeHost = '' }: {
  active: boolean
  hosts?: readonly PeerHost[]
  localName?: string
  activeHost?: string
}) {
  const { locale, t } = useI18n()
  const l = (zh: string, en: string) => locale === 'zh' ? zh : en
  const slots = usePageShellSlots()
  const selection = active ? slots?.navigation?.selection : undefined
  const [dialog, setDialog] = useState<{ host: string; kind?: string }>()
  const [utc, setUtc] = useState(false)
  const [chosenKind, setChosenKind] = useState<string>()
  const [chosenHost, setChosenHost] = useState(activeHost)
  const [folded, setFolded] = useState<Record<string, boolean>>({})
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
    setDialog(undefined)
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
  if (!plugins?.snapshot) for (const [id, item] of quotas) if (!names.has(id)) names.set(id, item.displayName || id)
  const kind = selection?.id ?? chosenKind ?? catalog.find(entry => entry.installed)?.kind ?? names.keys().next().value
  const market = kind === MARKET
  const marketTitle = l('Agent 商城', 'Agent marketplace')
  const isHost = !market && (kind === HOST_DETAIL || !kind || (!names.has(kind) && !!plugins?.snapshot))
  const navigate = (id: string, target: string) => {
    setFolded(prev => ({ ...prev, [target]: false }))
    if (slots?.navigation) {
      if (slots.navigation.open({ id, host: target }).status === 'opened') slots.onNavigate?.()
    } else {
      setChosenHost(target)
      setChosenKind(id)
    }
  }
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
  const canManageLocal = !offline && plugins?.snapshot?.canManageLocal
  const canInstall = canManageLocal && !plugins?.error
  const pluginsReady = !offline && !plugins?.loading && !plugins?.error && !!plugins?.snapshot
  const installHint = pluginsReady && !canInstall ? t('prefs.adaptersReadonlyHost') : null
  const installLabel = l('安装 Agent', 'Install agent')
  const add = canInstall && <Tooltip content={installLabel} dismissOnClick>
    <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
      aria-label={installLabel} onClick={() => navigate(MARKET, host)}><PlusIcon size={16} aria-hidden /></v-button>
  </Tooltip>
  const refresh = <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
    aria-label={t('quota.refreshAll')} title={t('quota.refreshAll')}
    disabled={offline || loading || !!quota?.refreshingKind}
    onClick={() => void useAgentsStore.getState().loadQuotas(host, { refresh: true })}>
    <RefreshIcon size={15} className={quota?.loading ? 'hb-quota__spin' : undefined} aria-hidden />
  </v-button>
  const explorer = <NavigationTree label={t('quota.buttonAria')}>
    {options.map(option => {
      const selected = option.id === host
      const open = !(folded[option.id] ?? !selected)
      const status = option.offline ? t('nodes.offline') : l('在线', 'Online')
      return <TreeDisclosure key={option.id} open={open} groupLabel={option.name}
        label={t(open ? 'tools.collapse' : 'tools.expand') + ' · ' + option.name}
        bodyClassName="hb-navigation-tree__items"
        onOpenChange={next => {
          setFolded(prev => ({ ...prev, [option.id]: !next }))
          if (next && !selected && !option.offline) {
            const store = useAgentsStore.getState()
            void store.loadPlugins(option.id)
            void store.loadQuotas(option.id)
          }
        }}
        header={trigger => <div className="hb-tree-row hb-tree-row--two-line hb-agent-host">
          {trigger}
          <v-button className="hb-agent-host__name" type="button" aria-current={selected && isHost ? 'page' : undefined}
            onClick={() => navigate(HOST_DETAIL, option.id)}>
            <ServerIcon size={16} aria-hidden />
            <span><strong title={option.name}>{option.name}</strong>
              <small><i data-offline={!!option.offline} />{option.id ? l('远程', 'Remote') : l('本机', 'Local')} · {status}</small>
            </span>
          </v-button>
        </div>}>
        {option.offline ? <p className="hb-agent-host__note">{t('quota.hostOffline')}</p> :
          selected ? Array.from(names, ([id, name]) => (
            <NavigationItem key={id} label={name} active={kind === id} icon={<BoxIcon size={15} aria-hidden />}
              trailing={<small title={l('各周期中的最低剩余比例', 'Lowest remaining quota across windows')}>
                {remaining(quotas.get(id))}
              </small>}
              onSelect={() => navigate(id, option.id)} />
          )) : open && <OtherHostAgents host={option.id} select={id => navigate(id, option.id)} />}
      </TreeDisclosure>
    })}
  </NavigationTree>
  return <>
    {slots ? <FeatureContent title={market ? marketTitle : isHost ? current?.name : kind && names.get(kind)} explorer={explorer} toolbar={market ? null : <>{refresh}{add}</>} /> : <>{add}{explorer}</>}
    {dialog && dialog.host === host && !offline && <AgentManagementDialog
      key={JSON.stringify(dialog)} host={host} hostName={current?.name} detailKind={dialog.kind}
      onClose={() => setDialog(undefined)}
      onInstalled={entry => {
        setDialog(undefined)
        navigate(entry.kind, dialog.host)
      }} />}
    <div className="hb-agent-preview" key={JSON.stringify([host, kind])}>
      <div className="hb-agent-preview__body">
        {offline ? <Banner>{t('quota.hostOffline')}</Banner> : !(market && canManageLocal) && plugins?.error && <Banner variant="danger">
          {l('读取插件列表失败', 'Failed to load plugins')} · {plugins.error}
          <v-button type="button" size="sm" className="hb-btn hb-btn--secondary hb-btn--sm"
            disabled={plugins.loading} onClick={() => void useAgentsStore.getState().loadPlugins(host)}>{l('重试', 'Retry')}</v-button>
        </Banner>}
        {market ? <>
          <header><h2>{marketTitle}</h2><Badge variant="neutral">{current?.name ?? host}</Badge></header>
          {canManageLocal ? <AgentAdaptersPage target={host} installOnly marketplace
            close={() => navigate(HOST_DETAIL, host)} status={() => {}} />
            : installHint && <Banner>{installHint}</Banner>}
        </> : isHost ? <>
          <header><h2>{current?.name ?? host}</h2>
            <Badge variant={offline ? 'neutral' : 'success'}>{offline ? t('nodes.offline') : l('在线', 'Online')}</Badge>
            {canInstall && <v-button type="button" className="hb-btn hb-btn--secondary hb-btn--sm" size="sm"
              onClick={() => navigate(MARKET, host)}><PlusIcon size={14} aria-hidden />{installLabel}</v-button>}
          </header>
          <p>{host ? l('远程主机', 'Remote host') : l('本机', 'Local host')} · Harbors {plugins?.snapshot?.harborVersion ?? '—'} · {plugins?.error ? '—' : names.size} Agents</p>
          {installHint && names.size > 0 && <Banner>{installHint}</Banner>}
          {pluginsReady && names.size === 0 && <EmptyState compact
            title={l('尚未安装 Agent 插件', 'No agent plugins installed')}
            description={installHint ?? t('agentModal.noAgentsDesc')}
          />}
          {!offline && <UsageStats utc={utc} setUtc={setUtc} host={host} names={names} onSelect={id => navigate(id, host)} />}
        </> : kind && names.has(kind) ? <>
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
          {agent && !offline && <AgentInstall host={host} hostName={current?.name} entry={agent} mode="agent" />}
          {!offline && <UsageStats utc={utc} setUtc={setUtc} host={host} names={names} kind={kind} onSelect={id => navigate(id, host)} />}
          {!offline && quota?.error && <Banner variant="danger">{quota.error}</Banner>}
          {snapshot ? <QuotaCard snapshot={snapshot} nowMs={now} locale={locale} t={t}
            refreshing={!!quota?.loading || quota?.refreshingKind === kind}
            disabled={offline || !!quota?.refreshingKind}
            onRefresh={() => void useAgentsStore.getState().loadQuotas(host, { refresh: true, agentKind: kind })} />
            : (offline || !quota?.error) && (
              <section>
                <h3>{t('quota.title')}</h3>
                <p>{offline ? t('quota.hostOffline') : quota?.loading ? t('quota.loading') : t('quota.unsupported')}</p>
              </section>
            )}
          <section>
            <header className="hb-agent-preview__defaults">
              <h3>{agent?.supportsStructured ? l('运行默认值', 'Run defaults') : t('prefs.adapters')}</h3>
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={offline}
                onClick={() => setDialog({ host, kind })}>{agent?.supportsStructured ? t('prefs.adaptersConfigureDefaults') : l('插件详情', 'Plugin details')}</v-button>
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
        </> : !plugins?.error && <EmptyState title={loading ? l('正在加载 Agent…', 'Loading agents…') : l('没有可用的 Agent', 'No agents available')} />}
      </div>
    </div>
  </>
}

function OtherHostAgents({ host, select }: { host: string; select: (id: string) => void }) {
  const { t } = useI18n()
  const plugins = useAgentsStore(s => s.pluginsByHost[host])
  const local = useAgentsStore(s => s.catalog)
  const quotas = useAgentsStore(s => s.quotasByHost[host])
  const names = new Map((plugins?.snapshot?.catalog ?? (host ? [] : local)).map(item => [item.kind, item.displayName]))
  if (!plugins?.snapshot) for (const item of quotas?.items ?? []) if (!names.has(item.agentKind)) names.set(item.agentKind, item.displayName || item.agentKind)
  if (!names.size) return <p className="hb-agent-host__note">{plugins?.error || quotas?.error || (plugins?.loading ? t('quota.loading') : '—')}</p>
  return <>{Array.from(names, ([id, name]) => <NavigationItem key={id} label={name} icon={<BoxIcon size={15} aria-hidden />}
    trailing={<small>{remaining(quotas?.items.find(item => item.agentKind === id))}</small>} onSelect={() => select(id)} />)}</>
}
