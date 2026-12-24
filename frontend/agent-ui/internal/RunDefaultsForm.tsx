import { useEffect, useRef, useState } from 'react'
import {
  enginePermissionChoices,
  isPermissionTier,
  resolveDefaults,
  type AgentCatalogEntry,
  type AgentModelOptions,
  type AgentPluginDiagnostic,
  type BotRecord,
  type DefaultScope,
  type DefaultsRow,
  type PermissionTier,
  type RequestResults,
  type Result,
  type RunDefaults
} from '@harbor/contracts'
import { Banner, Button, Field, Input, Select, useT } from '../../design-system/index.js'
import { formatRejectedAdapterOptions, pickDefaultCatalogEntry } from './selection.js'

const SOURCE_LABELS = {
  global: 'prefs.global',
  bot: 'bot.settings',
  identity: 'prefs.identity',
  session: 'prefs.session'
} as const

const INHERIT_VALUE = '@inherit'

type DefaultsSnapshot = RequestResults['settings.read']

function resolveFallbackModelOptions(data: DefaultsSnapshot, kind?: string) {
  if (data.modelOptions) return data.modelOptions.find((option) => option.kind === kind)
  if (kind === 'codex') return { input: 'catalog' as const, models: data.codex }
  if (kind === 'claude' || kind === 'antigravity') return { input: 'text' as const, models: [] }
  return undefined
}

export interface RunDefaultsModelCatalogState {
  readonly option?: AgentModelOptions
  readonly loading?: boolean
  readonly failed?: boolean
  readonly reload: () => void
}

export interface RunDefaultsFormProps {
  readonly scope: DefaultScope
  readonly rowTarget: string
  readonly draftKey: string
  readonly data?: DefaultsSnapshot
  readonly error?: string
  readonly reload: () => void
  readonly agents: readonly AgentCatalogEntry[]
  readonly rejected?: readonly AgentPluginDiagnostic[]
  readonly botContext?: {
    readonly botId: string
    readonly botAgent?: string
    readonly botSafetyMode?: BotRecord['safetyMode']
  }
  readonly onDiscoverModels?: (
    kind: string,
    signal: AbortSignal
  ) => Promise<AgentModelOptions | undefined>
  readonly onSave: (row: DefaultsRow) => Promise<Result<DefaultsRow>>
  readonly onStatusChange?: (dirty: boolean, busy: boolean) => void
  readonly drafts?: Map<string, DefaultsRow>
}

