import { describe, expect, it } from 'vitest'
import type { ForegroundProcessSnapshot } from '@harbor/contracts'
import { createProcessDetector } from '../../../../agent-adapters/process-detector/index.js'

function snapshot(
  processName: string,
  argv: readonly string[],
  cwd = '/tmp/repo'
): ForegroundProcessSnapshot {
  return { pid: 1234, fgPgid: 1234, processName, argv, cwd }
}

describe('process-detector', () => {
  const detector = createProcessDetector()

  it('detects claude, codex, gemini, opencode, and aider from binary names and wrapper argv', () => {
    const claudeDirect = detector.detectFromProcess(snapshot('claude', ['claude', '--resume']))
    expect(claudeDirect?.agentKind).toBe('claude')
    expect(claudeDirect?.detectedBy).toBe('process')
    expect(claudeDirect?.confidence).toBeGreaterThanOrEqual(0.9)

    const claudeNode = detector.detectFromProcess(
      snapshot('node', [
        'node',
        '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
        '--verbose'
      ])
    )
    expect(claudeNode?.agentKind).toBe('claude')
    expect(claudeNode?.confidence).toBeGreaterThanOrEqual(0.85)

    const codexArgv = detector.detectFromProcess(
      snapshot('node', ['node', '/opt/homebrew/bin/codex', 'exec', '--json'])
    )
    expect(codexArgv?.agentKind).toBe('codex')

    const geminiNpx = detector.detectFromProcess(
      snapshot('npx', ['npx', '@google/gemini-cli@latest'])
    )
    expect(geminiNpx?.agentKind).toBe('gemini')

    const opencodeDirect = detector.detectFromProcess(snapshot('opencode', ['/usr/bin/opencode']))
    expect(opencodeDirect?.agentKind).toBe('opencode')

    const aiderPython = detector.detectFromProcess(
      snapshot('python3', ['python3', '-m', 'aider', '--model', 'sonnet'])
    )
    expect(aiderPython?.agentKind).toBe('aider')
  })

  it('returns null for plain shells, editors, and unrelated commands even with agent-like filenames', () => {
    expect(detector.detectFromProcess(snapshot('zsh', ['-zsh']))).toBeNull()
    expect(detector.detectFromProcess(snapshot('bash', ['bash']))).toBeNull()
    expect(detector.detectFromProcess(snapshot('vim', ['vim', 'README.md']))).toBeNull()
    expect(detector.detectFromProcess(snapshot('vim', ['vim', 'claude.md']))).toBeNull()
    expect(detector.detectFromProcess(snapshot('git', ['git', 'status']))).toBeNull()
    expect(detector.detectFromProcess(snapshot('node', ['node', 'server.js', 'claude']))).toBeNull()
  })
})
