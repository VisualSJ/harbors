import { describe, expect, it } from 'vitest'
import { buildLayeredInstructionFiles } from '../../../../core/bot/internal/instruction-builder.js'

describe('instruction-builder checkbox filtering and budget protection', () => {
  it('filters unchecked candidates before line/char truncation so they never consume budget', () => {
    const pendingLines = Array.from(
      { length: 200 },
      (_, idx) => `- [ ] Pending noise line ${idx} <!-- ev:sess_noise#${idx} -->`
    )
    const activeLines = [
      '## Active Rules',
      '- [x] Always verify with pnpm check <!-- ev:sess_ok#12 -->',
      '- Plain legacy rule <!-- ev:sess_ok#15 -->',
      '```md',
      '- [ ] Fenced checkbox example',
      '```'
    ]
    const memoryMarkdown = [...pendingLines, ...activeLines].join('\n')

    const docs = buildLayeredInstructionFiles({
      botId: 'bot_1',
      name: 'OpsBot',
      purpose: 'Coordinate operations',
      soulMarkdown: '# OpsBot',
      memoryMarkdown,
      memoryMaxLines: 10,
      memoryMaxChars: 500
    })

    expect(docs['AGENTS.md']).toContain('- [x] Always verify with pnpm check')
    expect(docs['AGENTS.md']).toContain('- Plain legacy rule')
    expect(docs['AGENTS.md']).toContain('- [ ] Fenced checkbox example')
    expect(docs['AGENTS.md']).not.toContain('Pending noise line')
    expect(docs['AGENTS.md']).not.toContain('<!-- ev:')
    expect(docs['AGENTS.md']).not.toContain('[Truncated:')
  })

  it('tightens Bot Memory protocol instructions for checkbox semantics', () => {
    const docs = buildLayeredInstructionFiles({
      botId: 'bot_2',
      name: 'DevBot',
      soulMarkdown: '# DevBot',
      memoryMarkdown: '- [x] Rule 1'
    })

    expect(docs['AGENTS.md']).toContain('unchecked `- [ ]` candidates')
    expect(docs['AGENTS.md']).toContain('treat only checked `- [x]` and plain entries as active rules')
    expect(docs['CLAUDE.md']).toContain('Ignore unchecked `- [ ]` candidates')
  })
})
