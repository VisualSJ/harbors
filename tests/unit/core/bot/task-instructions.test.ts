import { expect, it } from 'vitest'
import { buildLayeredInstructionFiles } from '../../../../core/bot/internal/instruction-builder.js'

it('keeps Bot instructions task-free', () => {
  const built = buildLayeredInstructionFiles({
    botId: 'bot_1',
    name: 'Steward',
    soulMarkdown: '# Soul',
    memoryMarkdown: '# Memory'
  })
  expect(built['AGENTS.md']).toContain('uncommitted changes or conflicts not expected by this conversation')
  expect(built['AGENTS.md']).not.toContain('harbor task')
})

it('gates Bot task instructions behind taskPluginEnabled', () => {
  const withTaskPlugin = buildLayeredInstructionFiles({
    botId: 'bot_1',
    name: 'Steward',
    soulMarkdown: '# Soul',
    memoryMarkdown: '# Memory',
    taskPluginEnabled: true
  })
  expect(withTaskPlugin['AGENTS.md']).toContain('harbor task current --json')
  expect(withTaskPlugin['AGENTS.md']).toContain('harbor task rename')
  expect(withTaskPlugin['AGENTS.md']).toContain('harbor task note')
  expect(withTaskPlugin['AGENTS.md']).toContain('Manage only your current execution task and its subtree')
})
