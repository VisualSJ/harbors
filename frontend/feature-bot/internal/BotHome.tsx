import { resolveDefaults, resourceHost, type BotRecord } from '@harbor/contracts'
import { useCallback, useContext, useEffect, useState } from 'react'
import {
  Banner, BookOpenIcon, Button, ChatIcon, ChevronRightIcon, Modal, PlusIcon,
  ScopeIcon, SettingsIcon, useOverlayHistory, useT
} from '../../design-system/index.js'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import type { ShellBotEmptyStateContext } from '../../plugin-api/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { BotRunPage } from './BotRunPage.js'
import { BotSettings } from './BotSettings.js'
import { MemoryPage } from './MemoryPage.js'

type Editor = NonNullable<ShellBotEmptyStateContext['initialEditor']>
const headings = {
  profile: 'bot.profile', soul: 'bot.wayOfWorking', memory: 'bot.memoryButton', run: 'bot.newDefaults'
} as const

function BotEditor({ bot, editor, close, hostLabel }: {
  bot: BotRecord
  editor: Editor
  close: () => void
  hostLabel?: string
}) {
  const t = useT()
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const status = useCallback((changed: boolean, pending: boolean) => {
    setDirty(changed)
    setBusy(pending)
    if (!changed) setConfirm(false)
  }, [])
  function requestClose() {
    if (busy) return false
    if (dirty) {
      setConfirm(true)
      return false
    }
    close()
    return true
  }
  useOverlayHistory(true, requestClose)
  useEffect(() => {
    if (!dirty && !busy) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, busy])
  const props = { target: bot.botId, status, close: requestClose }
  return (
    <Modal open title={t(headings[editor])} subtitle={[bot.name, hostLabel].filter(Boolean).join(' · ')}
      size={editor === 'profile' ? 'md' : 'lg'} onClose={requestClose} closeOnBackdrop={!dirty}
      footer={confirm ? <>
        <span>{t('prefs.confirmDiscard')}</span>
        <Button onClick={() => setConfirm(false)}>{t('prefs.keepEditing')}</Button>
        <Button variant="danger" disabled={busy} onClick={close}>{t('prefs.discard')}</Button>
      </> : undefined}>
      <div className="hb-bot-home__editor">
        {editor === 'run' ? <BotRunPage {...props} />
          : editor === 'memory' ? <MemoryPage {...props} />
          : <BotSettings bot={bot} initialTab={editor} status={status} />}
      </div>
    </Modal>
  )
}

export function BotHome({
  bot, hostLabel, hostOffline, canCreate, canEdit, onNewChat, onResume, initialEditor, onEditorOpened
}: ShellBotEmptyStateContext & { bot: BotRecord }) {
  const t = useT()
  const [editor, setEditor] = useState<Editor>()
  const { botId } = bot
  const editable = Boolean(canEdit && !hostOffline)
  const snapshot = useBotsStore(s => s.memoryByBot[botId])
  const loading = useBotsStore(s => s.loadingMemoryByBot[botId])
  const load = useBotsStore(s => s.loadMemory)
  const error = useBotsStore(s => s.error)
  const local = useContext(DefaultsContext)
  const host = resourceHost(botId)
  const remote = useDefaults(editable ? host : '', host)
  const data = (host ? remote : local)?.data
  const defaults = resolveDefaults(data?.rows ?? [], {
    botId, botAgent: bot.agentKind, modelOptions: data?.modelOptions
  })
  const emptyInstructions = !editable ? t('prefs.offline')
    : loading || !snapshot ? t('botMemoryModal.loading') : t('botMemoryModal.soulHint')
  const summary = [defaults.agent, defaults.model, defaults.effort, defaults.nativeLaunchMode ?? defaults.safetyMode]
    .filter(Boolean).join(' · ')

  useEffect(() => {
    if (!editable) {
      setEditor(undefined)
      return
    }
    if (initialEditor) {
      setEditor(initialEditor)
      onEditorOpened?.()
    }
  }, [editable, initialEditor, onEditorOpened])
  useEffect(() => {
    if (editable && initialEditor !== 'soul' && editor !== 'soul') void load(botId)
    // The SOUL editor loads the authoritative snapshot itself.
  }, [botId, editable, load])

  return (
    <div className="hb-bot-home">
      <article>
        <header>
          <span className="hb-bot-home__icon">
            <ScopeIcon kind="bot" icon={bot.icon} seed={bot.name || botId} size={28} />
          </span>
          <div>
            <h2>{bot.name}</h2>
            <p>{bot.purpose || bot.agentKind}</p>
          </div>
          <Button size="sm" variant="ghost" disabled={!editable} onClick={() => setEditor('profile')}>
            {t('bot.editProfile')}
          </Button>
        </header>
        <div className="hb-bot-home__actions">
          <Button size="sm" variant="primary" disabled={!canCreate} onClick={onNewChat}>
            <PlusIcon size={16} aria-hidden />{t('bot.newChat')}
          </Button>
          {onResume && <Button size="sm" disabled={hostOffline} onClick={onResume}>
            <ChatIcon size={16} aria-hidden />{t('session.resumeRecent')}
          </Button>}
        </div>
        <section>
          <div className="hb-bot-home__heading">
            <h3>{t('bot.wayOfWorking')}</h3>
            <Button size="sm" variant="ghost" disabled={!editable || loading} onClick={() => setEditor('soul')}>
              {t('bot.editWay')}
            </Button>
          </div>
          {snapshot?.soulMarkdown.trim()
            ? <MarkdownContent content={snapshot.soulMarkdown} loadImages={false} />
            : editable && !snapshot && error
              ? <Banner variant="danger" layout="strip">
                  {error} <Button size="sm" variant="ghost" onClick={() => void load(botId)}>{t('common.refresh')}</Button>
                </Banner>
              : <p>{emptyInstructions}</p>}
        </section>
        <Button className="hb-bot-home__row" variant="ghost" disabled={!editable} onClick={() => setEditor('run')}>
          <SettingsIcon size={17} aria-hidden /><strong>{t('bot.newDefaults')}</strong>
          <span>{summary}</span><ChevronRightIcon size={16} aria-hidden />
        </Button>
        <Button className="hb-bot-home__row" variant="ghost" disabled={!editable} onClick={() => setEditor('memory')}>
          <BookOpenIcon size={17} aria-hidden /><strong>{t('bot.memoryButton')}</strong>
          <span>{snapshot && t('bot.noteCount', { count: snapshot.noteFiles.length })}</span>
          <ChevronRightIcon size={16} aria-hidden />
        </Button>
      </article>
      {editor && editable && <BotEditor bot={bot} editor={editor} hostLabel={hostLabel} close={() => setEditor(undefined)} />}
    </div>
  )
}
