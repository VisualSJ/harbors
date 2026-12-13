import type { AgentCatalogEntry, AgentKind, BotRecord, SessionRecord } from '@harbor/contracts'
import { useEffect, useState, type FormEvent } from 'react'
import {
  Banner,
  Button,
  Field,
  Input,
  Modal,
  Textarea,
  useI18n
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { AgentPicker } from './AgentPicker.js'
import { pickDefaultCatalogEntry } from './app-shell-helpers.js'

export interface CreateBotModalProps {
  readonly preferred?: string
  readonly open: boolean
  readonly structuredCatalog: readonly AgentCatalogEntry[]
  readonly onClose: () => void
  readonly onCreated: (bot: BotRecord) => void
}

export function CreateBotModal({
  open,
  structuredCatalog, preferred,
  onClose,
  onCreated
}: CreateBotModalProps) {
  const { t } = useI18n()
  const [botNameInput, setBotNameInput] = useState('')
  const [botPurposeInput, setBotPurposeInput] = useState('')
  const [pickedBotAgent, setPickedBotAgent] = useState<AgentKind>()

  const creatingBot = useBotsStore((s) => s.creatingBot)
  const botError = useBotsStore((s) => s.error)
  const createBot = useBotsStore((s) => s.createBot)
  const clearBotError = useBotsStore((s) => s.clearError)

  useEffect(() => {
    if (open) {
      setPickedBotAgent(undefined)
    }
  }, [open])

  const selectedBotAgentEntry = pickDefaultCatalogEntry(structuredCatalog, pickedBotAgent ?? preferred)
  const botAgentKindInput = selectedBotAgentEntry?.kind
  const canCreateBot =
    botNameInput.trim().length > 0 &&
    Boolean(selectedBotAgentEntry?.installed) &&
    !creatingBot

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canCreateBot || !botAgentKindInput) return
    clearBotError()
    const created = await createBot({
      name: botNameInput.trim(),
      purpose: botPurposeInput.trim() || undefined,
      agentKind: botAgentKindInput
    })
    if (created) {
      setBotNameInput('')
      setBotPurposeInput('')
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
      <p className="hb-modal-mode-hint">{t('botModal.hint')}</p>

      <Field label={t('botModal.nameLabel')} htmlFor="hb-bot-name" required>
        <Input
          id="hb-bot-name"
          value={botNameInput}
          onChange={(e) => setBotNameInput(e.target.value)}
          placeholder={t('botModal.namePlaceholder')}
          required
        />
      </Field>

      <Field
        label={t('botModal.purposeLabel')}
        htmlFor="hb-bot-purpose"
        hint={t('botModal.purposeHint')}
      >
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
          label={t('botModal.agentLabel')}
          onSelect={(entry) => setPickedBotAgent(entry.kind)}
        />
      </Field>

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
  readonly botMain?: SessionRecord
  readonly extraChat?: SessionRecord
  readonly error: string | null
  readonly onClose: () => void
  readonly onConfirm: () => Promise<void>
  readonly onInspectSession: (sessionId: string) => void
}

export function RemoveBotModal({
  bot,
  botMain,
  extraChat,
  error,
  onClose,
  onConfirm,
  onInspectSession
}: RemoveBotModalProps) {
  const { t } = useI18n()
  const botNeedsStop =
    botMain?.capabilities?.includes('stop') && !botMain.capabilities.includes('hibernate')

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
          {extraChat || (botNeedsStop && botMain) ? (
            <Button
              onClick={() => {
                onClose()
                onInspectSession((extraChat || botMain)!.sessionId)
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
      ) : botNeedsStop ? (
        <Banner variant="warning">{t('session.botOwner')}</Banner>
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
  readonly onCreated: (botId: string, sessionId: string) => void
}

export function NewBotConversationModal({
  bot,
  error,
  onClose,
  onCreated
}: NewBotConversationModalProps) {
  const { t } = useI18n()
  const [conversationTitle, setConversationTitle] = useState('')
  const [addingConversation, setAddingConversation] = useState(false)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (addingConversation) return
    setAddingConversation(true)
    try {
      const created = await useBotsStore
        .getState()
        .createConversation(bot.botId, conversationTitle.trim())
      if (!created) return
      onCreated(bot.botId, created.sessionId)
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
