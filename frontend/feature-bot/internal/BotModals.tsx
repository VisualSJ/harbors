import { BotSubpage } from './BotSubpage.js'
import { useModelCatalog } from '../../state-settings/index.js'
import {
  enginePermissionChoices,
  isEffortCompatibleWithModel,
  isPermissionTier,
  availableSpeeds, resolveAvailableEffortLevels,
  resolveDefaults,
  type AgentModelOptions,
  type AgentCatalogEntry,
  type AgentKind,
  type BotRecord,
  type DefaultsRow,
  type PermissionTier,
  type SessionRecord
} from '@harbor/contracts'
import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  resizeTextarea, Banner,
  Field,
  Modal,
  ScopeIcon,
  ScopeIconPicker,
  useI18n,
  type ScopeIconKey
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { AgentInstallerContext, AgentPicker, pickDefaultCatalogEntry } from '../../agent-ui/index.js'

export interface CreateBotModalProps {
  unavailable?: boolean
  models?: readonly AgentModelOptions[]
  defaultsRows?: readonly DefaultsRow[]
  hostName?: string
  host?: string
  hostField?: import('react').ReactNode
  readonly preferred?: string
  readonly open: boolean
  readonly structuredCatalog: readonly AgentCatalogEntry[]
  readonly onClose: () => void
  readonly onCreated: (bot: BotRecord) => void
}

