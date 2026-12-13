import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import {
  resolveDefaults, type DefaultScope, type DefaultsRow, type RequestResults, type RunDefaults
} from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, useT } from '../../design-system/index.js'
import { sharedProtocolClient } from '../../protocol-client/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { useWorkspacesStore } from '../../state-workspaces/index.js'
import type { SettingsPageProps } from '../../workbench/index.js'
import { pickDefaultCatalogEntry } from './app-shell-helpers.js'

type Snapshot = RequestResults['settings.read']
export function useDefaults(connection: string) {
  const [data, setData] = useState<Snapshot>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision(n => n + 1), [])
  useEffect(() => {
    setData(undefined)
    setError('')
    if (!connection) return
    return sharedProtocolClient.onServerEvent(event => {
      if (event.kind === 'settings') reload()
    })
  }, [connection, reload])
  useEffect(() => {
    if (!connection) return
    const abort = new AbortController()
    void sharedProtocolClient.request('settings.read', {}, { signal: abort.signal }).then(result => {
      if (abort.signal.aborted) return
      if (result.ok) setData(result.value)
      setError(result.ok ? '' : result.error.message)
    })
    return () => abort.abort()
  }, [connection, revision])
  return { data, error, reload }
}

export const DefaultsContext = createContext<ReturnType<typeof useDefaults> | null>(null)

const label = {
  global: 'prefs.global', workspace: 'prefs.project', bot: 'bot.settings',
  worker: 'prefs.worker', identity: 'prefs.identity', session: 'prefs.session'
} as const
const inherit = '@inherit'

export function RunPage({ scope, target, status }: SettingsPageProps & { scope: DefaultScope }) {
  const t = useT()
  const { data, error, reload } = useContext(DefaultsContext)!
  const bots = useBotsStore(s => s.bots)
  const projects = useWorkspacesStore(s => s.workspaces).filter(w => w.workspaceId !== '__harbor_bots__')
  const agents = useAgentsStore(s => s.catalog).filter(a => a.supportsStructured)
  const bot = bots.find(b => b.botId === target)
  const [preview, setPreview] = useState<string>()
  const [draft, setDraft] = useState<DefaultsRow>()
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
  const levels = data.codex.find(m => m.name === model)?.levels ?? []
  const source = (name?: keyof typeof label) => name ? t(label[name]) : t('prefs.factory')
  function update(values: RunDefaults) {
    setFailure('')
    setSaved(false)
    setDraft({ ...editing, values })
  }
  function cancel() {
    setDraft(undefined)
    setFailure('')
    setSaved(false)
  }
  async function save() {
    if (!draft || busy || conflict) return
    setBusy(true)
    const result = await sharedProtocolClient.request('settings.save', draft)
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
    {agent && ['codex','claude','antigravity'].includes(agent) &&
      <Field label={t('prefs.model')} hint={t('prefs.source')+' · '+source(effective.modelSource)+' · '+(effective.model ?? t('prefs.auto'))+
        (effective.effort ? ' / '+effective.effort : '')}>
        {agent === 'codex' ? <Select value={model ?? inherit} disabled={busy}
          options={[{ label: fallback, value: inherit }, ...data.codex.map(m => ({ label: m.name, value: m.name }))]}
          onValueChange={v => update(v === inherit ? { agent: values.agent } : { agent: values.agent, modelAgent: agent, model: v })} />
          : <Input value={model ?? ''} disabled={busy} placeholder={fallback} maxLength={128}
            onChange={e => update(e.target.value ? { agent: values.agent, modelAgent: agent, model: e.target.value } : { agent: values.agent })} />}
      </Field>}
    {agent === 'codex' && !data.codex.length && <p>{t('prefs.never')}</p>}
    {agent === 'codex' && levels.length > 0 && <Field label={t('prefs.effort')}>
      <Select value={values.effort ?? inherit} disabled={busy}
        options={[{ label: t('prefs.auto'), value: inherit }, ...levels.map(value => ({ value, label: value }))]}
        onValueChange={v => update({ ...values, effort: v === inherit ? undefined : v })} />
    </Field>}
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
