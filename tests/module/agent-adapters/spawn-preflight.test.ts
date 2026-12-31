import { expect, it } from 'vitest'
import { createAcpAdapter } from '../../../agent-adapters/acp-adapter/index.js'
import { createClaudeAdapter } from '../../../agent-adapters/claude-adapter/index.js'
import { createCodexAdapter } from '../../../agent-adapters/codex-adapter/index.js'

const adapters = { acp: createAcpAdapter, codex: createCodexAdapter, claude: createClaudeAdapter }

it.each(['acp', 'codex', 'claude'] as const)('%s reports the missing executable', async kind => {
  const commandOverride = `harbors-nonexistent-${kind}-bin-xyz`
  const result = await adapters[kind]().spawnStructured({
    sessionId: `sess-${kind}-missing`, workspaceId: 'ws-1', cwd: process.cwd(), commandOverride
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', message: expect.stringContaining(commandOverride) } })
  if (!result.ok && kind !== 'claude') expect(result.error.message).toContain('not found on PATH')
})

// Claude has a separate startup grace period and late-exit test.
it.each(['acp', 'codex'] as const)('%s reports stderr and exit code on startup failure', async kind => {
  const result = await adapters[kind]().spawnStructured({
    sessionId: `sess-${kind}-crash`, workspaceId: 'ws-1', cwd: process.cwd(),
    commandOverride: process.execPath,
    argsOverride: ['-e', `console.error("${kind} bad flag"); process.exit(2)`]
  })
  expect(result).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE', message: expect.stringContaining('code 2') } })
  if (!result.ok) expect(result.error.message).toContain(`${kind} bad flag`)
})
