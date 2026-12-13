import type { BotMemorySnapshot, BotRecord } from '@harbor/contracts'
import { useEffect, useState } from 'react'
import {
  Badge, Banner, Button, Field, Input, Modal, SegmentedControl, Textarea, useHarborLocale, useT
} from '../../design-system/index.js'
import { useBotsStore } from '../../state-bots/index.js'
import {
  buildDirtyMemorySaveParams,
  getBotMemoryActionLabels,
  getBotMemoryConflictMessage,
  getOverriddenInstructionsNotice
} from './bot-settings-helpers.js'

export type BotTab = 'profile' | 'soul' | 'memory'
interface Props {
  readonly bot: BotRecord
  readonly initialTab: BotTab
  readonly onClose: () => void
}

export function BotSettings({ bot, initialTab, onClose }: Props) {
  const t = useT()
  const { locale } = useHarborLocale()
  const [tab, setTab] = useState(initialTab)
  const [original, setOriginal] = useState(bot)
  const [name, setName] = useState(bot.name)
  const [purpose, setPurpose] = useState(bot.purpose)
  const [files, setFiles] = useState<BotMemorySnapshot | null>(null)
  const [memory, setMemory] = useState('')
  const [soul, setSoul] = useState('')
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [discard, setDiscard] = useState(false)
  const { botId } = bot
  const error = useBotsStore(s => s.error)
  const loading = useBotsStore(s => s.loadingMemoryByBot[botId])
  const memoryConflict = useBotsStore(s => s.memoryConflictByBot[botId] ?? null)
  const load = useBotsStore(s => s.loadMemory)
  const update = useBotsStore(s => s.updateBot)
  const saveMemory = useBotsStore(s => s.saveMemory)
  const clearMemoryConflict = useBotsStore(s => s.clearMemoryConflict)
  const profileChanged = name.trim() !== original.name || purpose.trim() !== original.purpose
  const profileConflict = bot.name !== original.name || bot.purpose !== original.purpose
  const soulChanged = !!files && soul !== files.soulMarkdown
  const memoryChanged = !!files && memory !== files.memoryMarkdown
  const dirty = profileChanged || soulChanged || memoryChanged
  const needsFiles = tab !== 'profile' && !files

  useEffect(() => () => { clearMemoryConflict(botId) }, [botId, clearMemoryConflict])

  useEffect(() => {
    if (!needsFiles) return
    let current = true
    void load(botId).then(result => {
      if (!current || !result) return
      setFiles(result)
      setMemory(result.memoryMarkdown)
      setSoul(result.soulMarkdown)
    })
    return () => { current = false }
  }, [botId, needsFiles, load, revision])

  function refresh() {
    clearMemoryConflict(botId)
    setOriginal(bot)
    setName(bot.name)
    setPurpose(bot.purpose)
    setFiles(null)
    setRevision(v => v + 1)
  }

  async function reloadLatestMemory() {
    if (saving) return
    clearMemoryConflict(botId)
    const latest = await load(botId)
    if (!latest) return
    setFiles(latest)
    setSoul(latest.soulMarkdown)
    setMemory(latest.memoryMarkdown)
  }

  const valid =
    !!name.trim() &&
    !saving &&
    !loading &&
    dirty &&
    !(profileChanged && profileConflict) &&
    !memoryConflict

  async function commitSave(forceOverwrite = false) {
    if (saving || loading || !dirty) return
    if (!forceOverwrite && (!valid || memoryConflict)) return
    setSaving(true)
    try {
      if (profileChanged && !profileConflict) {
        const saved = await update({ botId, name: name.trim(), purpose: purpose.trim() })
        if (!saved) return
        setOriginal(saved)
        setName(saved.name)
        setPurpose(saved.purpose)
      }
      if (files) {
        const payload = buildDirtyMemorySaveParams({
          botId,
          baseline: files,
          soul,
          memory,
          forceOverwrite,
          overrideHashes: memoryConflict
            ? {
                currentSoulHash: memoryConflict.currentSoulHash,
                currentMemoryHash: memoryConflict.currentMemoryHash
              }
            : undefined
        })
        if (payload) {
          const saved = await saveMemory(payload)
          if (!saved) return
          setFiles(saved)
          setSoul(saved.soulMarkdown)
          setMemory(saved.memoryMarkdown)
        }
      }
      onClose()
    } finally { setSaving(false) }
  }

  function close() {
    if (saving) return
    if (dirty) setDiscard(true)
    else onClose()
  }

  const editingSoul = tab === 'soul'
  const actionLabels = getBotMemoryActionLabels(locale)
  const overriddenNotice = files
    ? getOverriddenInstructionsNotice(locale, files.overriddenInstructionFiles)
    : null

  return (
    <Modal open size="lg" title={t('bot.settingsTitle', { name: bot.name })} onClose={close}
      subtitle={bot.homePath} closeOnBackdrop={!dirty}
      onSubmit={event => { event.preventDefault(); if (!discard) void commitSave(false) }}
      footer={discard ? <>
        <Button onClick={() => setDiscard(false)}>{t('bot.keepEditing')}</Button>
        <Button variant="danger" onClick={onClose}>{t('bot.discard')}</Button>
      </> : <>
        <Button variant="ghost" disabled={!!loading || saving || dirty} onClick={refresh}>{t('common.refresh')}</Button>
        <Button disabled={saving} onClick={close}>{t('common.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={!valid}>{t(saving ? 'common.saving' : 'common.save')}</Button>
      </>}>
      <SegmentedControl<BotTab> fullWidth ariaLabel={t('bot.settings')} value={tab} onChange={setTab}
        options={[
          { value: 'profile', label: t('bot.profile') },
          { value: 'soul', label: t('bot.persona') },
          { value: 'memory', label: t('bot.memoryButton') }
        ]} />
      {tab === 'profile' ? <>
        <Field label={t('botModal.nameLabel')} htmlFor="bot-profile-name" required>
          <Input id="bot-profile-name" value={name} required disabled={saving}
            onChange={event => setName(event.target.value)} />
        </Field>
        <Field label={t('bot.purpose')} htmlFor="bot-profile-purpose" hint={t('bot.profileHint')}>
          <Textarea id="bot-profile-purpose" rows={3} value={purpose} disabled={saving}
            onChange={event => setPurpose(event.target.value)} />
        </Field>
        <Field label={t('botModal.agentLabel')} hint={t('bot.agentHint')}>
          <Badge variant="neutral">{bot.agentKind}</Badge>
        </Field>
      </> : !files ? (
        !error && <p role="status">{t('botMemoryModal.loading')}</p>
      ) : <>
        <div className="hb-bot-memory__toolbar">
          <label htmlFor="bot-instructions">{editingSoul ? 'SOUL.md' : 'MEMORY.md'}</label>
          {files.noteFiles.length > 0 &&
            <Badge variant="neutral">{t('botMemoryModal.notesBadge', { count: files.noteFiles.length })}</Badge>}
        </div>
        <Textarea key={tab} id="bot-instructions" monospace rows={13} className="hb-bot-memory__editor"
          value={editingSoul ? soul : memory} disabled={saving}
          onChange={event => (editingSoul ? setSoul : setMemory)(event.target.value)} />
        <p className="hb-modal-mode-hint">{t(editingSoul ? 'botMemoryModal.soulHint' : 'botMemoryModal.memoryHint')}</p>
        {overriddenNotice && (
          <Banner variant="info" layout="strip">{overriddenNotice}</Banner>
        )}
      </>}
      {error && <Banner variant="danger">{error}</Banner>}
      {memoryConflict && !saving && (
        <Banner
          variant="warning"
          action={
            <>
              <Button size="sm" disabled={!!loading} onClick={() => void reloadLatestMemory()}>
                {actionLabels.reloadLatest}
              </Button>
              <Button size="sm" variant="danger" disabled={!!loading} onClick={() => void commitSave(true)}>
                {actionLabels.overwriteAnyway}
              </Button>
            </>
          }
        >
          {getBotMemoryConflictMessage(locale, memoryConflict)}
        </Banner>
      )}
      {profileConflict && !saving && <Banner variant="warning" action={
        <Button size="sm" onClick={() => { setName(bot.name); setPurpose(bot.purpose); setOriginal(bot) }}>
          {t('bot.useLatest')}
        </Button>
      }>{t('bot.profileConflict')}</Banner>}
      {discard && <Banner variant="warning">{t('bot.confirmDiscard')}</Banner>}
    </Modal>
  )
}