export function CreateBotModal({
  unavailable,
  models,
  defaultsRows,
  host,
  hostName,
  hostField,
  open,
  structuredCatalog,
  preferred,
  onClose,
  onCreated
}: CreateBotModalProps) {
  const { t, locale } = useI18n()
  const zh = locale === 'zh'
  const Installer = useContext(AgentInstallerContext)
  const [managing, setManaging] = useState(false)
  const [customizing, setCustomizing] = useState(false)
  const [model, setModel] = useState('')
  const [speed, setSpeed] = useState('')
  const [effort, setEffort] = useState('')
  const [safetySelection, setSafetySelection] = useState('@inherit')
  const [botNameInput, setBotNameInput] = useState('')
  const [botPurposeInput, setBotPurposeInput] = useState('')
  const [botIcon, setBotIcon] = useState<ScopeIconKey | null>(null)
  const [pickedBotAgent, setPickedBotAgent] = useState<AgentKind>()

  const creatingBot = useBotsStore((s) => s.creatingBot)
  const botError = useBotsStore((s) => s.error)
  const createBot = useBotsStore((s) => s.createBot)
  const clearBotError = useBotsStore((s) => s.clearError)

  useEffect(() => {
    if (open) {
      setManaging(false)
      setCustomizing(false)
      setModel('')
      setEffort('')
      setSpeed('')
      setSafetySelection('@inherit')
      setBotIcon(null)
      setPickedBotAgent(undefined)
    }
  }, [open, host])

  const selectedBotAgentEntry = pickDefaultCatalogEntry(structuredCatalog,
    pickedBotAgent ?? structuredCatalog.find(entry => entry.kind === preferred && entry.installed)?.kind)
  const botAgentKindInput = selectedBotAgentEntry?.kind ?? preferred ?? 'codex'
  const baseModelOption = models?.find((m) => m.kind === botAgentKindInput)
  const { option: loadedOptions, loading, failed, reload } = useModelCatalog(
    host ?? '',
    open && customizing ? baseModelOption : undefined
  )
  const options: AgentModelOptions | undefined =
    loadedOptions ??
    baseModelOption ??
    (botAgentKindInput === 'claude'
      ? {
          kind: 'claude',
          input: 'text',
          models: [],
          effortLevels: selectedBotAgentEntry?.effortLevels?.length
            ? [...selectedBotAgentEntry.effortLevels]
            : ['low', 'medium', 'high', 'xhigh', 'max']
        }
      : selectedBotAgentEntry?.effortLevels?.length
        ? {
            kind: botAgentKindInput,
            input: 'text',
            models: [],
            effortLevels: [...selectedBotAgentEntry.effortLevels]
          }
        : undefined)

  const modelOptionsList = options ? [options] : undefined
  const pluginDefaults = resolveDefaults(defaultsRows ?? [], {
    selected: botAgentKindInput,
    modelOptions: modelOptionsList
  })
  const pluginDisplayName = selectedBotAgentEntry?.displayName ?? botAgentKindInput
  const supportedModes = selectedBotAgentEntry?.supportedSafetyModes
  const knownTierEngine =
    botAgentKindInput === 'codex' ||
    botAgentKindInput === 'claude' ||
    botAgentKindInput === 'antigravity'
  const safetyChoices = (
    supportedModes || knownTierEngine ? enginePermissionChoices(botAgentKindInput) : []
  )
    .filter((c) => !supportedModes || supportedModes.includes(c.value as PermissionTier))
    .map((c) => ({ value: c.value, label: c.name }))
  const nativeChoices = (selectedBotAgentEntry?.nativeLaunchModes ?? []).filter((c) => !c.disabled)

  const pluginSafetyLabel = pluginDefaults.nativeLaunchMode
    ? (nativeChoices.find((c) => c.value === pluginDefaults.nativeLaunchMode)?.name ??
        pluginDefaults.nativeLaunchMode)
    : (safetyChoices.find((c) => c.value === (pluginDefaults.safetyMode ?? 'default'))?.label ??
        pluginDefaults.safetyMode ??
        t('prefs.factory'))
  const inherited = [
    [t('prefs.model'), pluginDefaults.model ?? t('prefs.cliDefault')],
    [t('prefs.effort'), pluginDefaults.effort ?? t('prefs.cliDefault')],
    ...(pluginDefaults.speed ? [[zh ? '速度' : 'Speed', pluginDefaults.speed]] : []),
    [zh ? '执行权限' : 'Permissions', pluginSafetyLabel]
  ] as const

  const effectiveModel = model.trim() || pluginDefaults.model
  const speeds = availableSpeeds(options, effectiveModel)
  const availableEffortLevels = resolveAvailableEffortLevels(
    options,
    effectiveModel,
    selectedBotAgentEntry?.effortLevels
  )
  const inheritedEffortValue =
    pluginDefaults.effort &&
    isEffortCompatibleWithModel(
      pluginDefaults.effort,
      botAgentKindInput,
      effectiveModel,
      modelOptionsList,
      selectedBotAgentEntry?.effortLevels
    )
      ? pluginDefaults.effort
      : t('prefs.cliDefault')

  const createdRef = useRef(onCreated)
  createdRef.current = onCreated
  const seqRef = useRef(0)
  useEffect(() => () => { seqRef.current++ }, [host, open])
  const canCreateBot = !unavailable && !!selectedBotAgentEntry?.installed &&
    botNameInput.trim().length > 0 && !creatingBot

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canCreateBot || !botAgentKindInput) return
    clearBotError()
    const customModel = customizing ? model.trim() || undefined : undefined
    const customEffort = customizing ? effort.trim() || undefined : undefined
    const customSafety =
      customizing && isPermissionTier(safetySelection) ? safetySelection : undefined
    const selectedNative = customizing
      ? nativeChoices.find((c) => `@native:${c.value}` === safetySelection)
      : undefined
    const seq = ++seqRef.current
    const created = await createBot({
      host,
      name: botNameInput.trim(),
      purpose: botPurposeInput.trim() || undefined,
      icon: botIcon,
      agentKind: botAgentKindInput,
      ...(customModel ? { model: customModel } : {}),
      ...(customizing && speeds.includes(speed) ? { speed } : {}),
      ...(customEffort ? { effort: customEffort } : {}),
      ...(customSafety ? { safetyMode: customSafety } : {}),
      ...(selectedNative
        ? { nativeLaunchMode: { agent: botAgentKindInput, value: selectedNative.value } }
        : {})
    })
    if (created && seqRef.current === seq) {
      setBotNameInput('')
      setBotPurposeInput('')
      setBotIcon(null)
      setCustomizing(false)
      setModel('')
      setEffort('')
      setSpeed('')
      setSafetySelection('@inherit')
      createdRef.current(created)
    }
  }

  if (!open) return null
  return (
    <BotSubpage back={t('hub.backToStart')} title={t('botModal.title')} close={onClose}
      busy={creatingBot} dirty={Boolean(botNameInput || botPurposeInput || botIcon || pickedBotAgent || customizing)}>
      <form className="hb-create-bot" onSubmit={handleSubmit}>
      {unavailable && <Banner variant="info">{t('botModal.hostUnavailable')}</Banner>}
      <fieldset className="hb-bot-home__editor hb-pref-form" disabled={creatingBot}>
      {hostField}


      <Field label={t('botModal.nameLabel')} htmlFor="hb-bot-name" required>
        <div className="hb-scope-name-field">
          <ScopeIconPicker
            kind="bot"
            value={botIcon}
            seed={botNameInput || 'bot'}
            onSelect={setBotIcon}
            side="bottom"
            align="start"
            tooltip={t('scopeIcon.title')}
            trigger={
              <v-button className="hb-btn hb-btn--secondary hb-btn--md hb-scope-icon-field-btn"
                size="md"
                aria-label={t('scopeIcon.title')}
              >
                <ScopeIcon kind="bot" icon={botIcon} seed={botNameInput || 'bot'} size={17} />
              </v-button>
            }
          />
          <v-input className="hb-input"
            id="hb-bot-name"
            value={botNameInput}
            oninput={(e) => setBotNameInput(e.detail.value)}
            placeholder={t('botModal.namePlaceholder')}
            required
          />
        </div>
      </Field>

      <Field label={t('botModal.purposeLabel')} htmlFor="hb-bot-purpose" hint={t('botModal.purposeHint')}>
        <textarea className="hb-textarea" ref={resizeTextarea}
          id="hb-bot-purpose"
          rows={2}
          value={botPurposeInput}
          onChange={(e) => setBotPurposeInput(e.target.value)}
          placeholder={t('botModal.purposePlaceholder')}
        />
      </Field>

      <Field label={t('botModal.agentLabel')} required>
        <AgentPicker
          catalog={structuredCatalog}
          selected={selectedBotAgentEntry}
          host={host}
          label={t('botModal.agentLabel')}
          onSelect={(entry) => {
            setPickedBotAgent(entry.kind)
            setModel('')
            setEffort('')
            setSpeed('')
            setSafetySelection('@inherit')
          }}
        />
      </Field>

      {!selectedBotAgentEntry?.installed && <div className="hb-bot-agent-link">
        <span role="status">
          {zh ? '请选择已就绪的 Agent，或先完成安装与配置。' : 'Choose a ready agent or finish setup first.'}
        </span>
      </div>}
      {selectedBotAgentEntry?.installed && <div className="hb-bot-inherit-box">
        <strong className="hb-bot-inherit-box__summary">
          {customizing ? (zh ? '自定义运行配置' : 'Custom settings') : t('botModal.inheritSummary', { plugin: pluginDisplayName })}
        </strong>
        {!customizing ? (
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setCustomizing(true)}>
            {t('botModal.customizeDefaults')}
          </v-button>
        ) : (
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
            size="sm"
            onClick={() => {
              setCustomizing(false)
              setModel('')
              setEffort('')
              setSpeed('')
              setSafetySelection('@inherit')
            }}
          >
            {t('botModal.followPluginDefaults')}
          </v-button>
        )}
        {!customizing && <dl>{inherited.map(([label, value]) =>
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
      </div>}

      {customizing && selectedBotAgentEntry?.installed ? (
        <div className="hb-bot-inherit-overrides">
          {loading && <span role="status">{t('chat.loadingModels')}</span>}
          {failed && (
            <p>
              {t('chat.modelsFailed')}{' '}
              <v-button type="button" onClick={reload}>
                {t('prefs.retry')}
              </v-button>
            </p>
          )}
          {options && (
            <Field label={t('botModal.modelLabel')}>
              {options.input === 'catalog' ? (
                <v-select className="hb-select hb-select--default"
                  aria-label={t('botModal.modelLabel')}
                  value={model || '__default'}
                  onchange={({ detail: { value: v } }) => {
                    const nextModel = v === '__default' ? '' : v
                    setModel(nextModel)
                    if (
                      effort &&
                      !isEffortCompatibleWithModel(
                        effort,
                        botAgentKindInput,
                        nextModel || pluginDefaults.model,
                        modelOptionsList,
                        selectedBotAgentEntry?.effortLevels
                      )
                    ) {
                      setEffort('')
                    }
                  }}
                  options={[
                    {
                      value: '__default',
                      label: t('prefs.followPluginDefault', {
                        plugin: pluginDisplayName,
                        value: pluginDefaults.model ?? t('prefs.cliDefault')
                      })
                    },
                    ...options.models.map((m) => ({ value: m.name, label: m.name }))
                  ]}
                />
              ) : (
                <v-input className="hb-input"
                  aria-label={t('botModal.modelLabel')}
                  value={model}
                  placeholder={t('prefs.followPluginDefault', {
                    plugin: pluginDisplayName,
                    value: pluginDefaults.model ?? t('prefs.cliDefault')
                  })}
                  oninput={(e) => setModel(e.detail.value)}
                />
              )}
            </Field>
          )}

          {speeds.length > 0 && (
            <Field label={t('chat.configCategorySpeed')}>
              <v-select className="hb-select hb-select--default"
                value={speeds.includes(speed) ? speed : '__default'}
                onchange={({ detail: { value } }) => setSpeed(value === '__default' ? '' : value)}
                options={[
                  { value: '__default', label: t('prefs.followPluginDefault', { plugin: pluginDisplayName, value: pluginDefaults.speed ?? t('prefs.cliDefault') }) },
                  ...speeds.map(value => ({ value, label: value }))
                ]} />
            </Field>
          )}
          {availableEffortLevels.length > 0 && (
            <Field label={t('botModal.effortLabel')}>
              <v-select className="hb-select hb-select--default"
                aria-label={t('botModal.effortLabel')}
                value={effort || '__default'}
                onchange={({ detail: { value: v } }) => setEffort(v === '__default' ? '' : v)}
                options={[
                  {
                    value: '__default',
                    label: t('prefs.followPluginDefault', {
                      plugin: pluginDisplayName,
                      value: inheritedEffortValue
                    })
                  },
                  ...availableEffortLevels.map((lvl) => ({ value: lvl, label: lvl }))
                ]}
              />
            </Field>
          )}

          {(safetyChoices.length > 0 || nativeChoices.length > 0) && (
            <Field label={t('botModal.safetyLabel')}>
              <v-select className="hb-select hb-select--default"
                aria-label={t('botModal.safetyLabel')}
                value={safetySelection}
                onchange={event => setSafetySelection(event.detail.value)}
                options={[
                  {
                    value: '@inherit',
                    label: t('prefs.followPluginDefault', {
                      plugin: pluginDisplayName,
                      value: pluginSafetyLabel
                    })
                  },
                  ...safetyChoices,
                  ...nativeChoices.map((choice) => ({
                    value: `@native:${choice.value}`,
                    label: choice.name
                  }))
                ]}
              />
            </Field>
          )}

          {(safetySelection === 'bypass' ||
            (safetySelection === '@inherit' && pluginDefaults.safetyMode === 'bypass')) && (
            <Banner variant="warning" layout="strip">
              {t('prefs.safetyBypassWarning')}
            </Banner>
          )}
        </div>
      ) : null}

      {botError ? <Banner variant="danger">{botError}</Banner> : null}
      <div className="hb-pref-actions">
        <v-button type="button" className="hb-btn hb-btn--ghost hb-btn--sm" size="sm"
          disabled={unavailable || !Installer} onClick={() => setManaging(true)}>
          {zh ? '安装 Agent' : 'Install agent'}
        </v-button>
        <v-button className="hb-btn hb-btn--primary hb-btn--md" type="submit" disabled={!canCreateBot}>
          {creatingBot ? t('botModal.creating') : t('botModal.title')}
        </v-button>
      </div>
      </fieldset>
      </form>
      {managing && !unavailable && Installer && <Installer key={host || ''} host={host || ''} hostName={hostName}
        missingCli={selectedBotAgentEntry && !selectedBotAgentEntry.installed ? selectedBotAgentEntry : undefined}
        onClose={() => setManaging(false)}
        onInstalled={entry => {
          if (entry.supportsStructured && entry.kind !== selectedBotAgentEntry?.kind) {
            setPickedBotAgent(entry.kind)
            setModel('')
            setEffort('')
            setSpeed('')
            setSafetySelection('@inherit')
          }
          setManaging(false)
        }} />}
    </BotSubpage>
  )
}

export interface RemoveBotModalProps {
  readonly bot: BotRecord | null
  readonly conversations: readonly SessionRecord[]
  readonly writable: boolean
  readonly busy: boolean
  readonly onArchive: (ids: readonly string[]) => Promise<readonly string[] | undefined>
  readonly error: string | null
  readonly onClose: () => void
  readonly onConfirm: () => Promise<void>
  readonly onInspectSession: (sessionId: string) => void
}

export function RemoveBotModal({
  bot,
  conversations, writable, busy, onArchive,
  error,
  onClose,
  onConfirm,
  onInspectSession
}: RemoveBotModalProps) {
  const { t } = useI18n()
  const [failed, setFailed] = useState<readonly string[]>([])
  const eligible = conversations.filter(row => writable && row.capabilities?.includes('archive'))
  const attention = conversations.filter(row => !writable || !row.capabilities?.includes('archive') || failed.includes(row.sessionId))
  const reason = (row: SessionRecord) => {
    if (!writable) return t('bot.archiveUnavailable')
    if (row.pendingApprovalCount || row.execution?.pendingApprovalCount || row.status === 'waiting_approval') return t('bot.archiveApproval')
    if (row.status === 'running' || row.status === 'waiting_input') return t('bot.archiveRunning')
    if (row.execution?.pendingWork) return t('bot.archiveDelegation')
    return t(failed.includes(row.sessionId) ? 'bot.archiveFailed' : 'bot.archiveBlocked')
  }
  const archive = async () => {
    if (busy || !eligible.length) return
    setFailed([])
    const failures = await onArchive(eligible.map(row => row.sessionId))
    if (failures) setFailed(failures)
  }
  return (
    <Modal
      open={bot !== null}
      onClose={onClose}
      title={t('removeBotModal.title')}
      subtitle={bot?.name}
      surface="security"
      size="sm"
      footer={
        <>
          <v-button className="hb-btn hb-btn--ghost hb-btn--md" onClick={onClose}>
            {t('common.cancel')}
          </v-button>
          {conversations.length ? (
            eligible.length > 0 && <v-button key="archive" className="hb-btn hb-btn--primary hb-btn--md"
              disabled={busy} onClick={() => void archive()}>
              {t('session.archiveAllCount', { count: eligible.length })}
            </v-button>
          ) : (
            <v-button key="remove" className="hb-btn hb-btn--danger hb-btn--md"
              disabled={busy || !writable} onClick={() => void onConfirm()}>
              {t('common.remove')}
            </v-button>
          )}
        </>
      }
    >
      {conversations.length ? (
        <>
          <Banner variant="warning">{t('bot.archiveOthers', { count: conversations.length })}</Banner>
          {attention.length > 0 && <ul className="hb-bot-archive-list">
            {attention.map(row => (
              <li key={row.sessionId}>
                <span>{row.title || row.sessionId} · {reason(row)}</span>
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm" onClick={() => {
                  onClose()
                  onInspectSession(row.sessionId)
                }}>{t('session.details')}</v-button>
              </li>
            ))}
          </ul>}
        </>
      ) : bot && !writable ? (
        <Banner variant="warning">{t('bot.archiveUnavailable')}</Banner>
      ) : bot ? (
        <p className="hb-confirm-copy">{t('removeBotModal.copy', { name: bot.name })}</p>
      ) : null}
      {error ? <Banner variant="danger">{error}</Banner> : null}
    </Modal>
  )
}

