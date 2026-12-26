import { resolveDefaults, resourceHost, type BotRecord } from '@harbor/contracts'
import { useCallback, useContext, useEffect, useState } from 'react'
import {
  acquireUnloadProtection,
  Banner, BookOpenIcon, ChevronRightIcon, Modal,
  ScopeIcon, SettingsIcon, useOverlayHistory, useT
} from '../../design-system/index.js'
import { MarkdownContent } from '../../markdown-renderer/index.js'
import type { ShellBotEmptyStateContext } from '../../plugin-api/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import { DefaultsContext, useDefaults } from '../../state-settings/index.js'
import { soulSections } from './soulSections.js'
import { BotRunPage } from './BotRunPage.js'
import { BotSettings } from './BotSettings.js'
import { MemoryPage } from './MemoryPage.js'

type Editor = NonNullable<ShellBotEmptyStateContext['initialEditor']> | 'role' | 'style'
const headings = {
  profile: 'bot.profile', soul: 'bot.fullSoul', role: 'bot.role', style: 'bot.wayOfWorking', memory: 'bot.memoryButton', run: 'bot.newDefaults'
} as const

function BotEditor({ bot, editor, close, hostLabel, offline }: {
  offline: boolean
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
    const release = acquireUnloadProtection()
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      window.removeEventListener('beforeunload', warn)
      release()
    }
  }, [dirty, busy])
  const props = { target: bot.botId, status, close: requestClose }
  return (
    <Modal open title={t(headings[editor])} subtitle={[bot.name, hostLabel].filter(Boolean).join(' · ')}
      size={editor === 'profile' ? 'md' : 'lg'} onClose={requestClose} closeOnBackdrop={!dirty}
      footer={confirm ? <>
        <span>{t('prefs.confirmDiscard')}</span>
        <v-button className="hb-btn hb-btn--secondary hb-btn--md" onClick={() => setConfirm(false)}>{t('prefs.keepEditing')}</v-button>
        <v-button className="hb-btn hb-btn--danger hb-btn--md" disabled={busy} onClick={close}>{t('prefs.discard')}</v-button>
      </> : undefined}>
      {offline && <Banner variant="info" layout="strip">{t('nodes.hostOfflineReadonly')}</Banner>}
      <fieldset disabled={offline} className="hb-bot-home__editor">
        {editor === 'run' ? <BotRunPage {...props} />
          : editor === 'memory' ? <MemoryPage {...props} />
          : <BotSettings bot={bot} initialTab={editor === 'profile' ? 'profile' : 'soul'}
              section={editor === 'role' || editor === 'style' ? editor : undefined} status={status} />}
      </fieldset>
    </Modal>
  )
}

export function BotHome({
  bot, hostLabel, hostOffline, canEdit, initialEditor, onEditorOpened
}: ShellBotEmptyStateContext & { bot: BotRecord }) {
  const t = useT()
  const [editor, setEditor] = useState<Editor>()
  const { botId } = bot
  const editable = Boolean(canEdit && !hostOffline)
  const snapshot = useBotsStore(s => s.memoryByBot[botId])
  const sections = snapshot && soulSections(snapshot.soulMarkdown)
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
    if (!editable) return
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
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={!editable} onClick={() => setEditor('profile')}>
            {t('bot.editProfile')}
          </v-button>
        </header>
        {sections ? (['role', 'style'] as const).map(key => (
          <section key={key}>
            <div className="hb-bot-home__heading">
              <h3>{t(headings[key])}</h3>
              <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={!editable || loading}
                aria-label={t('bot.editSection', { name: t(headings[key]) })} onClick={() => setEditor(key)}>
                {t('bot.editWay')}
              </v-button>
            </div>
            <MarkdownContent content={sections[key].body} loadImages={false} />
            {key === 'style' && <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={!editable || loading}
              onClick={() => setEditor('soul')}>{t('bot.fullSoul')}</v-button>}
          </section>
        )) : <section>
          <div className="hb-bot-home__heading">
            <h3>SOUL.md</h3>
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={!editable || loading} onClick={() => setEditor('soul')}>
              {t('bot.editWay')}
            </v-button>
          </div>
          {snapshot?.soulMarkdown.trim()
            ? <MarkdownContent content={snapshot.soulMarkdown} loadImages={false} />
            : editable && !snapshot && error
              ? <Banner variant="danger" layout="strip">
                  {error} <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => void load(botId)}>{t('common.refresh')}</v-button>
                </Banner>
              : <p>{emptyInstructions}</p>}
        </section>}
        <v-button className="hb-btn hb-btn--ghost hb-btn--md hb-bot-home__row" disabled={!editable} onClick={() => setEditor('run')}>
          <SettingsIcon size={17} aria-hidden /><strong>{t('bot.newDefaults')}</strong>
          <span>{summary}</span><ChevronRightIcon size={16} aria-hidden />
        </v-button>
        <v-button className="hb-btn hb-btn--ghost hb-btn--md hb-bot-home__row" disabled={!editable} onClick={() => setEditor('memory')}>
          <BookOpenIcon size={17} aria-hidden /><strong>{t('bot.memoryButton')}</strong>
          <span>{snapshot && t('bot.noteCount', { count: snapshot.noteFiles.length })}</span>
          <ChevronRightIcon size={16} aria-hidden />
        </v-button>
      </article>
      {editor && <BotEditor offline={!editable} bot={bot} editor={editor} hostLabel={hostLabel} close={() => setEditor(undefined)} />}
    </div>
  )
}
