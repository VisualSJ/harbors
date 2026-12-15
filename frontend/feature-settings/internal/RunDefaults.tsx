import { useContext, useEffect, useState } from 'react'
import {
  resourceHost, resolveDefaults, type DefaultScope, type DefaultsRow, type RunDefaults
} from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, useI18n, useT } from '../../design-system/index.js'
import { SettingsResources, useDefaults, DefaultsContext, settings, modelOptions } from '../../state-settings/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import { pickDefaultCatalogEntry } from '../../agent-ui/index.js'

const label = {
  global: 'prefs.global', workspace: 'prefs.project', bot: 'bot.settings',
  worker: 'prefs.worker', identity: 'prefs.identity', session: 'prefs.session'
} as const
const inherit = '@inherit'

export function RunPage({ scope, target, status, drafts }: SettingsPageProps & { scope: DefaultScope; drafts?: Map<string,DefaultsRow> }) {
  const t = useT()
  const { locale } = useI18n()
  const host = resourceHost(target)
  const local = useContext(DefaultsContext)!
  const remote = useDefaults(host, host)
  const { data, error, reload } = host ? remote : local
  const resources = useContext(SettingsResources)
  const localBots = useBotsStore(s => s.bots)
  const localProjects = useWorkspacesStore(s => s.workspaces)
  const bots = resources?.bots ?? localBots
  const projects = (resources?.projects ?? localProjects).filter(w => w.workspaceId !== '__harbor_bots__' && resourceHost(w.workspaceId)===host)
  const catalog = useAgentsStore(s => s.catalog)
  const agents = (host ? remote.catalog : catalog).filter(a => a.supportsStructured)
  const bot = bots.find(b => b.botId === target)
  const [preview, setPreview] = useState<string>()
  const key = scope + ':' + target
  const [draft, setDraft] = useState(() => drafts?.get(key))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)
  useEffect(() => status(!!draft, busy), [status, draft, busy])
  if (!data) return error ? <Banner variant="danger" action={<Button onClick={reload}>{t('prefs.retry')}</Button>}>{error}</Banner>
    : <p role="status">{t('workbench.loading')}</p>
  const rows = data.rows
  const stored = rows.find(row => row.scope === scope && row.id === target)
  const editing = draft ?? stored ?? { id: target, scope, version: 0, values: {} }
  const values = editing.values
  const conflict = draft && (stored?.version ?? 0) !== draft.version
  const project = projects.find(p => p.workspaceId === preview) ?? projects[0]
  const context = {
    workspaceId: scope === 'workspace' ? target : scope === 'worker' ? project?.workspaceId : undefined,
    createdByBotId: scope === 'worker' ? target : undefined,
    botId: scope === 'bot' ? target : undefined,
    botAgent: scope === 'bot' ? bot?.agentKind : undefined
  }
  const layers = [...rows.filter(row => row !== stored), editing]
  const resolved = resolveDefaults(layers, context)
  const agent = resolved.agent ?? pickDefaultCatalogEntry(agents)?.kind
  const effective = resolveDefaults(layers, { ...context, selected: agent })
  const model = values.modelAgent === agent ? values.model : undefined
  const option = modelOptions(data, agent)
  const levels = option?.models.find(m => m.name === model)?.levels ?? []
  const source = (name?: keyof typeof label) => name ? t(label[name]) : t('prefs.factory')
  function update(values: RunDefaults) {
    setFailure('')
    setSaved(false)
    const next = { ...editing, values: { targetBranch: editing.values.targetBranch, ...values } }
    drafts?.set(key,next)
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
    const result = await settings.save(draft)
    setBusy(false)
    if (!result.ok) {
      setFailure(result.error.code === 'CONFLICT' ? t('prefs.conflict') : result.error.message)
      reload()
      return
    }
    cancel()
    setSaved(true)
    reload()
  }
  const fallback = scope === 'global' ? t('prefs.auto') : t('prefs.inherit')
  return <div className="hb-pref-form">
    <p>{t(scope === 'worker' ? 'prefs.workerHint' : 'prefs.hint')}</p>
    {scope === 'worker' && project && <Field label={t('prefs.fromProject')}>
      <Select value={project.workspaceId} onValueChange={setPreview}
        options={projects.map(w => ({ label: w.name, value: w.workspaceId }))} />
    </Field>}
    <Field label={t('prefs.agent')} hint={t('prefs.source')+' · '+source(resolved.agentSource)+' · '+(agent ?? '—')}>
      <Select value={values.agent ?? inherit} disabled={busy} onValueChange={v => update(v === inherit ? {} : { agent: v })}
        options={[{ label: scope === 'bot' ? t('prefs.identity') : scope === 'global' ? t('prefs.factory') : fallback, value: inherit },
          ...agents.map(a => ({ label: a.displayName, value: a.kind, disabled: !a.installed }))]} />
    </Field>
    {agent && option &&
      <Field label={t('prefs.model')} hint={t('prefs.source')+' · '+source(effective.modelSource)+' · '+(effective.model ?? t('prefs.auto'))+
        (effective.effort ? ' / '+effective.effort : '')}>
        {option.input === 'catalog' ? <Select value={model ?? inherit} disabled={busy}
          options={[{ label: fallback, value: inherit }, ...option.models.map(m => ({ label: m.name, value: m.name }))]}
          onValueChange={v => update(v === inherit ? { agent: values.agent } : { agent: values.agent, modelAgent: agent, model: v })} />
          : <Input value={model ?? ''} disabled={busy} placeholder={fallback} maxLength={128}
            onChange={e => update(e.target.value ? { agent: values.agent, modelAgent: agent, model: e.target.value } : { agent: values.agent })} />}
      </Field>}
    {option?.input === 'catalog' && !option.models.length && <p>{t('prefs.never')}</p>}
    {option?.input === 'catalog' && levels.length > 0 && <Field label={t('prefs.effort')}>
      <Select value={values.effort ?? inherit} disabled={busy}
        options={[{ label: t('prefs.auto'), value: inherit }, ...levels.map(value => ({ value, label: value }))]}
        onValueChange={v => update({ ...values, effort: v === inherit ? undefined : v })} />
    </Field>}
    {scope === 'workspace' && (
      <Field label={locale === 'zh' ? '交付目标分支' : 'Delivery target branch'}
        hint={locale === 'zh' ? '留空使用交付时项目检出的分支。合入前需单独确认。' : 'Defaults to the checked-out branch at submission. Merging requires confirmation.'}>
        <Input value={values.targetBranch ?? ''} disabled={busy} maxLength={240}
          placeholder="integration/0.0.2" onChange={e => update({ ...values, targetBranch: e.target.value || undefined })} />
      </Field>
    )}
    {(conflict || failure || error) && <Banner variant="warning">{conflict ? t('prefs.conflict') : failure || error}</Banner>}
    <div className="hb-pref-actions">
      <Button disabled={busy} variant="ghost" onClick={() => update({ targetBranch: undefined })}>
        {t(scope === 'global' ? 'prefs.restore' : 'prefs.inherit')}
      </Button>
      {saved && <span role="status">{t('common.saved')}</span>}
      {draft && <Button disabled={busy} onClick={() => { cancel(); reload() }}>{t(conflict ? 'prefs.retry' : 'common.cancel')}</Button>}
      <Button disabled={!draft || busy || !!conflict} variant="primary" onClick={() => void save()}>{t('common.save')}</Button>
    </div>
  </div>
}
