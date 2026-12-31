import { useEffect, useRef, useState } from 'react'
import {
  enginePermissionChoices,
  isEffortCompatibleWithModel,
  isPermissionTier,
  normalizePermissionTier,
  availableSpeeds, readRunConfig, transferModelSettings, resolveAvailableEffortLevels,
  resolveDefaults,
  type AgentCatalogEntry,
  type AgentModelOptions,
  type AgentPluginDiagnostic,
  type DefaultScope,
  type DefaultsRow,
  type PermissionTier,
  type RequestResults,
  type Result,
  type RunDefaults
} from '@harbor/contracts'
import { Banner, Field, useI18n } from '../../design-system/index.js'
import { formatRejectedAdapterOptions, pickDefaultCatalogEntry } from './selection.js'

const SOURCE_LABELS = {
  global: 'prefs.global',
  workspace: 'project.defaults',
  agent: 'prefs.agentPlugin',
  bot: 'bot.settings',
  identity: 'prefs.identity',
  session: 'prefs.session'
} as const

const INHERIT_VALUE = '@inherit'

type DefaultsSnapshot = RequestResults['settings.read']

function resolveFallbackModelOptions(
  data: DefaultsSnapshot,
  kind?: string,
  catalogEntry?: AgentCatalogEntry
): AgentModelOptions | undefined {
  if (data.modelOptions) {
    const found = data.modelOptions.find((option) => option.kind === kind)
    if (found) return found
  }
  if (!kind) return undefined
  if (kind === 'codex') {
    return {
      kind,
      input: 'catalog' as const,
      models: data.codex,
      ...(catalogEntry?.effortLevels?.length ? { effortLevels: [...catalogEntry.effortLevels] } : {})
    }
  }
  if (kind === 'claude') {
    return {
      kind,
      input: 'text' as const,
      models: [],
      effortLevels: catalogEntry?.effortLevels?.length
        ? [...catalogEntry.effortLevels]
        : ['low', 'medium', 'high', 'xhigh', 'max']
    }
  }
  if (kind === 'antigravity') {
    return {
      kind,
      input: 'text' as const,
      models: [],
      ...(catalogEntry?.effortLevels?.length ? { effortLevels: [...catalogEntry.effortLevels] } : {})
    }
  }
  return {
    kind,
    input: 'text' as const,
    models: [],
    ...(catalogEntry?.effortLevels?.length ? { effortLevels: [...catalogEntry.effortLevels] } : {})
  }
}

export interface RunDefaultsModelCatalogState {
  readonly option?: AgentModelOptions
  readonly loading?: boolean
  readonly failed?: boolean
  readonly reload: () => void
}

