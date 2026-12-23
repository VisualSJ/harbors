import { useModelCatalog } from '../../state-settings/index.js'
import { useContext, useEffect, useRef, useState } from 'react'
import {
  enginePermissionChoices,
  isPermissionTier,
  resourceHost,
  resolveDefaults,
  type DefaultScope,
  type DefaultsRow,
  type PermissionTier,
  type RunDefaults
} from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, useHarborLocale, useT } from '../../design-system/index.js'
import { SettingsResources, useDefaults, DefaultsContext, settings, modelOptions } from '../../state-settings/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { formatRejectedAdapterOptions, pickDefaultCatalogEntry } from '../../agent-ui/index.js'

const label = {
  global: 'prefs.global', bot: 'bot.settings',
  identity: 'prefs.identity', session: 'prefs.session'
} as const
const inherit = '@inherit'

export function RunPage({ scope, target, status, drafts }: SettingsPageProps & { scope: DefaultScope; drafts?: Map<string, DefaultsRow> }) {
  const t = useT()
  const { locale } = useHarborLocale()
  const resources = useContext(SettingsResources)
  const [selectedHost, setSelectedHost] = useState('')
  const host = scope === 'global' ? (resourceHost(target) || selectedHost) : resourceHost(target)
  const local = useContext(DefaultsContext)!
  const remote = useDefaults(host, host)
  const { data, error, reload } = host ? remote : local
  const localBots = useBotsStore(s => s.bots)
  const bots = resources?.bots ?? localBots
  const catalog = useAgentsStore(s => s.catalog)
  const hostPlugins = useAgentsStore(s => s.pluginsByHost[host || ''])
  const loadPlugins = useAgentsStore(s => s.loadPlugins)
  useEffect(() => {
    if (!hostPlugins) void loadPlugins(host)
  }, [host, hostPlugins, loadPlugins])
  const rejectedOptions = formatRejectedAdapterOptions(hostPlugins?.snapshot?.rejected, t)
  const agents = (host ? remote.catalog : catalog).filter(a => a.supportsStructured)
  const bot = bots.find(b => b.botId === target)
  const rowTarget = scope === 'global' ? '' : target
  const key = scope + ':' + (host ? '@' + host + '/' + rowTarget : rowTarget)
  const [draft, setDraft] = useState(() => drafts?.get(key))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)
  const [modeChangeNotice, setModeChangeNotice] = useState(false)
  const mountedRef = useRef(true)
  const keyRef = useRef(key)
  keyRef.current = key
  const saveSeqRef = useRef(0)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useEffect(() => {
    saveSeqRef.current += 1
    setBusy(false)
  }, [key])
  useEffect(() => status(!!draft, busy), [status, draft, busy])
  const current = draft ?? data?.rows.find(row => row.scope === scope && row.id === rowTarget)
  const currentAgent = current?.values.agent ?? bot?.agentKind ?? data?.rows.find(row => row.scope === 'global')?.values.agent ?? pickDefaultCatalogEntry(agents)?.kind
  const catalogState = useModelCatalog(host, data?.modelOptions?.find(item => item.kind === currentAgent))
  if (!data) return error ? <Banner variant="danger" action={<Button onClick={reload}>{t('prefs.retry')}</Button>}>{error}</Banner>
    : <p role="status">{t('workbench.loading')}</p>
  const rows = data.rows
  const stored = rows.find(row => row.scope === scope && row.id === rowTarget)
  const editing = draft ?? stored ?? { id: rowTarget, scope, version: 0, values: {} }
  const values = editing.values
  const conflict = draft && (stored?.version ?? 0) !== draft.version
  const context = {
    botId: scope === 'bot' ? target : undefined,
    botAgent: scope === 'bot' ? bot?.agentKind : undefined,
    botSafetyMode: scope === 'bot' ? bot?.safetyMode : undefined
  }
  const layers = [...rows.filter(row => row !== stored), editing]
  const resolved = resolveDefaults(layers, context)
  const agent = resolved.agent ?? pickDefaultCatalogEntry(agents)?.kind
  const effective = resolveDefaults(layers, { ...context, selected: agent })
  const model = values.modelAgent === agent ? values.model : undefined
  const option = catalogState.option?.kind === agent ? catalogState.option : modelOptions(data, agent)
  const levels = option?.models.find(m => m.name === model)?.levels ?? []
  const source = (name?: keyof typeof label) => name ? t(label[name]) : t('prefs.factory')
  const selectedAdapter = agents.find(item => item.kind === agent)
  const supported = selectedAdapter?.supportedSafetyModes
  const knownEngine = agent === 'codex' || agent === 'claude'
  const safetyChoices = (supported || knownEngine ? enginePermissionChoices(agent) : [])
    .filter(choice => !supported || supported.includes(choice.value as PermissionTier))
    .map(choice => ({ value: choice.value, label: choice.name }))
  const nativeChoices = (selectedAdapter?.nativeLaunchModes ?? []).filter(choice => !choice.disabled)
  const effectiveSafety = effective.nativeLaunchMode ?? effective.safetyMode ?? 'default'
  function update(nextValues: RunDefaults) {
    setFailure('')
    setSaved(false)
    const { agent, modelAgent, model, effort, safetyMode, nativeLaunchMode } = nextValues
    const preservedRoots = scope === 'global' ? editing.values.resourceRoots : undefined
    const cleaned: RunDefaults = {
      ...(agent ? { agent } : {}),
      ...(modelAgent ? { modelAgent } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(safetyMode ? { safetyMode } : {}),
      ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
      ...(preservedRoots?.length ? { resourceRoots: preservedRoots } : {})
    }
    const next = { ...editing, values: cleaned }
    drafts?.set(key, next)
    setDraft(next)
  }
  function cancel() {
    drafts?.delete(key)
    setDraft(undefined)
    setFailure('')
    setSaved(false)
  }
  async function save() {
    if (!draft || busy || conflict) return
    const seq = ++saveSeqRef.current
    const activeKey = key
    const activeHost = host
    const activeDraft = draft
    setBusy(true)
    const result = await settings.save(activeDraft, activeHost)
    if (!mountedRef.current || seq !== saveSeqRef.current || keyRef.current !== activeKey) return
    setBusy(false)
    if (!result.ok) {
      setFailure(result.error.code === 'CONFLICT' ? t('prefs.conflict') : result.error.message)
      reload()
      return
    }
    drafts?.delete(activeKey)
    setDraft(undefined)
    setFailure('')
    setSaved(true)
    reload()
  }
  const fallback = scope === 'global' ? t('prefs.auto') : t('prefs.inherit')
  return <div className="hb-pref-form">
    <p>{t('prefs.hint')}</p>
    {scope === 'global' && resources?.hosts && resources.hosts.length > 1 && (
      <Field label={t('prefs.targetHost')}>
        <Select
          value={host || 'local'}
          disabled={busy || !!draft}
          options={resources.hosts.map(h => ({ value: h.id || 'local', label: h.name }))}
          onValueChange={v => {
            cancel()
            setSelectedHost(v === 'local' ? '' : v)
          }}
        />
      </Field>
    )}
    <Field label={t('prefs.agent')} hint={t('prefs.source') + ' · ' + source(resolved.agentSource) + ' · ' + (agent ?? '—')}>
      <Select value={values.agent ?? inherit} disabled={busy}
        onValueChange={v => {
          if (values.nativeLaunchMode && v !== values.nativeLaunchMode.agent) setModeChangeNotice(true)
          update(v === inherit ? { safetyMode: values.safetyMode } : { agent: v, safetyMode: values.safetyMode })
        }}
        options={[{ label: scope === 'bot' ? t('prefs.identity') : t('prefs.factory'), value: inherit },
          ...agents.map(a => ({ label: a.displayName, value: a.kind, disabled: !a.installed })),
          ...rejectedOptions]} />
    </Field>
    {(modeChangeNotice || (values.nativeLaunchMode && values.nativeLaunchMode.agent !== agent)) && (
      <p role="status">{locale === 'zh' ? '目标引擎没有已确认的等价模式，将使用其默认模式。' : 'No equivalent mode is confirmed for this engine; its default will be used.'}</p>
    )}
    {agent && option &&
      <Field label={t('prefs.model')} hint={t('prefs.source') + ' · ' + source(effective.modelSource) + ' · ' + (effective.model ?? t('prefs.auto')) +
        (effective.effort ? ' / ' + effective.effort : '')}>
        {option.input === 'catalog' ? <Select value={model ?? inherit} disabled={busy}
          options={[{ label: fallback, value: inherit }, ...option.models.map(m => ({ label: m.name, value: m.name }))]}
          onValueChange={v => update(v === inherit
            ? { agent: values.agent, safetyMode: values.safetyMode, nativeLaunchMode: values.nativeLaunchMode }
            : { agent: values.agent, modelAgent: agent, model: v,
                effort: values.effort && option.models.find(m => m.name === v)?.levels.includes(values.effort) ? values.effort : undefined,
                safetyMode: values.safetyMode, nativeLaunchMode: values.nativeLaunchMode })} />
          : <Input value={model ?? ''} disabled={busy} placeholder={fallback} maxLength={128}
            onChange={e => update(e.target.value
              ? { agent: values.agent, modelAgent: agent, model: e.target.value, safetyMode: values.safetyMode, nativeLaunchMode: values.nativeLaunchMode }
              : { agent: values.agent, safetyMode: values.safetyMode, nativeLaunchMode: values.nativeLaunchMode })} />}
      </Field>}
    {catalogState.loading && <p role="status">{t('chat.loadingModels')}</p>}
    {catalogState.failed && <Banner variant="danger" action={<Button onClick={catalogState.reload}>{t('prefs.retry')}</Button>}>{t('chat.modelsFailed')}</Banner>}
    {option?.input === 'catalog' && !option.models.length && !catalogState.loading && !catalogState.failed && <p>{t('prefs.never')}</p>}
    {option?.input === 'catalog' && levels.length > 0 && <Field label={t('prefs.effort')}>
      <Select value={values.effort ?? inherit} disabled={busy}
        options={[{ label: t('prefs.auto'), value: inherit }, ...levels.map(value => ({ value, label: value }))]}
        onValueChange={v => update({ ...values, effort: v === inherit ? undefined : v })} />
    </Field>}
    <Field
      label={t('prefs.safety')}
      hint={t('prefs.source') + ' · ' + source(effective.safetySource) + ' · ' + effectiveSafety}
    >
      <Select
        value={values.nativeLaunchMode ? `@native:${values.nativeLaunchMode.value}` : values.safetyMode ?? inherit}
        disabled={busy}
        options={[
          { label: scope === 'bot' ? t('prefs.inherit') : t('prefs.factory'), value: inherit },
          ...safetyChoices,
          ...nativeChoices.map(choice => ({ value: `@native:${choice.value}`, label: choice.name }))
        ]}
        onValueChange={v => {
          const next = isPermissionTier(v) ? v : undefined
          const native = nativeChoices.find(choice => `@native:${choice.value}` === v)
          update({ ...values, safetyMode: next, nativeLaunchMode: native && agent ? { agent, value: native.value } : undefined })
        }}
      />
    </Field>
    {!nativeChoices.length && !supported && !knownEngine && (
      <p>{locale === 'zh'
        ? '此引擎未声明可在启动时设置的模式；会话启动后可选择其实际提供的选项。'
        : 'This engine has not declared startup modes. Choose its available options after the session starts.'}</p>
    )}
    {effectiveSafety === 'bypass' && (
      <Banner variant="warning" layout="strip">{t('prefs.safetyBypassWarning')}</Banner>
    )}
    {(conflict || failure || error) && <Banner variant="warning">{conflict ? t('prefs.conflict') : failure || error}</Banner>}
    <div className="hb-pref-actions">
      <Button disabled={busy} variant="ghost" onClick={() => update({})}>
        {t(scope === 'global' ? 'prefs.restore' : 'prefs.inherit')}
      </Button>
      {saved && <span role="status">{t('common.saved')}</span>}
      {draft && <Button disabled={busy} onClick={() => { cancel(); reload() }}>{t(conflict ? 'prefs.retry' : 'common.cancel')}</Button>}
      <Button disabled={!draft || busy || !!conflict} variant="primary" onClick={() => void save()}>{t('common.save')}</Button>
    </div>
  </div>
}
