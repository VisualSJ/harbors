import { useModelCatalog } from '../../state-settings/index.js'
import {
  enginePermissionChoices,
  isEffortCompatibleWithModel,
  isPermissionTier,
  resolveAvailableEffortLevels,
  resolveDefaults,
  type AgentModelOptions,
  type AgentCatalogEntry,
  type AgentKind,
  type BotRecord,
  type DefaultsRow,
  type PermissionTier,
  type SessionRecord
} from '@harbor/contracts'
import { useEffect, useState, type FormEvent } from 'react'
import {
  Banner,
  Button,
  Field,
  Input,
  Modal,
  ScopeIcon,
  ScopeIconPicker,
  Select,
  Textarea,
  useI18n,
  type ScopeIconKey
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { AgentPicker, pickDefaultCatalogEntry } from '../../agent-ui/index.js'

export interface CreateBotModalProps {
  models?: readonly AgentModelOptions[]
  defaultsRows?: readonly DefaultsRow[]
  host?: string
  hostField?: import('react').ReactNode
  readonly preferred?: string
  readonly open: boolean
  readonly structuredCatalog: readonly AgentCatalogEntry[]
  readonly onClose: () => void
  readonly onCreated: (bot: BotRecord) => void
}

export function CreateBotModal({
  models,
  defaultsRows,
  host,
  hostField,
  open,
  structuredCatalog,
  preferred,
  onClose,
  onCreated
}: CreateBotModalProps) {
  const { t } = useI18n()
  const [customizing, setCustomizing] = useState(false)
  const [model, setModel] = useState('')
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
      setCustomizing(false)
      setModel('')
      setEffort('')
      setSafetySelection('@inherit')
      setBotIcon(null)
      setPickedBotAgent(undefined)
    }
  }, [open, host])

  const selectedBotAgentEntry = pickDefaultCatalogEntry(structuredCatalog, pickedBotAgent ?? preferred)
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
  const inheritSummaryText = `${pluginDefaults.model ?? t('prefs.cliDefault')} · ${pluginDefaults.effort ?? t('prefs.cliDefault')} · ${pluginSafetyLabel}`

  const effectiveModel = model.trim() || pluginDefaults.model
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

  const canCreateBot =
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
    const created = await createBot({
      host,
      name: botNameInput.trim(),
      purpose: botPurposeInput.trim() || undefined,
      icon: botIcon,
      agentKind: botAgentKindInput,
      ...(customModel ? { model: customModel } : {}),
      ...(customEffort ? { effort: customEffort } : {}),
      ...(customSafety ? { safetyMode: customSafety } : {}),
      ...(selectedNative
        ? { nativeLaunchMode: { agent: botAgentKindInput, value: selectedNative.value } }
        : {})
    })
    if (created) {
      setBotNameInput('')
      setBotPurposeInput('')
      setBotIcon(null)
      setCustomizing(false)
      setModel('')
      setEffort('')
      setSafetySelection('@inherit')
      onCreated(created)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('botModal.title')}
      size="md"
      onSubmit={(e) => void handleSubmit(e)}
      footer={
        <>
          <Button variant="ghost" disabled={creatingBot} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" type="submit" disabled={!canCreateBot}>
            {creatingBot ? t('botModal.creating') : t('botModal.title')}
          </Button>
        </>
      }
    >
      {hostField}
      <p className="hb-modal-mode-hint">{t('botModal.hint')}</p>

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
              <Button
                variant="secondary"
                size="md"
                className="hb-scope-icon-field-btn"
                aria-label={t('scopeIcon.title')}
              >
                <ScopeIcon kind="bot" icon={botIcon} seed={botNameInput || 'bot'} size={17} />
              </Button>
            }
          />
          <Input
            id="hb-bot-name"
            value={botNameInput}
            onChange={(e) => setBotNameInput(e.target.value)}
            placeholder={t('botModal.namePlaceholder')}
            required
          />
        </div>
      </Field>

      <Field label={t('botModal.purposeLabel')} htmlFor="hb-bot-purpose" hint={t('botModal.purposeHint')}>
        <Textarea
          id="hb-bot-purpose"
          autoResize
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
            setSafetySelection('@inherit')
          }}
        />
      </Field>

      <div className="hb-bot-inherit-box">
        <span className="hb-bot-inherit-box__summary">
          {t('botModal.inheritSummary', {
            plugin: pluginDisplayName,
            summary: inheritSummaryText
          })}
        </span>
        {!customizing ? (
          <Button size="sm" variant="ghost" onClick={() => setCustomizing(true)}>
            {t('botModal.customizeDefaults')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setCustomizing(false)
              setModel('')
              setEffort('')
              setSafetySelection('@inherit')
            }}
          >
            {t('botModal.followPluginDefaults')}
          </Button>
        )}
      </div>

      {customizing ? (
        <div className="hb-bot-inherit-overrides">
          {loading && <span role="status">{t('chat.loadingModels')}</span>}
          {failed && (
            <p>
              {t('chat.modelsFailed')}{' '}
              <button type="button" onClick={reload}>
                {t('prefs.retry')}
              </button>
            </p>
          )}
          {options && (
            <Field label={t('botModal.modelLabel')}>
              {options.input === 'catalog' ? (
                <Select
                  ariaLabel={t('botModal.modelLabel')}
                  value={model || '__default'}
                  onValueChange={(v) => {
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
                <Input
                  aria-label={t('botModal.modelLabel')}
                  value={model}
                  placeholder={t('prefs.followPluginDefault', {
                    plugin: pluginDisplayName,
                    value: pluginDefaults.model ?? t('prefs.cliDefault')
                  })}
                  onChange={(e) => setModel(e.target.value)}
                />
              )}
            </Field>
          )}

          {availableEffortLevels.length > 0 && (
            <Field label={t('botModal.effortLabel')}>
              <Select
                ariaLabel={t('botModal.effortLabel')}
                value={effort || '__default'}
                onValueChange={(v) => setEffort(v === '__default' ? '' : v)}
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
              <Select
                ariaLabel={t('botModal.safetyLabel')}
                value={safetySelection}
                onValueChange={setSafetySelection}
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

      {selectedBotAgentEntry && !selectedBotAgentEntry.installed ? (
        <Banner
          variant="warning"
          title={t('agentModal.notInstalledTitle', {
            name: selectedBotAgentEntry.displayName
          })}
        >
          {selectedBotAgentEntry.installHint ?? selectedBotAgentEntry.defaultCommand}
        </Banner>
      ) : null}

      {botError ? <Banner variant="danger">{botError}</Banner> : null}
    </Modal>
  )
}

export interface RemoveBotModalProps {
  readonly bot: BotRecord | null
  readonly extraChat?: SessionRecord
  readonly error: string | null
  readonly onClose: () => void
  readonly onConfirm: () => Promise<void>
  readonly onInspectSession: (sessionId: string) => void
}

export function RemoveBotModal({
  bot,
  extraChat,
  error,
  onClose,
  onConfirm,
  onInspectSession
}: RemoveBotModalProps) {
  const { t } = useI18n()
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
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {extraChat ? (
            <Button
              onClick={() => {
                onClose()
                onInspectSession(extraChat.sessionId)
              }}
            >
              {t('session.details')}
            </Button>
          ) : (
            <Button variant="danger" onClick={() => void onConfirm()}>
              {t('common.remove')}
            </Button>
          )}
        </>
      }
    >
      {extraChat ? (
        <Banner variant="warning">{t('bot.archiveOthers')}</Banner>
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
        <Button type="submit" variant="primary" disabled={addingConversation}>
          {t('bot.newChat')}
        </Button>
      }
    >
      <Field label={t('session.title')} htmlFor="bot-conversation">
        <Input
          id="bot-conversation"
          value={conversationTitle}
          maxLength={120}
          placeholder={t('bot.newChat')}
          onChange={(e) => setConversationTitle(e.target.value)}
        />
      </Field>
      {error && <Banner variant="danger">{error}</Banner>}
    </Modal>
  )
}