export interface NewBotConversationModalProps {
  readonly bot: BotRecord
  readonly error: string | null
  readonly onClose: () => void
  readonly onCreated: (botId: string, sessionId: string, session: SessionRecord) => void
}

export function NewBotConversationModal({ bot, error, onClose, onCreated }: NewBotConversationModalProps) {
  const { t } = useI18n()
  const [conversationTitle, setConversationTitle] = useState('')
  const [addingConversation, setAddingConversation] = useState(false)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (addingConversation) return
    setAddingConversation(true)
    try {
      const created = await useBotsStore.getState().createConversation(bot.botId, conversationTitle.trim())
      if (!created) return
      onCreated(bot.botId, created.sessionId, created)
    } finally {
      setAddingConversation(false)
    }
  }

  return (
    <Modal
      open
      size="sm"
      title={t('bot.newChat')}
      subtitle={bot.name}
      onClose={() => {
        if (!addingConversation) onClose()
      }}
      onSubmit={(e) => void handleSubmit(e)}
      footer={
        <v-button className="hb-btn hb-btn--primary hb-btn--md" type="submit" disabled={addingConversation}>
          {t('bot.newChat')}
        </v-button>
      }
    >
      <Field label={t('session.title')} htmlFor="bot-conversation">
        <v-input className="hb-input"
          id="bot-conversation"
          value={conversationTitle}
          maxlength={120}
          placeholder={t('bot.newChat')}
          oninput={(e) => setConversationTitle(e.detail.value)}
        />
      </Field>
      {error && <Banner variant="danger">{error}</Banner>}
    </Modal>
  )
}
