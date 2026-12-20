import { useContext, useEffect, useState } from 'react'
import {
  isPermissionTier,
  resourceHost,
  resolveDefaults,
  type DefaultScope,
  type DefaultsRow,
  type PermissionTier,
  type RunDefaults
} from '@harbor/contracts'
import { Banner, Button, ConfirmDialog, Field, Input, Select, useT } from '../../design-system/index.js'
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
  const [confirmBypass, setConfirmBypass] = useState(false)
  const [bypassConfirmed, setBypassConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => status(!!draft, busy), [status, draft, busy])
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
  const option = modelOptions(data, agent)
  const levels = option?.models.find(m => m.name === model)?.levels ?? []
  const source = (name?: keyof typeof label) => name ? t(label[name]) : t('prefs.factory')
  const safetyChoices: readonly { value: PermissionTier; label: string; description: string }[] = [
    { value: 'plan', label: t('bot.safetyTierPlan'), description: t('chat.configModePlanDesc') },
    { value: 'default', label: t('bot.safetyTierDefault'), description: t('chat.configModeDefaultDesc') },
    { value: 'accept-edits', label: t('bot.safetyTierAcceptEdits'), description: t('chat.configModeAcceptEditsDesc') },
    { value: 'auto', label: t('bot.safetyTierAuto'), description: t('chat.configModeAutoDesc') },
    { value: 'bypass', label: t('bot.safetyTierBypass'), description: t('chat.configModeBypassDesc') }
  ]
  const effectiveSafety = effective.safetyMode ?? 'default'
  function update(nextValues: RunDefaults) {
    setFailure('')
    setSaved(false)
    const { agent, modelAgent, model, effort, safetyMode } = nextValues
    const cleaned: RunDefaults = {
      ...(agent ? { agent } : {}),
      ...(modelAgent ? { modelAgent } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(safetyMode ? { safetyMode } : {})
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
    setBusy(true)
    const result = await settings.save(
      draft,
      host,
      draft.values.safetyMode === 'bypass' && (bypassConfirmed || stored?.values.safetyMode === 'bypass')
        ? { confirmDangerousBypass: true }
        : undefined
    )
    setBusy(false)
    if (!result.ok) {
      setFailure(result.error.code === 'CONFLICT' ? t('prefs.conflict') : result.error.message)
      reload()
      return
    }
    setBypassConfirmed(false)
    cancel()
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
        onValueChange={v => update(v === inherit ? { safetyMode: values.safetyMode } : { agent: v, safetyMode: values.safetyMode })}
        options={[{ label: scope === 'bot' ? t('prefs.identity') : t('prefs.factory'), value: inherit },
          ...agents.map(a => ({ label: a.displayName, value: a.kind, disabled: !a.installed })),
          ...rejectedOptions]} />
    </Field>
    {agent && option &&
      <Field label={t('prefs.model')} hint={t('prefs.source') + ' · ' + source(effective.modelSource) + ' · ' + (effective.model ?? t('prefs.auto')) +
        (effective.effort ? ' / ' + effective.effort : '')}>
        {option.input === 'catalog' ? <Select value={model ?? inherit} disabled={busy}
          options={[{ label: fallback, value: inherit }, ...option.models.map(m => ({ label: m.name, value: m.name }))]}
          onValueChange={v => update(v === inherit
            ? { agent: values.agent, safetyMode: values.safetyMode }
            : { agent: values.agent, modelAgent: agent, model: v, safetyMode: values.safetyMode })} />
          : <Input value={model ?? ''} disabled={busy} placeholder={fallback} maxLength={128}
            onChange={e => update(e.target.value
              ? { agent: values.agent, modelAgent: agent, model: e.target.value, safetyMode: values.safetyMode }
              : { agent: values.agent, safetyMode: values.safetyMode })} />}
      </Field>}
    {option?.input === 'catalog' && !option.models.length && <p>{t('prefs.never')}</p>}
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
        value={values.safetyMode ?? inherit}
        disabled={busy}
        options={[
          { label: scope === 'bot' ? t('prefs.inherit') : t('prefs.factory'), value: inherit },
          ...safetyChoices
        ]}
        onValueChange={v => {
          const next = isPermissionTier(v) ? v : undefined
          if (next === 'bypass' && values.safetyMode !== 'bypass') {
            setConfirmBypass(true)
            return
          }
          setBypassConfirmed(false)
          update({ ...values, safetyMode: next })
        }}
      />
    </Field>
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
    {confirmBypass && (
      <ConfirmDialog
        title={t('safety.bypassConfirmTitle')}
        confirmLabel={t('safety.bypassConfirmAction')}
        onClose={() => setConfirmBypass(false)}
        onConfirm={() => {
          setConfirmBypass(false)
          setBypassConfirmed(true)
          update({ ...values, safetyMode: 'bypass' })
        }}
      >
        <p className="hb-confirm-copy">{t('safety.bypassConfirmDesc')}</p>
      </ConfirmDialog>
    )}
  </div>
}
