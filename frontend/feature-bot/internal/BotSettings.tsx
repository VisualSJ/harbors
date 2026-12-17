import type { BotMemorySnapshot, BotRecord } from '@harbor/contracts'
import { useEffect, useState } from 'react'
import {
  Badge, Banner, Button, Field, Input, Select, Textarea, useHarborLocale, useT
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
  readonly status: (dirty: boolean, busy: boolean) => void
}

export function BotSettings({ bot, initialTab, status }: Props) {
  const t = useT()
  const { locale } = useHarborLocale()
  const tab = initialTab
  const [original, setOriginal] = useState(bot)
  const [name, setName] = useState(bot.name)
  const [purpose, setPurpose] = useState(bot.purpose)
  const [safetyMode, setSafetyMode] = useState(bot.safetyMode ?? 'compat')
  const [workerSafetyMode, setWorkerSafetyMode] = useState(bot.workerSafetyMode ?? 'inherit')
  const [policyError, setPolicyError] = useState(false)
  const zh = locale === 'zh'
  const modes = [
    { value: 'default', label: zh ? '按 Agent 权限询问' : 'Ask per agent permissions' },
    { value: 'auto', label: zh ? '自动执行安全操作' : 'Auto-approve safe actions' }
  ]
  const [files, setFiles] = useState<BotMemorySnapshot | null>(null)
  const [memory, setMemory] = useState('')
  const [soul, setSoul] = useState('')
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const { botId } = bot
  const error = useBotsStore(s => s.error)
  const loading = useBotsStore(s => s.loadingMemoryByBot[botId])
  const memoryConflict = useBotsStore(s => s.memoryConflictByBot[botId] ?? null)
  const load = useBotsStore(s => s.loadMemory)
  const update = useBotsStore(s => s.updateBot)
  const saveMemory = useBotsStore(s => s.saveMemory)
  const clearMemoryConflict = useBotsStore(s => s.clearMemoryConflict)
  const profileChanged = name.trim() !== original.name || purpose.trim() !== original.purpose ||
    safetyMode !== (original.safetyMode ?? 'compat') || workerSafetyMode !== (original.workerSafetyMode ?? 'inherit')
  const profileConflict = bot.name !== original.name || bot.purpose !== original.purpose ||
    bot.safetyMode !== original.safetyMode || bot.workerSafetyMode !== original.workerSafetyMode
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

  function refreshProfile() {
    setOriginal(bot)
    setPolicyError(false)
    setName(bot.name)
    setPurpose(bot.purpose)
    setSafetyMode(bot.safetyMode ?? 'compat')
    setWorkerSafetyMode(bot.workerSafetyMode ?? 'inherit')
  }

  function refresh() {
    clearMemoryConflict(botId)
    refreshProfile()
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
        const saved = await update({
          botId, name: name.trim(), purpose: purpose.trim(),
          ...(safetyMode !== (original.safetyMode ?? 'compat') && { safetyMode }),
          ...(workerSafetyMode !== (original.workerSafetyMode ?? 'inherit') && { workerSafetyMode })
        })
        if (!saved) return
        if ((saved.safetyMode ?? 'compat') !== safetyMode || (saved.workerSafetyMode ?? 'inherit') !== workerSafetyMode) {
          setPolicyError(true)
          return
        }
        setPolicyError(false)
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
    } finally { setSaving(false) }
  }

  useEffect(() => { status(dirty, saving) }, [status, dirty, saving])

  const editingSoul = tab === 'soul'
  const actionLabels = getBotMemoryActionLabels(locale)
  const overriddenNotice = files
    ? getOverriddenInstructionsNotice(locale, files.overriddenInstructionFiles)
    : null

  return (
    <form className="hb-pref-form" onSubmit={event => { event.preventDefault(); void commitSave(false) }}>
      {tab === 'profile' ? <>
        <Field label={t('botModal.nameLabel')} htmlFor="bot-profile-name" required>
          <Input id="bot-profile-name" value={name} required disabled={saving}
            onChange={event => setName(event.target.value)} />
        </Field>
        <Field label={t('bot.purpose')} htmlFor="bot-profile-purpose" hint={t('bot.profileHint')}>
          <Textarea id="bot-profile-purpose" rows={3} value={purpose} disabled={saving}
            onChange={event => setPurpose(event.target.value)} />
        </Field>
        <Field label={zh ? 'Bot 执行权限' : 'Bot permissions'}
          hint={zh ? '兼容模式沿用原有行为。Antigravity 自动执行安全操作，其他 Agent 使用原生设置。Codex 请保留兼容模式。' : 'Compatibility uses Auto for Antigravity and native defaults elsewhere. Keep Compatibility for Codex.'}>
          <Select disabled={saving} value={safetyMode} onValueChange={v => setSafetyMode(v as typeof safetyMode)}
            options={[{ value: 'compat', label: zh ? '兼容模式' : 'Compatibility' }, ...modes]} />
        </Field>
        <Field label={zh ? 'Worker 执行权限' : 'Worker permissions'}
          hint={zh ? '下一轮生效。指定模式需要 Agent 支持，否则会暂停执行并提示。自动模式仍可能请求审批。' : 'Applies next turn. Unsupported explicit modes block execution. Auto may still ask.'}>
          <Select disabled={saving} value={workerSafetyMode} onValueChange={v => setWorkerSafetyMode(v as typeof workerSafetyMode)}
            options={[{ value: 'inherit', label: zh ? '跟随 Bot' : 'Follow Bot' }, ...modes]} />
        </Field>
        {policyError && <Banner variant="danger">{zh ? '主机未保存权限，请更新主机后重试。' : 'Permissions were not saved. Update the host and retry.'}</Banner>}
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
        <Button size="sm" onClick={refreshProfile}>
          {t('bot.useLatest')}
        </Button>
      }>{t('bot.profileConflict')}</Banner>}
      <div className="hb-pref-actions">
        <Button type="button" variant="ghost" disabled={!!loading || saving} onClick={refresh}>
          {dirty ? t('common.cancel') : t('common.refresh')}
        </Button>
        <Button type="submit" variant="primary" disabled={!valid}>{t(saving ? 'common.saving' : 'common.save')}</Button>
      </div>
    </form>
  )
}
