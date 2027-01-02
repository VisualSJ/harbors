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
  for (const doc of [built['AGENTS.md'], built['CLAUDE.md']]) {
    expect(doc).toContain('Honor explicit session choices')
    expect(doc).toContain('prior work completed and only branch context changed')
    expect(doc).toContain('safe, unoccupied workspace, then use --new without asking')
    expect(doc).toContain('Continue existing work and PRs')
    expect(doc).toContain('Never bypass in-flight work')
    expect(doc).toContain('On `interrupted`, stop')
    expect(doc).not.toContain('ask whether to wait')
  }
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
