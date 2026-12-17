import type { BotMemorySnapshot } from '@harbor/contracts'
import { describe, expect, it } from 'vitest'
import {
  buildDirtyMemorySaveParams,
  getBotMemoryActionLabels,
  getBotMemoryConflictMessage,
  getOverriddenInstructionsNotice
} from '../../../../frontend/feature-bot/internal/bot-settings-helpers.js'

const baseline: BotMemorySnapshot = {
  botId: 'bot_1',
  soulMarkdown: '# Soul v1',
  memoryMarkdown: '# Memory v1',
  soulHash: 'sha_soul_1',
  memoryHash: 'sha_mem_1',
  overriddenInstructionFiles: [],
  noteFiles: ['notes.md']
}

describe('bot-settings helpers', () => {
  it('builds dirty-field-only payloads with matching expected hashes', () => {
    // No changes -> null (no request sent)
    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: baseline.soulMarkdown,
        memory: baseline.memoryMarkdown
      })
    ).toBeNull()

    // Only Soul modified -> sends only soulMarkdown + expectedSoulHash
    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: '# Soul v2',
        memory: baseline.memoryMarkdown
      })
    ).toEqual({
      botId: 'bot_1',
      soulMarkdown: '# Soul v2',
      expectedSoulHash: 'sha_soul_1'
    })

    // Only Memory modified -> sends only memoryMarkdown + expectedMemoryHash
    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: baseline.soulMarkdown,
        memory: '# Memory v2'
      })
    ).toEqual({
      botId: 'bot_1',
      memoryMarkdown: '# Memory v2',
      expectedMemoryHash: 'sha_mem_1'
    })

    // Both modified -> sends both dirty fields and both expected hashes
    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: '# Soul v2',
        memory: '# Memory v2'
      })
    ).toEqual({
      botId: 'bot_1',
      soulMarkdown: '# Soul v2',
      memoryMarkdown: '# Memory v2',
      expectedSoulHash: 'sha_soul_1',
      expectedMemoryHash: 'sha_mem_1'
    })
  })

  it('supports explicit force overwrite after CAS conflict using latest server hashes or omitting hashes', () => {
    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: baseline.soulMarkdown,
        memory: '# Memory overwrite',
        forceOverwrite: true,
        overrideHashes: { currentMemoryHash: 'sha_mem_disk' }
      })
    ).toEqual({
      botId: 'bot_1',
      memoryMarkdown: '# Memory overwrite',
      expectedMemoryHash: 'sha_mem_disk'
    })

    expect(
      buildDirtyMemorySaveParams({
        botId: baseline.botId,
        baseline,
        soul: '# Soul overwrite',
        memory: baseline.memoryMarkdown,
        forceOverwrite: true
      })
    ).toEqual({
      botId: 'bot_1',
      soulMarkdown: '# Soul overwrite'
    })
  })

  it('formats conflict guidance and manual override notices in both zh and en', () => {
    const conflict = {
      botId: 'bot_1',
      message: 'Bot memory changed on disk (memory)',
      conflictedFields: ['memory'] as const
    }
    expect(getBotMemoryConflictMessage('zh', conflict)).toContain('MEMORY.md')
    expect(getBotMemoryConflictMessage('en', conflict)).toContain('MEMORY.md')
    expect(getBotMemoryActionLabels('zh').reloadLatest).toBeTruthy()
    expect(getBotMemoryActionLabels('en').overwriteAnyway).toBeTruthy()

    expect(getOverriddenInstructionsNotice('zh', [])).toBeNull()
    expect(getOverriddenInstructionsNotice('en', [])).toBeNull()
    expect(getOverriddenInstructionsNotice('zh', ['AGENTS.md', 'GEMINI.md'])).toContain(
      'AGENTS.md / GEMINI.md'
    )
    expect(getOverriddenInstructionsNotice('en', ['CLAUDE.md'])).toContain('CLAUDE.md')
  })
})
