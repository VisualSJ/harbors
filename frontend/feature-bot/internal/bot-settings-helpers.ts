import type { BotId, BotMemorySnapshot } from '@harbor/contracts'
import type { HarborLocale } from '../../design-system/index.js'
import type { BotMemoryConflictState, UpdateBotMemoryParams } from '../../state-bots/index.js'

export interface DirtyMemoryDraft {
  readonly botId: BotId
  readonly baseline: BotMemorySnapshot
  readonly soul: string
  readonly memory: string
  readonly forceOverwrite?: boolean
  readonly overrideHashes?: {
    readonly currentSoulHash?: string
    readonly currentMemoryHash?: string
  }
}

export function buildDirtyMemorySaveParams(draft: DirtyMemoryDraft): UpdateBotMemoryParams | null {
  const soulChanged = draft.soul !== draft.baseline.soulMarkdown
  const memoryChanged = draft.memory !== draft.baseline.memoryMarkdown
  if (!soulChanged && !memoryChanged) return null

  const expectedSoulHash = soulChanged
    ? draft.forceOverwrite
      ? draft.overrideHashes?.currentSoulHash
      : draft.baseline.soulHash || undefined
    : undefined

  const expectedMemoryHash = memoryChanged
    ? draft.forceOverwrite
      ? draft.overrideHashes?.currentMemoryHash
      : draft.baseline.memoryHash || undefined
    : undefined

  return {
    botId: draft.botId,
    ...(soulChanged ? { soulMarkdown: draft.soul } : {}),
    ...(memoryChanged ? { memoryMarkdown: draft.memory } : {}),
    ...(expectedSoulHash ? { expectedSoulHash } : {}),
    ...(expectedMemoryHash ? { expectedMemoryHash } : {})
  }
}

export function formatConflictFiles(fields: readonly ('soul' | 'memory')[]): string {
  const names: string[] = []
  if (fields.includes('soul')) names.push('SOUL.md')
  if (fields.includes('memory')) names.push('MEMORY.md')
  return names.length > 0 ? names.join(' / ') : 'SOUL.md / MEMORY.md'
}

export function getBotMemoryConflictMessage(
  locale: HarborLocale,
  conflict: BotMemoryConflictState
): string {
  const files = formatConflictFiles(conflict.conflictedFields)
  return locale === 'zh'
    ? `磁盘上的 ${files} 已被 Bot 或其他会话更新。为避免静默覆盖最新记忆，请先载入最新内容，或明确确认仍以当前编辑覆盖。`
    : `${files} on disk was updated by the Bot or another session. Reload the latest content to avoid losing changes, or explicitly confirm overwriting it.`
}

export function getBotMemoryActionLabels(locale: HarborLocale): {
  readonly reloadLatest: string
  readonly overwriteAnyway: string
} {
  return locale === 'zh'
    ? { reloadLatest: '载入最新内容', overwriteAnyway: '仍覆盖保存' }
    : { reloadLatest: 'Reload latest', overwriteAnyway: 'Overwrite anyway' }
}

export function getOverriddenInstructionsNotice(
  locale: HarborLocale,
  overriddenInstructionFiles: readonly string[]
): string | null {
  if (overriddenInstructionFiles.length === 0) return null
  const list = overriddenInstructionFiles.join(' / ')
  return locale === 'zh'
    ? `检测到 ${list} 存在手动定制内容，Harbors 已跳过自动覆盖以保留你的修改。`
    : `Manual customizations detected in ${list}; Harbors skips auto-overwriting those files to preserve your edits.`
}
