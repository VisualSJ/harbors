import type { BotId, BotMemorySnapshot } from '@harbor/contracts'
import { t, type HarborLocale } from '../../design-system/index.js'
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
  return t('botMemory.conflictMessage', { files }, locale)
}

export function getBotMemoryActionLabels(locale: HarborLocale): {
  readonly reloadLatest: string
  readonly overwriteAnyway: string
} {
  return {
    reloadLatest: t('botMemory.reloadLatest', undefined, locale),
    overwriteAnyway: t('botMemory.overwriteAnyway', undefined, locale)
  }
}

export function getOverriddenInstructionsNotice(
  locale: HarborLocale,
  overriddenInstructionFiles: readonly string[]
): string | null {
  if (overriddenInstructionFiles.length === 0) return null
  const list = overriddenInstructionFiles.join(' / ')
  return t('botMemory.overriddenNotice', { files: list }, locale)
}