export function RunDefaultsForm({
  scope,
  rowTarget,
  draftKey,
  data,
  error,
  reload,
  agents,
  rejected,
  botContext,
  onDiscoverModels,
  onSave,
  onStatusChange,
  drafts
}: RunDefaultsFormProps) {
  const t = useT()
  const [draft, setDraft] = useState(() => drafts?.get(draftKey))
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState(false)
  const [modeChangeNotice, setModeChangeNotice] = useState(false)
  const [discovered, setDiscovered] = useState<{
    readonly draftKey: string
    readonly kind: string
    readonly option?: AgentModelOptions
  }>()
  const [discoverRetry, setDiscoverRetry] = useState(0)

  const mountedRef = useRef(true)
  const keyRef = useRef(draftKey)
  keyRef.current = draftKey
  const saveSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    saveSeqRef.current += 1
    setDraft(drafts?.get(draftKey))
    setBusy(false)
    setFailure('')
    setSaved(false)
    setModeChangeNotice(false)
  }, [draftKey, drafts])

  useEffect(() => {
    onStatusChange?.(Boolean(draft), busy)
  }, [onStatusChange, draft, busy])

  const current = draft ?? data?.rows.find((row) => row.scope === scope && row.id === rowTarget)
  const currentAgent =
    current?.values.agent ??
    botContext?.botAgent ??
    data?.rows.find((row) => row.scope === 'global')?.values.agent ??
    pickDefaultCatalogEntry(agents)?.kind
  const baseSpec = data?.modelOptions?.find((item) => item.kind === currentAgent)
  const discoverKind =
    onDiscoverModels && baseSpec?.onDemand && baseSpec.input === 'catalog' && !baseSpec.models.length
      ? baseSpec.kind
      : undefined

  useEffect(() => {
    setDiscovered(undefined)
    if (!discoverKind || !onDiscoverModels) return
    const abort = new AbortController()
    const activeDraftKey = draftKey
    void onDiscoverModels(discoverKind, abort.signal).then((option) => {
      if (abort.signal.aborted || !mountedRef.current) return
      setDiscovered({ draftKey: activeDraftKey, kind: discoverKind, option })
    })
    return () => abort.abort()
  }, [draftKey, discoverKind, discoverRetry, onDiscoverModels])

  const discoverLoaded =
    Boolean(discoverKind) &&
    discovered?.draftKey === draftKey &&
    discovered.kind === discoverKind
  const catalogState: RunDefaultsModelCatalogState = {
    option: discoverLoaded ? (discovered?.option ?? baseSpec) : baseSpec,
    loading: Boolean(discoverKind) && !discoverLoaded,
    failed: discoverLoaded && !discovered?.option?.models.length,
    reload: () => setDiscoverRetry((n) => n + 1)
  }

  if (!data) {
    return error ? (
      <Banner variant="danger" action={<Button onClick={reload}>{t('prefs.retry')}</Button>}>
        {error}
      </Banner>
    ) : (
      <p role="status">{t('workbench.loading')}</p>
    )
  }

  const rejectedOptions = formatRejectedAdapterOptions(rejected, t)
  const rows = data.rows
  const stored = rows.find((row) => row.scope === scope && row.id === rowTarget)
  const editing = draft ?? stored ?? { id: rowTarget, scope, version: 0, values: {} }
  const values = editing.values
  const conflict = Boolean(draft && (stored?.version ?? 0) !== draft.version)
  const context = {
    botId: scope === 'bot' ? botContext?.botId : undefined,
    botAgent: scope === 'bot' ? botContext?.botAgent : undefined,
    botSafetyMode: scope === 'bot' ? botContext?.botSafetyMode : undefined
  }
  const layers = [...rows.filter((row) => row !== stored), editing]
  const resolved = resolveDefaults(layers, context)
  const agent = resolved.agent ?? pickDefaultCatalogEntry(agents)?.kind
  const effective = resolveDefaults(layers, { ...context, selected: agent })
  const model = values.modelAgent === agent ? values.model : undefined
  const option =
    catalogState.option?.kind === agent
      ? catalogState.option
      : resolveFallbackModelOptions(data, agent)
  const levels = option?.models.find((m) => m.name === model)?.levels ?? []
  const sourceLabel = (name?: keyof typeof SOURCE_LABELS) =>
    name ? t(SOURCE_LABELS[name]) : t('prefs.factory')
  const selectedAdapter = agents.find((item) => item.kind === agent)
  const supported = selectedAdapter?.supportedSafetyModes
  const knownEngine = agent === 'codex' || agent === 'claude'
  const safetyChoices = (supported || knownEngine ? enginePermissionChoices(agent) : [])
    .filter((choice) => !supported || supported.includes(choice.value as PermissionTier))
    .map((choice) => ({ value: choice.value, label: choice.name }))
  const nativeChoices = (selectedAdapter?.nativeLaunchModes ?? []).filter(
    (choice) => !choice.disabled
  )
  const effectiveSafety = effective.nativeLaunchMode ?? effective.safetyMode ?? 'default'

  function update(nextValues: RunDefaults) {
    setFailure('')
    setSaved(false)
    const {
      agent: nextAgent,
      modelAgent: nextModelAgent,
      model: nextModel,
      effort: nextEffort,
      safetyMode: nextSafetyMode,
      nativeLaunchMode: nextNativeMode
    } = nextValues
    const preservedRoots = scope === 'global' ? editing.values.resourceRoots : undefined
    const cleaned: RunDefaults = {
      ...(nextAgent ? { agent: nextAgent } : {}),
      ...(nextModelAgent ? { modelAgent: nextModelAgent } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextSafetyMode ? { safetyMode: nextSafetyMode } : {}),
      ...(nextNativeMode ? { nativeLaunchMode: nextNativeMode } : {}),
      ...(preservedRoots?.length ? { resourceRoots: preservedRoots } : {})
    }
    const next = { ...editing, values: cleaned }
    drafts?.set(draftKey, next)
    setDraft(next)
  }

  function cancel() {
    drafts?.delete(draftKey)
    setDraft(undefined)
    setFailure('')
    setSaved(false)
  }

  async function save() {
    if (!draft || busy || conflict) return
    const seq = ++saveSeqRef.current
    const activeKey = draftKey
    const activeDraft = draft
    setBusy(true)
    const result = await onSave(activeDraft)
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

  return (
    <div className="hb-pref-form">
      <p>{t('prefs.hint')}</p>
      <Field
        label={t('prefs.agent')}
        hint={`${t('prefs.source')} · ${sourceLabel(resolved.agentSource)} · ${agent ?? '—'}`}
      >
        <Select
          value={values.agent ?? INHERIT_VALUE}
          disabled={busy}
          onValueChange={(v) => {
            if (values.nativeLaunchMode && v !== values.nativeLaunchMode.agent) {
              setModeChangeNotice(true)
            }
            update(
              v === INHERIT_VALUE
                ? { safetyMode: values.safetyMode }
                : { agent: v, safetyMode: values.safetyMode }
            )
          }}
          options={[
            {
              label: scope === 'bot' ? t('prefs.identity') : t('prefs.factory'),
              value: INHERIT_VALUE
            },
            ...agents.map((a) => ({
              label: a.displayName,
              value: a.kind,
              disabled: !a.installed
            })),
            ...rejectedOptions
          ]}
        />
      </Field>
      {(modeChangeNotice ||
        (values.nativeLaunchMode && values.nativeLaunchMode.agent !== agent)) && (
        <p role="status">{t('prefs.noEquivalentMode')}</p>
      )}
      {agent && option && (
        <Field
          label={t('prefs.model')}
          hint={`${t('prefs.source')} · ${sourceLabel(effective.modelSource)} · ${effective.model ?? t('prefs.auto')}${effective.effort ? ` / ${effective.effort}` : ''}`}
        >
          {option.input === 'catalog' ? (
            <Select
              value={model ?? INHERIT_VALUE}
              disabled={busy}
              options={[
                { label: fallback, value: INHERIT_VALUE },
                ...option.models.map((m) => ({ label: m.name, value: m.name }))
              ]}
              onValueChange={(v) =>
                update(
                  v === INHERIT_VALUE
                    ? {
                        agent: values.agent,
                        safetyMode: values.safetyMode,
                        nativeLaunchMode: values.nativeLaunchMode
                      }
                    : {
                        agent: values.agent,
                        modelAgent: agent,
                        model: v,
                        effort:
                          values.effort &&
                          option.models.find((m) => m.name === v)?.levels.includes(values.effort)
                            ? values.effort
                            : undefined,
                        safetyMode: values.safetyMode,
                        nativeLaunchMode: values.nativeLaunchMode
                      }
                )
              }
            />
          ) : (
            <Input
              value={model ?? ''}
              disabled={busy}
              placeholder={fallback}
              maxLength={128}
              onChange={(e) =>
                update(
                  e.target.value
                    ? {
                        agent: values.agent,
                        modelAgent: agent,
                        model: e.target.value,
                        safetyMode: values.safetyMode,
                        nativeLaunchMode: values.nativeLaunchMode
                      }
                    : {
                        agent: values.agent,
                        safetyMode: values.safetyMode,
                        nativeLaunchMode: values.nativeLaunchMode
                      }
                )
              }
            />
          )}
        </Field>
      )}
      {catalogState.loading && <p role="status">{t('chat.loadingModels')}</p>}
      {catalogState.failed && (
        <Banner
          variant="danger"
          action={<Button onClick={catalogState.reload}>{t('prefs.retry')}</Button>}
        >
          {t('chat.modelsFailed')}
        </Banner>
      )}
      {option?.input === 'catalog' &&
        !option.models.length &&
        !catalogState.loading &&
        !catalogState.failed && <p>{t('prefs.never')}</p>}
      {option?.input === 'catalog' && levels.length > 0 && (
        <Field label={t('prefs.effort')}>
          <Select
            value={values.effort ?? INHERIT_VALUE}
            disabled={busy}
            options={[
              { label: t('prefs.auto'), value: INHERIT_VALUE },
              ...levels.map((value) => ({ value, label: value }))
            ]}
            onValueChange={(v) =>
              update({ ...values, effort: v === INHERIT_VALUE ? undefined : v })
            }
          />
        </Field>
      )}
      <Field
        label={t('prefs.safety')}
        hint={`${t('prefs.source')} · ${sourceLabel(effective.safetySource)} · ${effectiveSafety}`}
      >
        <Select
          value={
            values.nativeLaunchMode
              ? `@native:${values.nativeLaunchMode.value}`
              : (values.safetyMode ?? INHERIT_VALUE)
          }
          disabled={busy}
          options={[
            {
              label: scope === 'bot' ? t('prefs.inherit') : t('prefs.factory'),
              value: INHERIT_VALUE
            },
            ...safetyChoices,
            ...nativeChoices.map((choice) => ({
              value: `@native:${choice.value}`,
              label: choice.name
            }))
          ]}
          onValueChange={(v) => {
            const next = isPermissionTier(v) ? v : undefined
            const native = nativeChoices.find((choice) => `@native:${choice.value}` === v)
            update({
              ...values,
              safetyMode: next,
              nativeLaunchMode: native && agent ? { agent, value: native.value } : undefined
            })
          }}
        />
      </Field>
      {!nativeChoices.length && !supported && !knownEngine && (
        <p>{t('prefs.undeclaredStartupModes')}</p>
      )}
      {effectiveSafety === 'bypass' && (
        <Banner variant="warning" layout="strip">
          {t('prefs.safetyBypassWarning')}
        </Banner>
      )}
      {(conflict || failure || error) && (
        <Banner variant="warning">{conflict ? t('prefs.conflict') : failure || error}</Banner>
      )}
      <div className="hb-pref-actions">
        <Button disabled={busy} variant="ghost" onClick={() => update({})}>
          {t(scope === 'global' ? 'prefs.restore' : 'prefs.inherit')}
        </Button>
        {saved && <span role="status">{t('common.saved')}</span>}
        {draft && (
          <Button
            disabled={busy}
            onClick={() => {
              cancel()
              reload()
            }}
          >
            {t(conflict ? 'prefs.retry' : 'common.cancel')}
          </Button>
        )}
        <Button
          disabled={!draft || busy || conflict}
          variant="primary"
          onClick={() => void save()}
        >
          {t('common.save')}
        </Button>
      </div>
    </div>
  )
}
