import {
  normalizePermissionTier,
  type BotMemorySnapshot,
  type BotRecord,
  type PermissionTier
} from '@harbor/contracts'
import { useEffect, useState } from 'react'
import {
  Badge, Banner, Button, ConfirmDialog, Field, Input, ScopeIcon, ScopeIconPicker, Select, Textarea, useHarborLocale, useT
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

type BotSafetyChoice = 'inherit' | PermissionTier

function toUiBotSafety(bot: Pick<BotRecord, 'safetyMode' | 'agentKind'>): BotSafetyChoice {
  if (!bot.safetyMode) return 'inherit'
  return normalizePermissionTier(bot.safetyMode, bot.agentKind) ?? 'inherit'
}

export function BotSettings({ bot, initialTab, status }: Props) {
  const t = useT()
  const { locale } = useHarborLocale()
  const tab = initialTab
  const [original, setOriginal] = useState(bot)
  const [name, setName] = useState(bot.name)
  const [purpose, setPurpose] = useState(bot.purpose)
  const [icon, setIcon] = useState<string | null>(bot.icon ?? null)
  const [safetyMode, setSafetyMode] = useState<BotSafetyChoice>(() => toUiBotSafety(bot))
  const [confirmBypass, setConfirmBypass] = useState(false)
  const [bypassConfirmed, setBypassConfirmed] = useState(false)
  const [policyError, setPolicyError] = useState(false)
  const zh = locale === 'zh'
  const modes: readonly { value: BotSafetyChoice; label: string; description?: string }[] = [
    { value: 'inherit', label: t('prefs.inherit') },
    { value: 'plan', label: t('bot.safetyTierPlan'), description: t('chat.configModePlanDesc') },
    { value: 'default', label: t('bot.safetyTierDefault'), description: t('chat.configModeDefaultDesc') },
    { value: 'accept-edits', label: t('bot.safetyTierAcceptEdits'), description: t('chat.configModeAcceptEditsDesc') },
    { value: 'auto', label: t('bot.safetyTierAuto'), description: t('chat.configModeAutoDesc') },
    { value: 'bypass', label: t('bot.safetyTierBypass'), description: t('chat.configModeBypassDesc') }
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
  const baselineSafety = toUiBotSafety(original)
  const baselineIcon = original.icon ?? null
  const profileChanged = name.trim() !== original.name || purpose.trim() !== original.purpose ||
    icon !== baselineIcon || safetyMode !== baselineSafety
  const profileConflict = bot.name !== original.name || bot.purpose !== original.purpose ||
    (bot.icon ?? null) !== baselineIcon || bot.safetyMode !== original.safetyMode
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
    setIcon(bot.icon ?? null)
    setSafetyMode(toUiBotSafety(bot))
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
          ...(icon !== baselineIcon ? { icon } : {}),
          ...(safetyMode !== baselineSafety && {
            safetyMode,
            ...(safetyMode === 'bypass' && bypassConfirmed ? { confirmDangerousBypass: true } : {})
          })
        })
        if (!saved) return
        if (toUiBotSafety(saved) !== safetyMode) {
          setPolicyError(true)
          return
        }
        setBypassConfirmed(false)
        setPolicyError(false)
        setOriginal(saved)
        setName(saved.name)
        setPurpose(saved.purpose)
        setIcon(saved.icon ?? null)
        setSafetyMode(toUiBotSafety(saved))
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
          <div className="hb-scope-name-field">
            <ScopeIconPicker
              kind="bot"
              value={icon}
              seed={name || bot.botId}
              disabled={saving}
              onSelect={setIcon}
              side="bottom"
              align="start"
              tooltip={t('scopeIcon.title')}
              trigger={
                <Button
                  variant="secondary"
                  size="md"
                  disabled={saving}
                  className="hb-scope-icon-field-btn"
                  aria-label={t('scopeIcon.title')}
                >
                  <ScopeIcon kind="bot" icon={icon} seed={name || bot.botId} size={17} />
                </Button>
              }
            />
            <Input id="bot-profile-name" value={name} required disabled={saving}
              onChange={event => setName(event.target.value)} />
          </div>
        </Field>
        <Field label={t('bot.purpose')} htmlFor="bot-profile-purpose" hint={t('bot.profileHint')}>
          <Textarea id="bot-profile-purpose" rows={3} value={purpose} disabled={saving}
            onChange={event => setPurpose(event.target.value)} />
        </Field>
        <Field label={t('bot.safetyLabel')} hint={t('bot.safetyHint')}>
          <Select
            disabled={saving}
            value={safetyMode}
            onValueChange={v => {
              const next = v as BotSafetyChoice
              if (next === 'bypass' && safetyMode !== 'bypass') {
                setConfirmBypass(true)
                return
              }
              setBypassConfirmed(false)
              setSafetyMode(next)
            }}
            options={modes}
          />
        </Field>
        {safetyMode === 'bypass' && (
          <Banner variant="warning" layout="strip">{t('prefs.safetyBypassWarning')}</Banner>
        )}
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
      {confirmBypass && (
        <ConfirmDialog
          title={t('safety.bypassConfirmTitle')}
          confirmLabel={t('safety.bypassConfirmAction')}
          onClose={() => setConfirmBypass(false)}
          onConfirm={() => {
            setConfirmBypass(false)
            setBypassConfirmed(true)
            setSafetyMode('bypass')
          }}
        >
          <p className="hb-confirm-copy">{t('safety.bypassConfirmDesc')}</p>
        </ConfirmDialog>
      )}
    </form>
  )
}
