import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clearWorkspaceFileSearchCache,
  createComposerCommandCache,
  discoverLocalComposerCommands,
  searchWorkspaceFiles
} from '../../../../core/index.js'

describe('T-012 composer command/skill/prompt discovery & bounded workspace @ file search', () => {
  it('discovers engine-specific commands, skills, and Codex prompt templates while filtering pure TUI commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hb-composer-disc-'))
    const wsDir = join(root, 'workspace')
    const homeDir = join(root, 'home')
    try {
      // Workspace & user skills/commands/prompts
      await mkdir(join(wsDir, '.claude', 'commands', 'ci'), { recursive: true })
      await mkdir(join(wsDir, '.claude', 'skills', 'arch-guard'), { recursive: true })
      await mkdir(join(wsDir, '.agents', 'skills', 'design-tokens'), { recursive: true })
      await mkdir(join(homeDir, '.codex', 'skills', 'rust-check'), { recursive: true })
      await mkdir(join(homeDir, '.codex', 'prompts'), { recursive: true })

      await writeFile(
        join(wsDir, '.claude', 'commands', 'ship-check.md'),
        '---\ndescription: Run full pre-ship checklist\nargument-hint: <target>\n---\nVerify all gates.\n'
      )
      // TUI waste command named exit.md must still be filtered out!
      await writeFile(join(wsDir, '.claude', 'commands', 'exit.md'), 'Should never appear\n')
      await writeFile(
        join(wsDir, '.claude', 'commands', 'ci', 'triage.md'),
        'Inspect failing CI logs and summarize root causes.\n'
      )
      await writeFile(
        join(wsDir, '.claude', 'skills', 'arch-guard', 'SKILL.md'),
        '---\nname: arch-guard\ndescription: Enforce 7-layer DAG boundaries\n---\nBody\n'
      )
      await writeFile(
        join(wsDir, '.agents', 'skills', 'design-tokens', 'SKILL.md'),
        '---\nname: design-tokens\ndescription: Audit semantic CSS tokens\n---\nBody\n'
      )
      await writeFile(
        join(homeDir, '.codex', 'skills', 'rust-check', 'SKILL.md'),
        '---\nname: rust-check\ndescription: Run cargo clippy & nextest\n---\nBody\n'
      )
      await writeFile(
        join(homeDir, '.codex', 'prompts', 'pr-summary.md'),
        '---\ndescription: Draft concise PR summary\n---\nSummarize the key changes, risks, and test evidence.\n'
      )

      // 1. Claude merges protocol commands + .claude/commands + skills and strips /exit
      const claudeCmds = await discoverLocalComposerCommands({
        agentKind: 'claude',
        cwd: wsDir,
        userHomeDir: homeDir,
        protocolCommands: [
          { name: 'compact', trigger: '/', kind: 'command', description: 'Compact context', source: 'protocol' },
          { name: 'logout', trigger: '/', kind: 'command', source: 'protocol' }
        ]
      })
      const claudeNames = claudeCmds.map((c) => `${c.trigger}${c.name}`)
      expect(claudeNames).toContain('/compact')
      expect(claudeNames).toContain('/ship-check')
      expect(claudeNames).toContain('/ci:triage')
      expect(claudeNames).toContain('/arch-guard')
      expect(claudeNames).toContain('/design-tokens')
      expect(claudeNames).not.toContain('/exit')
      expect(claudeNames).not.toContain('/logout')
      expect(claudeCmds.find((c) => c.name === 'ship-check')?.argumentHint).toBe('<target>')

      // 2. Codex exposes $skills (trigger '$') and custom prompts (with template body), no TUI slash commands
      const codexCmds = await discoverLocalComposerCommands({
        agentKind: 'codex',
        cwd: wsDir,
        userHomeDir: homeDir
      })
      expect(codexCmds).toContainEqual(
        expect.objectContaining({
          name: 'design-tokens',
          trigger: '$',
          kind: 'skill',
          description: 'Audit semantic CSS tokens'
        })
      )
      expect(codexCmds).toContainEqual(
        expect.objectContaining({
          name: 'rust-check',
          trigger: '$',
          kind: 'skill',
          description: 'Run cargo clippy & nextest'
        })
      )
      expect(codexCmds).toContainEqual(
        expect.objectContaining({
          name: 'pr-summary',
          trigger: '/',
          kind: 'prompt',
          description: 'Draft concise PR summary',
          template: 'Summarize the key changes, risks, and test evidence.'
        })
      )

      // 3. Host command cache serves live protocol commands to subsequent blank lazy sessions of the same engine
      const cache = createComposerCommandCache(homeDir)
      cache.recordProtocolCommands('antigravity', [
        { name: 'grill-me', trigger: '/', kind: 'command', description: 'Interactive design interview' },
        { name: 'quit', trigger: '/', kind: 'command' }
      ])
      const agyBlank = await cache.discover({ agentKind: 'antigravity', cwd: wsDir })
      expect(agyBlank.map((c) => c.name)).toContain('grill-me')
      expect(agyBlank.map((c) => c.name)).toContain('design-tokens')
      expect(agyBlank.map((c) => c.name)).not.toContain('quit')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('searches workspace files & folders via Git and non-Git fallback while excluding node_modules/.git and symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hb-ws-files-'))
    const nonGitDir = join(root, 'plain')
    const gitDir = join(root, 'repo')
    const outsideSecret = join(root, 'outside-secret.txt')
    try {
      await writeFile(outsideSecret, 'top secret')

      // Non-Git directory fallback
      await mkdir(join(nonGitDir, 'src', 'components'), { recursive: true })
      await mkdir(join(nonGitDir, 'node_modules', 'pkg'), { recursive: true })
      await mkdir(join(nonGitDir, 'dist'), { recursive: true })
      await writeFile(join(nonGitDir, 'src', 'components', 'ComposerDock.tsx'), 'export {}')
      await writeFile(join(nonGitDir, 'src', 'index.ts'), 'export {}')
      await writeFile(join(nonGitDir, 'node_modules', 'pkg', 'index.js'), 'ignored')
      await writeFile(join(nonGitDir, 'dist', 'bundle.js'), 'ignored')
      await symlink(outsideSecret, join(nonGitDir, 'src', 'escape-link.txt'))

      clearWorkspaceFileSearchCache()
      const allPlain = await searchWorkspaceFiles(nonGitDir, { query: '' })
      const plainPaths = allPlain.map((e) => e.path)
      expect(plainPaths).toContain('src/')
      expect(plainPaths).toContain('src/components/')
      expect(plainPaths).toContain('src/components/ComposerDock.tsx')
      expect(plainPaths).toContain('src/index.ts')
      expect(plainPaths.some((p) => p.includes('node_modules'))).toBe(false)
      expect(plainPaths.some((p) => p.includes('dist'))).toBe(false)
      expect(plainPaths.some((p) => p.includes('escape-link'))).toBe(false)

      const fuzzyHit = await searchWorkspaceFiles(nonGitDir, { query: 'compdock' })
      expect(fuzzyHit[0]).toEqual({ path: 'src/components/ComposerDock.tsx', kind: 'file' })

      // Git-backed repository respecting .gitignore
      await mkdir(join(gitDir, 'app'), { recursive: true })
      execFileSync('git', ['init'], { cwd: gitDir, stdio: 'ignore' })
      await writeFile(join(gitDir, '.gitignore'), 'ignored-local.log\n')
      await writeFile(join(gitDir, 'ignored-local.log'), 'noise')
      await writeFile(join(gitDir, 'app', 'AgentChatPane.tsx'), 'export {}')

      clearWorkspaceFileSearchCache()
      const gitEntries = await searchWorkspaceFiles(gitDir, { query: 'agentchat' })
      expect(gitEntries).toEqual([{ path: 'app/AgentChatPane.tsx', kind: 'file' }])
      const ignoredQuery = await searchWorkspaceFiles(gitDir, { query: 'ignored-local' })
      expect(ignoredQuery).toEqual([])
    } finally {
      clearWorkspaceFileSearchCache()
      await rm(root, { recursive: true, force: true })
    }
  })
})