export interface RunDefaultsFormProps {
  readonly scope: Exclude<DefaultScope, 'global'>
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
  }
  readonly onDiscoverModels?: (
    kind: string,
    signal: AbortSignal
  ) => Promise<AgentModelOptions | undefined>
  readonly onSave: (row: DefaultsRow) => Promise<Result<DefaultsRow>>
  readonly onSaved?: () => void
  readonly onStatusChange?: (dirty: boolean, busy: boolean) => void
  readonly drafts?: Map<string, DefaultsRow>
  readonly hideHint?: boolean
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
  onSaved,
  onStatusChange,
  drafts,
  hideHint = false
}: RunDefaultsFormProps) {
  const { t, locale } = useI18n()
  const zh = locale === 'zh'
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
    scope === 'agent'
      ? rowTarget
      : (current?.values.agent ??
          botContext?.botAgent ??
          (scope === 'bot' ? pickDefaultCatalogEntry(agents)?.kind : undefined))
  const baseSpec = data?.modelOptions?.find((item) => item.kind === currentAgent)
  const discoverKind =
    onDiscoverModels &&
    baseSpec?.onDemand &&
    baseSpec.input === 'catalog' &&
    !baseSpec.models.length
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
      <Banner variant="danger" action={<v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={reload}>{t('prefs.retry')}</v-button>}>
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

  const agent = currentAgent
  const inheritsAgent = scope === 'bot' || scope === 'workspace'
  const selectedAdapter = agents.find((item) => item.kind === agent)
  const option =
    catalogState.option?.kind === agent
      ? catalogState.option
      : resolveFallbackModelOptions(data, agent, selectedAdapter)

  const modelOptionsList = agent && option ? [option] : undefined
  const context = {
    workspaceId: scope === 'workspace' ? rowTarget : undefined,
    botId: scope === 'bot' ? (botContext?.botId ?? rowTarget) : undefined,
    botAgent: scope === 'bot' ? agent : undefined,
    selected: scope === 'agent' ? rowTarget : undefined,
    modelOptions: modelOptionsList
  }
  const layers = [...rows.filter((row) => row !== stored), editing]
  const effective = resolveDefaults(layers, context)
  const pluginDefaults = agent
    ? resolveDefaults(
        rows.filter((row) => !(scope === 'agent' && row.scope === 'agent' && row.id === rowTarget)),
        { selected: agent, modelOptions: modelOptionsList }
      )
    : undefined

  const pluginDisplayName = selectedAdapter?.displayName ?? agent ?? t('prefs.agentPlugin')
  const model = values.model
  const effectiveModelForEffort =
    inheritsAgent ? (model ?? pluginDefaults?.model) : model
  const availableEffortLevels = resolveAvailableEffortLevels(
    option,
    effectiveModelForEffort,
    selectedAdapter?.effortLevels
  )
  const speeds = availableSpeeds(option, effectiveModelForEffort)
  const inheritedSpeed = pluginDefaults?.speed && speeds.includes(pluginDefaults.speed) ? pluginDefaults.speed : undefined
  const effortChoices =
    values.effort && !availableEffortLevels.includes(values.effort)
      ? [values.effort, ...availableEffortLevels]
      : availableEffortLevels

  const sourceLabel = (name?: keyof typeof SOURCE_LABELS) =>
    name ? t(SOURCE_LABELS[name]) : t('prefs.factory')

  const supported = selectedAdapter?.supportedSafetyModes
  const knownEngine = agent === 'codex' || agent === 'claude' || agent === 'antigravity'
  const safetyChoices = (supported || knownEngine ? enginePermissionChoices(agent) : [])
    .filter((choice) => !supported || supported.includes(choice.value as PermissionTier))
    .map((choice) => ({ value: choice.value, label: choice.name }))
  const nativeChoices = (selectedAdapter?.nativeLaunchModes ?? []).filter(
    (choice) => !choice.disabled
  )

  const formatSafetyLabel = (safety?: PermissionTier, nativeVal?: string): string => {
    if (nativeVal) {
      return nativeChoices.find((c) => c.value === nativeVal)?.name ?? nativeVal
    }
    const tier = safety ?? 'default'
    return safetyChoices.find((c) => c.value === tier)?.label ?? tier
  }

  const effectiveSafetyRaw = effective.nativeLaunchMode ?? effective.safetyMode ?? 'default'
  const effectiveSafetyLabel = formatSafetyLabel(effective.safetyMode, effective.nativeLaunchMode)

  const modelFallbackLabel =
    inheritsAgent
      ? t('prefs.followPluginDefault', {
          plugin: pluginDisplayName,
          value: pluginDefaults?.model ?? t('prefs.cliDefault')
        })
      : t('prefs.cliDefault')

  const inheritedPluginEffort =
    inheritsAgent &&
    pluginDefaults?.effort &&
    isEffortCompatibleWithModel(
      pluginDefaults.effort,
      agent,
      effectiveModelForEffort,
      modelOptionsList,
      selectedAdapter?.effortLevels
    )
      ? pluginDefaults.effort
      : undefined

  const effortFallbackLabel =
    inheritsAgent
      ? t('prefs.followPluginDefault', {
          plugin: pluginDisplayName,
          value: inheritedPluginEffort ?? t('prefs.cliDefault')
        })
      : t('prefs.cliDefault')

  const safetyFallbackLabel =
    inheritsAgent
      ? t('prefs.followPluginDefault', {
          plugin: pluginDisplayName,
          value: formatSafetyLabel(pluginDefaults?.safetyMode, pluginDefaults?.nativeLaunchMode)
        })
      : t('prefs.factory')

  function update(nextValues: RunDefaults) {
    setFailure('')
    setSaved(false)
    const {
      agent: nextAgent,
      model: nextModel,
      effort: nextEffort,
      safetyMode: nextSafetyMode,
      nativeLaunchMode: nextNativeMode
    } = nextValues
    const cleaned: RunDefaults = {
      ...(scope !== 'agent' && nextAgent ? { agent: nextAgent } : {}),
      ...(nextValues.codexNetwork ? { codexNetwork: nextValues.codexNetwork } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextValues.speed ? { speed: nextValues.speed } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextSafetyMode ? { safetyMode: nextSafetyMode } : {}),
      ...(nextNativeMode ? { nativeLaunchMode: nextNativeMode } : {})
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
    onSaved?.()
  }

  return (
    <div className="hb-pref-form">
      {!hideHint && <p>{t('prefs.hint')}</p>}

      {scope !== 'agent' && (
        <Field
          label={t('prefs.agent')}
          hint={`${t('prefs.source')} · ${sourceLabel(effective.agentSource)} · ${agent ?? '—'}`}
        >
          <v-select className="hb-select hb-select--default"
            value={
              scope === 'bot'
                ? (values.agent ?? botContext?.botAgent ?? INHERIT_VALUE)
                : (values.agent ?? INHERIT_VALUE)
            }
            disabled={busy}
            onchange={({ detail: { value: v } }) => {
              if (values.nativeLaunchMode && v !== values.nativeLaunchMode.agent) {
                setModeChangeNotice(true)
              }
              if (scope === 'bot') {
                const targetKind = v === INHERIT_VALUE ? botContext?.botAgent : v
                const preservedSafety = values.nativeLaunchMode ? 'plan' : normalizePermissionTier(values.safetyMode, targetKind)
                const moved = agent && targetKind && agent !== targetKind
                  ? transferModelSettings(readRunConfig(agent, { ...values, nativeLaunchMode: values.nativeLaunchMode?.value }), targetKind, {},
                      data?.modelOptions?.find(item => item.kind === targetKind))
                  : undefined
                const nextAgentVal =
                  v === INHERIT_VALUE || (v === botContext?.botAgent && !stored?.values.agent)
                    ? undefined
                    : v
                update({
                  ...moved,
                  agent: nextAgentVal,
                  safetyMode: preservedSafety
                })
                return
              }
              update(v === INHERIT_VALUE ? {} : { agent: v })
            }}
            options={[
              ...(scope === 'workspace' || !botContext?.botAgent
                ? [
                    {
                      label: scope === 'workspace' ? t('project.autoAgent') : t('prefs.identity'),
                      value: INHERIT_VALUE
                    }
                  ]
                : []),
              ...agents.map((a) => ({
                label: a.displayName,
                value: a.kind,
                disabled: !a.installed
              })),
              ...rejectedOptions
            ]}
          />
        </Field>
      )}

      {scope === 'workspace' && agent && !selectedAdapter?.installed && (
        <Banner variant="warning">{t('project.unavailableAgent', { agent })}</Banner>
      )}
      {(scope !== 'workspace' || selectedAdapter?.installed) && (
        <>
          {(modeChangeNotice ||
            (values.nativeLaunchMode && values.nativeLaunchMode.agent !== agent)) && (
            <p role="status">{t('prefs.noEquivalentMode')}</p>
          )}
          {agent && option && (
            <Field
              label={t('prefs.model')}
              hint={`${t('prefs.source')} · ${sourceLabel(effective.modelSource)} · ${effective.model ?? t('prefs.cliDefault')}${effective.effort ? ` / ${effective.effort}` : ''}`}
            >
              {option.input === 'catalog' ? (
                <v-select className="hb-select hb-select--default"
                  value={model ?? INHERIT_VALUE}
                  disabled={busy}
                  options={[
                    { label: modelFallbackLabel, value: INHERIT_VALUE },
                    ...option.models.map((m) => ({ label: m.name, value: m.name }))
                  ]}
                  onchange={({ detail: { value: v } }) => {
                    const nextModel = v === INHERIT_VALUE ? undefined : v
                    const checkModel =
                      inheritsAgent ? (nextModel ?? pluginDefaults?.model) : nextModel
                    const keepEffort =
                      values.effort &&
                      isEffortCompatibleWithModel(
                        values.effort,
                        agent,
                        checkModel,
                        modelOptionsList,
                        selectedAdapter?.effortLevels
                      )
                        ? values.effort
                        : undefined
                    update({
                      ...values,
                      model: nextModel,
                      speed: availableSpeeds(option, checkModel).includes(values.speed ?? '') ? values.speed : undefined,
                      effort: keepEffort,
                      safetyMode: values.safetyMode,
                      nativeLaunchMode: values.nativeLaunchMode
                    })
                  }}
                />
              ) : (
                <v-input className="hb-input"
                  value={model ?? ''}
                  disabled={busy}
                  placeholder={modelFallbackLabel}
                  maxlength={128}
                  oninput={(e) => {
                    const nextModel = e.detail.value || undefined
                    const checkModel = inheritsAgent ? (nextModel ?? pluginDefaults?.model) : nextModel
                    update({
                      ...values,
                      model: nextModel,
                      speed: availableSpeeds(option, checkModel).includes(values.speed ?? '') ? values.speed : undefined,
                      effort: values.effort,
                      safetyMode: values.safetyMode,
                      nativeLaunchMode: values.nativeLaunchMode
                    })
                  }}
                />
              )}
            </Field>
          )}
          {catalogState.loading && <p role="status">{t('chat.loadingModels')}</p>}
          {catalogState.failed && (
            <Banner
              variant="danger"
              action={<v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={catalogState.reload}>{t('prefs.retry')}</v-button>}
            >
              {t('chat.modelsFailed')}
            </Banner>
          )}
          {option?.input === 'catalog' &&
            !option.models.length &&
            !catalogState.loading &&
            !catalogState.failed && <p>{t('prefs.never')}</p>}
          {speeds.length > 0 && (
            <Field label={t('chat.configCategorySpeed')}>
              <v-select className="hb-select hb-select--default"
                value={values.speed ?? INHERIT_VALUE}
                disabled={busy}
                options={[
                  { label: inheritsAgent ? t('prefs.followPluginDefault', { plugin: pluginDisplayName, value: inheritedSpeed ?? t('prefs.cliDefault') }) : t('prefs.cliDefault'), value: INHERIT_VALUE },
                  ...speeds.map(value => ({ label: value, value }))
                ]}
                onchange={({ detail: { value } }) =>
                  update({ ...values, speed: value === INHERIT_VALUE ? undefined : value })}
              />
            </Field>
          )}
          {effortChoices.length > 0 && (
            <Field
              label={t('prefs.effort')}
              hint={`${t('prefs.source')} · ${sourceLabel(effective.effortSource)} · ${effective.effort ?? t('prefs.cliDefault')}`}
            >
              <v-select className="hb-select hb-select--default"
                value={values.effort ?? INHERIT_VALUE}
                disabled={busy}
                options={[
                  { label: effortFallbackLabel, value: INHERIT_VALUE },
                  ...effortChoices.map((value) => ({ value, label: value }))
                ]}
                onchange={({ detail: { value: v } }) =>
                  update({ ...values, effort: v === INHERIT_VALUE ? undefined : v })}
              />
            </Field>
          )}
          <Field
            label={t('prefs.safety')}
            hint={`${t('prefs.source')} · ${sourceLabel(effective.safetySource)} · ${effectiveSafetyLabel}`}
          >
            <v-select className="hb-select hb-select--default"
              value={
                values.nativeLaunchMode
                  ? `@native:${values.nativeLaunchMode.value}`
                  : (values.safetyMode ?? INHERIT_VALUE)
              }
              disabled={busy}
              options={[
                {
                  label: safetyFallbackLabel,
                  value: INHERIT_VALUE
                },
                ...safetyChoices,
                ...nativeChoices.map((choice) => ({
                  value: `@native:${choice.value}`,
                  label: choice.name
                }))
              ]}
              onchange={({ detail: { value: v } }) => {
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
          {agent === 'codex' && (
            <Field label={zh ? '沙箱网络' : 'Sandbox network'}
              hint={effectiveSafetyRaw !== 'auto' && effectiveSafetyRaw !== 'accept-edits'
                ? (zh ? '仅在 Workspace Write 和 Full Auto 下生效。其他模式沿用自身权限。' : 'Applies only to Workspace Write and Full Auto. Other modes use their own permissions.')
                : effective.codexNetwork === 'localhost'
                  ? (zh ? '仅允许通过 Codex 代理访问 localhost 和 127.0.0.1。工具需支持代理。' : 'Only localhost and 127.0.0.1 via the Codex proxy. Tools must support proxies.')
                  : (zh ? '仅影响新会话的沙箱命令，不改变审批方式。' : 'For sandboxed commands in new sessions. Approval policy stays unchanged.')}>
              <v-select className="hb-select hb-select--default"
                aria-label={zh ? '沙箱网络' : 'Sandbox network'}
                disabled={busy} value={values.codexNetwork ?? INHERIT_VALUE}
                options={[
                  { value: INHERIT_VALUE, label: inheritsAgent
                    ? (zh ? '跟随 Codex 默认设置' : 'Use Codex defaults') : t('prefs.cliDefault') },
                  { value: 'restricted', label: zh ? '禁止网络访问' : 'Block network' },
                  { value: 'localhost', label: zh ? '仅本机（代理）' : 'Localhost only (proxy)' },
                  { value: 'enabled', label: zh ? '允许网络访问' : 'Allow network' }
                ]}
                onchange={({ detail: { value } }) => update({ ...values,
                  codexNetwork: value === 'restricted' || value === 'localhost' || value === 'enabled' ? value : undefined
                })} />
            </Field>
          )}
          {!nativeChoices.length && !supported && !knownEngine && (
            <p>{t('prefs.undeclaredStartupModes')}</p>
          )}
          {effectiveSafetyRaw === 'bypass' && (
            <Banner variant="warning" layout="strip">
              {t('prefs.safetyBypassWarning')}
            </Banner>
          )}
        </>
      )}

      {(conflict || failure || error) && (
        <Banner variant="warning">{conflict ? t('prefs.conflict') : failure || error}</Banner>
      )}
      <div className="hb-pref-actions">
        <v-button className="hb-btn hb-btn--ghost hb-btn--md"
          disabled={busy}
          onClick={() => update(inheritsAgent && values.agent ? { agent: values.agent } : {})}
        >
          {t(inheritsAgent ? 'botModal.followPluginDefaults' : 'prefs.restore')}
        </v-button>
        {saved && <span role="status">{t('common.saved')}</span>}
        {draft && (
          <v-button className="hb-btn hb-btn--secondary hb-btn--md"
            disabled={busy}
            onClick={() => {
              cancel()
              reload()
            }}
          >
            {t(conflict ? 'prefs.retry' : 'common.cancel')}
          </v-button>
        )}
        <v-button className="hb-btn hb-btn--primary hb-btn--md"
          disabled={!draft || busy || conflict}
          onClick={() => void save()}
        >
          {t('common.save')}
        </v-button>
      </div>
    </div>
  )
}
