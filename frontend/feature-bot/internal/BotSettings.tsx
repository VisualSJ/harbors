import type { BotMemorySnapshot, BotRecord } from '@harbor/contracts'
import { soulSections } from './soulSections.js'
import { useEffect, useRef, useState } from 'react'
import {
  connectForm, Badge,
  Banner,
  Field,
  ScopeIcon,
  ScopeIconPicker,
  useHarborLocale,
  useT
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import type { SettingsPageProps } from '../../plugin-api/index.js'
import {
  buildDirtyMemorySaveParams,
  getBotMemoryActionLabels,
  getBotMemoryConflictMessage,
  getOverriddenInstructionsNotice
} from './bot-settings-helpers.js'

export type BotTab = 'profile' | 'soul'

interface Props {
  readonly section?: 'role' | 'style'
  readonly bot: BotRecord
  readonly initialTab: BotTab
  readonly hidden?: boolean
  readonly status: SettingsPageProps['status']
}

export function BotSettings({ section, bot, initialTab, hidden = false, status }: Props) {
  const t = useT()
  const { locale } = useHarborLocale()
  const tab = initialTab
  const [original, setOriginal] = useState(bot)
  const [name, setName] = useState(bot.name)
  const [purpose, setPurpose] = useState(bot.purpose)
  const [icon, setIcon] = useState<string | null>(bot.icon ?? null)
  const [files, setFiles] = useState<BotMemorySnapshot | null>(null)
  const [soul, setSoul] = useState('')
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const { botId } = bot
  const mountedRef = useRef(true)
  const botIdRef = useRef(botId)
  botIdRef.current = botId
  const saveSeqRef = useRef(0)
  const loadSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const error = useBotsStore((s) => s.error)
  const loading = useBotsStore((s) => s.loadingMemoryByBot[botId])
  const memoryConflict = useBotsStore((s) => s.memoryConflictByBot[botId] ?? null)
  const load = useBotsStore((s) => s.loadMemory)
  const update = useBotsStore((s) => s.updateBot)
  const saveMemory = useBotsStore((s) => s.saveMemory)
  const clearMemoryConflict = useBotsStore((s) => s.clearMemoryConflict)

  const baselineIcon = original.icon ?? null
  const profileChanged =
    name.trim() !== original.name ||
    purpose.trim() !== original.purpose ||
    icon !== baselineIcon
  const profileConflict =
    bot.name !== original.name ||
    bot.purpose !== original.purpose ||
    (bot.icon ?? null) !== baselineIcon
  const part = section && files ? soulSections(files.soulMarkdown)?.[section] : undefined
  const soulChanged = Boolean(files && soul !== files.soulMarkdown)
  const dirty = profileChanged || soulChanged
  const needsFiles = !hidden && tab === 'soul' && !files

  // Keep baseline synchronized when external non-profile fields (e.g. safetyMode in bot-run)
  // or external profile updates arrive while the user has no local profile edits.
  useEffect(() => {
    if (!profileChanged) {
      setOriginal(bot)
      setName(bot.name)
      setPurpose(bot.purpose)
      setIcon(bot.icon ?? null)
    }
  }, [bot, profileChanged])

  useEffect(() => () => {
    clearMemoryConflict(botId)
  }, [botId, clearMemoryConflict])

  useEffect(() => {
    if (!needsFiles) return
    const seq = ++loadSeqRef.current
    const activeBotId = botId
    void load(activeBotId).then((result) => {
      if (!mountedRef.current || seq !== loadSeqRef.current || botIdRef.current !== activeBotId || !result) {
        return
      }
      setFiles(result)
      setSoul(result.soulMarkdown)
    })
  }, [botId, needsFiles, load, revision])

  function refreshProfile() {
    setOriginal(bot)
    setName(bot.name)
    setPurpose(bot.purpose)
    setIcon(bot.icon ?? null)
    setSaved(false)
  }

  function refresh() {
    clearMemoryConflict(botId)
    refreshProfile()
    setFiles(null)
    setRevision((v) => v + 1)
  }

  async function reloadLatestMemory() {
    if (saving) return
    const seq = ++loadSeqRef.current
    const activeBotId = botId
    clearMemoryConflict(activeBotId)
    const latest = await load(activeBotId)
    if (!mountedRef.current || seq !== loadSeqRef.current || botIdRef.current !== activeBotId || !latest) {
      return
    }
    setFiles(latest)
    setSoul(latest.soulMarkdown)
    setSaved(false)
  }

  const nameEmpty = name.trim().length === 0
  const valid =
    !nameEmpty &&
    !saving &&
    !loading &&
    dirty &&
    !(profileChanged && profileConflict) &&
    !memoryConflict

  async function commitSave(forceOverwrite = false) {
    if (saving || loading || !dirty) return
    if (!forceOverwrite && (!valid || memoryConflict)) return
    const seq = ++saveSeqRef.current
    const activeBotId = botId
    setSaving(true)
    setSaved(false)
    let allSucceeded = true
    try {
      if (profileChanged && !profileConflict) {
        const updatedBot = await update({
          botId: activeBotId,
          name: name.trim(),
          purpose: purpose.trim(),
          ...(icon !== baselineIcon ? { icon } : {})
        })
        if (!mountedRef.current || seq !== saveSeqRef.current || botIdRef.current !== activeBotId) {
          return
        }
        if (!updatedBot) {
          allSucceeded = false
          return
        }
        setOriginal(updatedBot)
        setName(updatedBot.name)
        setPurpose(updatedBot.purpose)
        setIcon(updatedBot.icon ?? null)
      }
      if (files && soulChanged) {
        const payload = buildDirtyMemorySaveParams({
          botId: activeBotId,
          baseline: files,
          soul,
          memory: files.memoryMarkdown,
          forceOverwrite,
          overrideHashes: memoryConflict
            ? {
                currentSoulHash: memoryConflict.currentSoulHash,
                currentMemoryHash: memoryConflict.currentMemoryHash
              }
            : undefined
        })
        if (payload) {
          const updatedFiles = await saveMemory(payload)
          if (!mountedRef.current || seq !== saveSeqRef.current || botIdRef.current !== activeBotId) {
            return
          }
          if (!updatedFiles) {
            allSucceeded = false
            return
          }
          setFiles(updatedFiles)
          setSoul(updatedFiles.soulMarkdown)
        }
      }
      if (allSucceeded && mountedRef.current && seq === saveSeqRef.current && botIdRef.current === activeBotId) {
        setSaved(true)
      }
    } finally {
      if (mountedRef.current && seq === saveSeqRef.current && botIdRef.current === activeBotId) {
        setSaving(false)
      }
    }
  }

  useEffect(() => {
    const dirtyTabs: string[] = []
    if (profileChanged) dirtyTabs.push('profile')
    if (soulChanged) dirtyTabs.push('soul')
    status(dirty, saving, dirtyTabs)
  }, [status, dirty, saving, profileChanged, soulChanged])

  const actionLabels = getBotMemoryActionLabels(locale)
  const overriddenNotice = files
    ? getOverriddenInstructionsNotice(locale, files.overriddenInstructionFiles)
    : null

  return (
    <form ref={connectForm}
      className="hb-pref-form"
      hidden={hidden}
      onSubmit={(event) => {
        event.preventDefault()
        void commitSave(false)
      }}
    >
      {tab === 'profile' ? (
        <>
          <Field
            label={t('botModal.nameLabel')}
            htmlFor="bot-profile-name"
            required
            error={nameEmpty ? t('bot.nameRequired') : undefined}
          >
            <div className="hb-scope-name-field">
              <ScopeIconPicker
                kind="bot"
                value={icon}
                seed={name || bot.botId}
                disabled={saving}
                onSelect={(next) => {
                  setSaved(false)
                  setIcon(next)
                }}
                side="bottom"
                align="start"
                tooltip={t('scopeIcon.title')}
                trigger={
                  <v-button className="hb-btn hb-btn--secondary hb-btn--md hb-scope-icon-field-btn"
                    size="md"
                    disabled={saving}
                    aria-label={t('scopeIcon.title')}
                  >
                    <ScopeIcon kind="bot" icon={icon} seed={name || bot.botId} size={17} />
                  </v-button>
                }
              />
              <v-input className="hb-input"
                id="bot-profile-name"
                value={name}
                invalid={nameEmpty}
                required
                disabled={saving}
                oninput={(event) => {
                  setSaved(false)
                  setName(event.detail.value)
                }}
              />
            </div>
          </Field>
          <Field label={t('bot.purpose')} htmlFor="bot-profile-purpose" hint={t('bot.profileHint')}>
            <textarea className="hb-textarea"
              id="bot-profile-purpose"
              rows={3}
              value={purpose}
              disabled={saving}
              onChange={(event) => {
                setSaved(false)
                setPurpose(event.target.value)
              }}
            />
          </Field>
        </>
      ) : !files ? (
        !error && <p role="status">{t('botMemoryModal.loading')}</p>
      ) : (
        <>
          <div className="hb-bot-memory__toolbar">
            <label htmlFor="bot-instructions">SOUL.md</label>
            {files.noteFiles.length > 0 && (
              <Badge variant="neutral">
                {t('botMemoryModal.notesBadge', { count: files.noteFiles.length })}
              </Badge>
            )}
          </div>
          <textarea className="hb-textarea hb-textarea--mono hb-bot-memory__editor"
            key="soul"
            id="bot-instructions"
            rows={13}
            value={part ? part.read(soul) : soul}
            disabled={saving}
            onChange={(event) => {
              setSaved(false)
              setSoul(part ? part.replace(event.target.value) : event.target.value)
            }}
          />
          <p className="hb-modal-mode-hint">{t('botMemoryModal.soulHint')}</p>
          {overriddenNotice && (
            <Banner variant="info" layout="strip">
              {overriddenNotice}
            </Banner>
          )}
        </>
      )}
      {error && <Banner variant="danger">{error}</Banner>}
      {memoryConflict && !saving && (
        <Banner
          variant="warning"
          action={
            <>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={Boolean(loading)} onClick={() => void reloadLatestMemory()}>
                {actionLabels.reloadLatest}
              </v-button>
              <v-button className="hb-btn hb-btn--danger hb-btn--sm"
                size="sm"
                disabled={Boolean(loading)}
                onClick={() => void commitSave(true)}
              >
                {actionLabels.overwriteAnyway}
              </v-button>
            </>
          }
        >
          {getBotMemoryConflictMessage(locale, memoryConflict)}
        </Banner>
      )}
      {profileConflict && !saving && (
        <Banner
          variant="warning"
          action={
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={refreshProfile}>
              {t('bot.useLatest')}
            </v-button>
          }
        >
          {t('bot.profileConflict')}
        </Banner>
      )}
      <div className="hb-pref-actions">
        {saved && !dirty && <span role="status">{t('common.saved')}</span>}
        <v-button className="hb-btn hb-btn--ghost hb-btn--md" type="button" disabled={Boolean(loading) || saving} onClick={refresh}>
          {dirty ? t('common.cancel') : t('common.refresh')}
        </v-button>
        <v-button className="hb-btn hb-btn--primary hb-btn--md" type="submit" disabled={!valid}>
          {t(saving ? 'common.saving' : 'common.save')}
        </v-button>
      </div>
    </form>
  )
}
