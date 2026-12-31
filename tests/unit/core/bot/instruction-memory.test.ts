import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ok } from '@harbor/contracts'
import type {
  AgentEvent,
  IAgentAdapter,
  IAgentRegistry,
  IPtyRuntime,
  IStructuredAgentSession
} from '@harbor/contracts'
import { createAgentSupervisor } from '../../../../core/agent-supervisor/index.js'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { createBotService } from '../../../../core/bot/index.js'
import {
  buildLayeredInstructionFiles,
  truncateMemoryMarkdown
} from '../../../../core/bot/internal/instruction-builder.js'
import {
  isManagedGeneratedFile,
  manageBotTopicNote,
  scanMemoryNotes,
  sha256,
  signGeneratedInstruction
} from '../../../../core/bot/internal/memory-store.js'

function createNoopPtyRuntime(): IPtyRuntime {
  return {
    async create() {
      throw new Error('Unexpected PTY spawn')
    },
    write: () => ok(undefined),
    fencedWrite: () => ok(undefined),
    resize: () => ok(undefined),
    pause: () => ok(undefined),
    resume: () => ok(undefined),
    detach() {},
    async attach() {
      throw new Error('Unexpected PTY attach')
    },
    async inspectForeground() {
      throw new Error('Unexpected PTY probe')
    },
    kill: async () => ok(undefined),
    onData: () => () => {},
    onExit: () => () => {},
    listSessionIds: () => [],
    async dispose() {}
  }
}

describe('ADR-0013 layered bot instructions, memory index, and CAS locking', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('searches existing Chinese topics and keeps invalid paths out of the index', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-notes-'))
    tempDirs.push(home)
    const name = '项目经验.md'
    await fs.mkdir(path.join(home, 'memory'))
    await fs.writeFile(path.join(home, 'memory', name), '交付流程')
    await fs.writeFile(path.join(home, 'memory', 'bad..name.md'), '交付流程')
    const found = await manageBotTopicNote(home, { action: 'search', text: '交付' })
    expect(found.results).toMatchObject([{ name, text: '交付流程' }])
    const saved = await manageBotTopicNote(home, {
      action: 'save', name, text: '新内容', version: found.results![0]!.version
    })
    expect(saved.text).toBe('新内容')
    await manageBotTopicNote(home, { action: 'delete', name, version: saved.version })
    expect((await scanMemoryNotes(home)).noteFiles).toEqual([])
    for (const pathName of ['../文件.md', '目录/文件.md', '目录\\文件.md', '.隐藏.md']) {
      await expect(manageBotTopicNote(home, { action: 'read', name: pathName })).rejects.toThrow('Invalid')
    }
  })

  async function setup(options?: {
    readonly globalInstructionsPath?: string
    readonly memoryMaxLines?: number
    readonly memoryMaxChars?: number
  }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-bot-adr13-'))
    tempDirs.push(tmpDir)

    const dbPath = path.join(tmpDir, 'state.db')
    const botsRootDir = path.join(tmpDir, 'bots')
    const binDir = path.join(tmpDir, 'bin')
    await fs.mkdir(binDir, { recursive: true })

    const fakeAdapter: IAgentAdapter = {
      kind: 'antigravity',
      manifest: {
        kind: 'antigravity',
        displayName: 'Antigravity',
        defaultCommand: 'agy',
        description: 'fixture',
        supportsStructured: true,
        supportsPty: false,
        supportsResume: true,
        source: 'builtin'
      },
      supportsStructured: true,
      async spawnStructured(spawnOptions) {
        const live: IStructuredAgentSession = {
          sessionId: spawnOptions.sessionId,
          agentKind: 'antigravity',
          async sendTurn() {
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async setConfigOption() {
            return ok([])
          },
          async stop() {
            return ok(undefined)
          },
          onEvent(listener: (ev: AgentEvent) => void) {
            listener({
              type: 'agent.session_bound',
              externalSessionId: `ext_${spawnOptions.sessionId}`,
              resumable: true
            })
            return () => {}
          }
        }
        return ok(live)
      }
    }

    const registry: IAgentRegistry = {
      register() {},
      unregister: () => false,
      getAdapter: (kind) => (kind === 'antigravity' ? fakeAdapter : undefined),
      listManifests: () => [fakeAdapter.manifest],
      listKinds: () => ['antigravity'],
      async catalog() {
        return []
      },
      detector: { detectFromProcess: () => null },
      hookBridge: { parseHook: () => [] }
    }

    const storage = createSqliteStorage(dbPath)
    const eventBus = createEventBus()
    const ptyRuntime = createNoopPtyRuntime()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
    const agentSupervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry: registry,
      harborHome: tmpDir,
      harborBinDir: binDir
    })
    sessionService.registerRuntime({
      kind: 'structured',
      isLive: agentSupervisor.hasLiveSession,
      supportsResume: agentSupervisor.supportsResume,
      hibernate: agentSupervisor.hibernate,
      stop: agentSupervisor.stop
    })
    const botService = createBotService({
      storage,
      eventBus,
      sessionService,
      botsRootDir,
      globalInstructionsPath: options?.globalInstructionsPath,
      memoryMaxLines: options?.memoryMaxLines,
      memoryMaxChars: options?.memoryMaxChars
    })

    const dispose = async () => {
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }

    return { tmpDir, botsRootDir, botService, dispose }
  }

  it('builds differentiated AGENTS.md / GEMINI.md / CLAUDE.md and upgrades legacy checksum files smoothly', async () => {
    const { botService, dispose } = await setup()
    try {
      const created = await botService.create({
        name: 'Release Steward',
        purpose: 'Coordinate releases and verify changelogs',
        agentKind: 'antigravity'
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value

      const [agents, gemini, claude] = await Promise.all([
        fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'GEMINI.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'CLAUDE.md'), 'utf8')
      ])

      // AGENTS.md: cross-CLI common body, no Antigravity BypassSandbox note
      expect(agents).toContain(`# Harbors Bot Instructions — ${bot.name} (${bot.botId})`)
      expect(agents).toContain('## Current `SOUL.md`')
      expect(agents).toContain('## Current `MEMORY.md` (Snapshot at session start)')
      expect(agents).toContain('harbor session child start')
      expect(agents).toContain('harbor session dispatch bots')
      expect(agents).toContain('Omit `--agent`, `--model`, `--effort`, and `--speed` by default')
      expect(agents).toContain('never guess model names')
      for (const doc of [agents, claude]) {
        expect(doc).toContain('Create or resume an autonomous Goal only on explicit user request')
        expect(doc).toContain('Never infer permission from task length, delegation or automatic reports')
        expect(doc).toContain('Never use a Goal just to wait for a reply')
        expect(doc).toContain('Continue independent work or end the turn. Do not poll.')
        expect(doc).toContain('On `interrupted`, stop and wait for the user')
        expect(doc).toContain('Contact another Bot only on explicit user request')
        expect(doc).toContain('Never forward a delegation to a third Bot')
        expect(doc).toContain('Never store credentials or secrets')
      }
      expect(agents).not.toContain('BypassSandbox')
      expect(isManagedGeneratedFile(agents)).toBe(true)

      // GEMINI.md: Antigravity-only addendum, does NOT repeat SOUL.md / MEMORY.md / full CLI tutorial
      expect(gemini).toContain(`# Harbors Antigravity Addendum — ${bot.name} (${bot.botId})`)
      expect(gemini).toContain('Use the configured permissions')
      expect(gemini).toContain('./AGENTS.md')
      expect(gemini).not.toContain('## Current `SOUL.md`')
      expect(gemini).not.toContain('## Current `MEMORY.md`')
      expect(gemini).not.toContain('harbor session child start')
      expect(isManagedGeneratedFile(gemini)).toBe(true)

      // CLAUDE.md: full common body + Claude adaptation
      expect(claude).toContain(`# Harbors Bot Instructions — ${bot.name} (${bot.botId})`)
      expect(claude).toContain('## Claude Code Runtime Notes')
      expect(claude).toContain('## Current `SOUL.md`')
      expect(claude).toContain('## Current `MEMORY.md` (Snapshot at session start)')
      expect(claude).not.toContain('BypassSandbox')
      expect(isManagedGeneratedFile(claude)).toBe(true)

      // Simulate legacy v1 files where all 3 files shared the exact same legacy body + valid checksum
      const legacyBody = '# Legacy Harbors Bot Instructions\n\nOld unified template.\n'
      const legacySigned = signGeneratedInstruction(legacyBody)
      await Promise.all([
        fs.writeFile(path.join(bot.homePath, 'AGENTS.md'), legacySigned, 'utf8'),
        fs.writeFile(path.join(bot.homePath, 'GEMINI.md'), legacySigned, 'utf8'),
        fs.writeFile(path.join(bot.homePath, 'CLAUDE.md'), legacySigned, 'utf8')
      ])

      const snapshot = await botService.getMemory(bot.botId)
      expect(snapshot.ok).toBe(true)
      if (!snapshot.ok) return
      expect(snapshot.value.overriddenInstructionFiles).toEqual([])

      const [upgradedAgents, upgradedGemini, upgradedClaude] = await Promise.all([
        fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'GEMINI.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'CLAUDE.md'), 'utf8')
      ])
      expect(upgradedAgents).toBe(agents)
      expect(upgradedGemini).toBe(gemini)
      expect(upgradedClaude).toBe(claude)

      // Verify bot.update refreshes titles in managed files without overwriting SOUL.md
      const updated = await botService.update({
        botId: bot.botId,
        name: 'Release Captain',
        purpose: 'Ship safe weekly releases'
      })
      expect(updated.ok).toBe(true)
      const [renamedAgents, renamedGemini, renamedClaude] = await Promise.all([
        fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'GEMINI.md'), 'utf8'),
        fs.readFile(path.join(bot.homePath, 'CLAUDE.md'), 'utf8')
      ])
      expect(renamedAgents).toContain('Release Captain')
      expect(renamedAgents).toContain('Ship safe weekly releases')
      expect(renamedGemini).toContain('Release Captain')
      expect(renamedClaude).toContain('Release Captain')
    } finally {
      await dispose()
    }
  })

  it('preserves user-modified instruction files and reports them in overriddenInstructionFiles', async () => {
    const { botService, dispose } = await setup()
    try {
      const created = await botService.create({ name: 'Guard Bot', agentKind: 'antigravity' })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value

      // Hand-edit AGENTS.md (tamper body while keeping old marker) and GEMINI.md (append custom text)
      const originalAgents = await fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8')
      const tamperedAgents = originalAgents.replace('Guard Bot', 'Custom Hand Edited Bot')
      const customGemini = '# My Custom Antigravity Rules\nAlways use pnpm.\n'
      await fs.writeFile(path.join(bot.homePath, 'AGENTS.md'), tamperedAgents, 'utf8')
      await fs.writeFile(path.join(bot.homePath, 'GEMINI.md'), customGemini, 'utf8')

      const readRes = await botService.getMemory(bot.botId)
      expect(readRes.ok).toBe(true)
      if (!readRes.ok) return
      expect(readRes.value.overriddenInstructionFiles).toEqual(['AGENTS.md', 'GEMINI.md'])

      // Save memory: CLAUDE.md should refresh, AGENTS.md and GEMINI.md must stay untouched
      const saveRes = await botService.setMemory({
        botId: bot.botId,
        memoryMarkdown: '# Guard Bot Memory\n\n- Keep strict DAG isolation.\n'
      })
      expect(saveRes.ok).toBe(true)
      if (!saveRes.ok) return
      expect(saveRes.value.overriddenInstructionFiles).toEqual(['AGENTS.md', 'GEMINI.md'])

      expect(await fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8')).toBe(tamperedAgents)
      expect(await fs.readFile(path.join(bot.homePath, 'GEMINI.md'), 'utf8')).toBe(customGemini)
      const claude = await fs.readFile(path.join(bot.homePath, 'CLAUDE.md'), 'utf8')
      expect(claude).toContain('Keep strict DAG isolation.')

      // Verify atomic writes leave no stray temp files in Bot Home
      const homeEntries = await fs.readdir(bot.homePath)
      expect(homeEntries.filter((name) => name.includes('.tmp-'))).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('injects optional GLOBAL.md in prefix-cache order and indexes top 30 ./memory/*.md using first 512B headings', async () => {
    const { tmpDir, botService, dispose } = await setup()
    try {
      const globalPath = path.join(tmpDir, 'GLOBAL.md')
      const created = await botService.create({ name: 'Indexer Bot', agentKind: 'antigravity' })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value

      // Without GLOBAL.md: silently omitted
      const beforeGlobal = await fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8')
      expect(beforeGlobal).not.toContain('Global Rules (`~/.harbor/GLOBAL.md`)')

      // Create GLOBAL.md
      await fs.writeFile(
        globalPath,
        '# Global Workspace Rules\n- Never commit secrets.\n',
        'utf8'
      )

      const memoryDir = path.join(bot.homePath, 'memory')
      // Hidden file, non-md file, and subdirectory must be ignored
      await fs.writeFile(path.join(memoryDir, '.hidden.md'), '# Hidden Secret\n', 'utf8')
      await fs.writeFile(path.join(memoryDir, 'scratch.txt'), '# Not Markdown\n', 'utf8')
      await fs.mkdir(path.join(memoryDir, 'nested'), { recursive: true })
      await fs.writeFile(path.join(memoryDir, 'nested', 'deep.md'), '# Nested Note\n', 'utf8')

      // Create 35 notes with deterministic mtimes (note-35 newest, note-01 oldest)
      const baseTimeSec = Math.floor(Date.now() / 1000) - 1000
      for (let i = 1; i <= 35; i++) {
        const padded = String(i).padStart(2, '0')
        const fileName = `note-${padded}.md`
        const filePath = path.join(memoryDir, fileName)
        let content = `# Topic ${padded} Heading\nBody for note ${padded}.\n`
        if (i === 35) {
          // Dangerous heading characters must be safely sanitized on a single line
          content = '# Safe <!-- injected --> `code` Title ###\nLine 2\n'
        } else if (i === 34) {
          // Heading placed AFTER 512 bytes must NOT be read; falls back to filename
          content = `${'x'.repeat(600)}\n# Too Far Heading\n`
        }
        await fs.writeFile(filePath, content, 'utf8')
        const ts = baseTimeSec + i * 10
        await fs.utimes(filePath, ts, ts)
      }

      const scanned = await scanMemoryNotes(bot.homePath)
      expect(scanned.totalNoteCount).toBe(35)
      expect(scanned.noteFiles).toHaveLength(35)
      expect(scanned.noteFiles).not.toContain('.hidden.md')
      expect(scanned.noteFiles).not.toContain('scratch.txt')
      expect(scanned.noteSummaries).toHaveLength(30)
      expect(scanned.noteSummaries[0]!.fileName).toBe('note-35.md')
      expect(scanned.noteSummaries[0]!.title).toBe('Safe <!-- injected --> `code` Title')
      expect(scanned.noteSummaries[1]!.fileName).toBe('note-34.md')
      expect(scanned.noteSummaries[1]!.title).toBe('note-34')
      expect(scanned.noteSummaries[29]!.fileName).toBe('note-06.md')

      // Sync via createSession to also verify createSession triggers instruction refresh
      const sessionRes = await botService.createSession(bot.botId, 'Fresh Chat')
      expect(sessionRes.ok).toBe(true)

      const agents = await fs.readFile(path.join(bot.homePath, 'AGENTS.md'), 'utf8')
      const gemini = await fs.readFile(path.join(bot.homePath, 'GEMINI.md'), 'utf8')
      const claude = await fs.readFile(path.join(bot.homePath, 'CLAUDE.md'), 'utf8')

      // Prefix-cache section ordering in AGENTS.md:
      // Platform Protocol -> GLOBAL.md -> SOUL.md -> ./memory/*.md index -> MEMORY.md snapshot
      const idxProtocol = agents.indexOf('# Harbors Bot Instructions')
      const idxGlobal = agents.indexOf('## Global Rules (`~/.harbor/GLOBAL.md`)')
      const idxSoul = agents.indexOf('## Current `SOUL.md`')
      const idxNotes = agents.indexOf('## Topic Notes Index (`./memory/*.md`)')
      const idxMemory = agents.indexOf('## Current `MEMORY.md` (Snapshot at session start)')
      expect(idxProtocol).toBeGreaterThanOrEqual(0)
      expect(idxGlobal).toBeGreaterThan(idxProtocol)
      expect(idxSoul).toBeGreaterThan(idxGlobal)
      expect(idxNotes).toBeGreaterThan(idxSoul)
      expect(idxMemory).toBeGreaterThan(idxNotes)

      expect(agents).toContain('Never commit secrets.')
      expect(agents).toContain('./memory/note-35.md')
      expect(agents).toContain('Safe &lt;!-- injected --&gt; \\`code\\` Title')
      expect(agents).toContain('...and 5 more note(s) in `./memory/`')
      expect(agents).not.toContain('./memory/note-05.md')
      expect(agents).not.toContain('Too Far Heading')
      expect(agents).not.toContain('.hidden.md')

      // CLAUDE.md also contains GLOBAL.md + notes index, while GEMINI.md stays minimal
      expect(claude).toContain('Never commit secrets.')
      expect(claude).toContain('./memory/note-35.md')
      expect(gemini).not.toContain('Never commit secrets.')
      expect(gemini).not.toContain('./memory/note-35.md')
    } finally {
      await dispose()
    }
  })

  it('truncates long MEMORY.md on line boundaries and auto-closes unclosed fenced code blocks before checksum', () => {
    const codeLines = [
      '# Memory With Code',
      '```ts',
      ...Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1}`)
    ].join('\n')

    const res = truncateMemoryMarkdown(codeLines, { maxLines: 6, maxChars: 6144 })
    expect(res.truncated).toBe(true)
    expect(res.shownLines).toBe(6)
    expect(res.totalLines).toBe(22)
    expect(res.closedFence).toBe('```')
    expect(res.content).toContain('const line4 = 4')
    expect(res.content).not.toContain('const line5 = 5')
    // Closing fence must appear BEFORE the truncation archive notice
    const fenceEndIdx = res.content.lastIndexOf('\n```')
    const noticeIdx = res.content.indexOf('[Truncated:')
    expect(fenceEndIdx).toBeGreaterThan(0)
    expect(noticeIdx).toBeGreaterThan(fenceEndIdx)

    // Verify tilde fence (~~~~) truncation and char-budget line truncation
    const tildeDoc = ['# Tilde Memory', '~~~~sh', 'echo "row 1"', 'echo "row 2"', 'echo "row 3"'].join('\n')
    const tildeRes = truncateMemoryMarkdown(tildeDoc, { maxLines: 150, maxChars: 42 })
    expect(tildeRes.truncated).toBe(true)
    expect(tildeRes.closedFence).toBe('~~~~')
    expect(tildeRes.content).toContain('\n~~~~\n')

    // Verify full signed instruction file keeps checksum outside any code block and passes validation
    const built = buildLayeredInstructionFiles({
      botId: 'bot_trunc',
      name: 'Trunc Bot',
      soulMarkdown: '# Soul',
      memoryMarkdown: codeLines,
      memoryMaxLines: 6
    })
    const signed = signGeneratedInstruction(built['AGENTS.md'])
    expect(isManagedGeneratedFile(signed)).toBe(true)

    const markerIdx = signed.lastIndexOf('<!-- Harbors generated: ')
    const beforeMarker = signed.slice(0, markerIdx)
    const backtickFences = beforeMarker.match(/^\s*`{3,}/gm) ?? []
    expect(backtickFences.length % 2).toBe(0)
  })

  it('enforces expectedSoulHash / expectedMemoryHash CAS locking and supports single-field partial updates', async () => {
    const { botService, dispose } = await setup()
    try {
      const created = await botService.create({ name: 'CAS Bot', agentKind: 'antigravity' })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value

      const initial = await botService.getMemory(bot.botId)
      expect(initial.ok).toBe(true)
      if (!initial.ok) return
      expect(initial.value.soulHash).toBe(sha256(initial.value.soulMarkdown))
      expect(initial.value.memoryHash).toBe(sha256(initial.value.memoryMarkdown))

      // 1. Single-field update to MEMORY.md with valid expectedMemoryHash leaves SOUL.md untouched
      const updateMem = await botService.setMemory({
        botId: bot.botId,
        memoryMarkdown: '# Memory v2\n- Fact A\n',
        expectedMemoryHash: initial.value.memoryHash
      })
      expect(updateMem.ok).toBe(true)
      if (!updateMem.ok) return
      expect(updateMem.value.soulMarkdown).toBe(initial.value.soulMarkdown)
      expect(updateMem.value.soulHash).toBe(initial.value.soulHash)
      expect(updateMem.value.memoryMarkdown).toBe('# Memory v2\n- Fact A\n')
      expect(updateMem.value.memoryHash).not.toBe(initial.value.memoryHash)

      // 2. Simulate concurrent disk write to MEMORY.md by the Bot itself
      const botWrittenMemory = '# Memory v3 (by Bot)\n- Fact A\n- Fact B\n'
      await fs.writeFile(path.join(bot.homePath, 'MEMORY.md'), botWrittenMemory, 'utf8')

      // 3. Stale expectedMemoryHash must reject with BOT_MEMORY_CONFLICT and NOT write SOUL.md either
      const conflictRes = await botService.setMemory({
        botId: bot.botId,
        soulMarkdown: '# Attempted Soul Overwrite\n',
        memoryMarkdown: '# Stale UI Overwrite\n',
        expectedSoulHash: updateMem.value.soulHash,
        expectedMemoryHash: updateMem.value.memoryHash
      })
      expect(conflictRes.ok).toBe(false)
      if (conflictRes.ok) return
      expect(conflictRes.error.code).toBe('BOT_MEMORY_CONFLICT')
      expect(conflictRes.error.details).toMatchObject({
        botId: bot.botId,
        conflictedFields: ['memory'],
        currentSoulHash: updateMem.value.soulHash,
        currentMemoryHash: sha256(botWrittenMemory)
      })

      // Neither SOUL.md nor MEMORY.md was modified on disk
      expect(await fs.readFile(path.join(bot.homePath, 'SOUL.md'), 'utf8')).toBe(
        initial.value.soulMarkdown
      )
      expect(await fs.readFile(path.join(bot.homePath, 'MEMORY.md'), 'utf8')).toBe(
        botWrittenMemory
      )

      // 4. Single-field update to SOUL.md with valid expectedSoulHash succeeds without touching MEMORY.md
      const updateSoul = await botService.setMemory({
        botId: bot.botId,
        soulMarkdown: '# Soul v2\nFocused persona.\n',
        expectedSoulHash: updateMem.value.soulHash
      })
      expect(updateSoul.ok).toBe(true)
      if (!updateSoul.ok) return
      expect(updateSoul.value.soulMarkdown).toBe('# Soul v2\nFocused persona.\n')
      expect(updateSoul.value.memoryMarkdown).toBe(botWrittenMemory)

      // 5. Stale expectedSoulHash also triggers BOT_MEMORY_CONFLICT
      const soulConflict = await botService.setMemory({
        botId: bot.botId,
        soulMarkdown: '# Stale Soul\n',
        expectedSoulHash: updateMem.value.soulHash
      })
      expect(soulConflict.ok).toBe(false)
      if (soulConflict.ok) return
      expect(soulConflict.error.code).toBe('BOT_MEMORY_CONFLICT')
      expect(soulConflict.error.details).toMatchObject({ conflictedFields: ['soul'] })
    } finally {
      await dispose()
    }
  })

  it('short-circuits syncInstructions(onlyIfModified: true) when unchanged and resyncs after disk changes', async () => {
    const { tmpDir, botService, dispose } = await setup()
    try {
      const created = await botService.create({ name: 'Fast Sync Bot', agentKind: 'antigravity' })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value
      const agentsPath = path.join(bot.homePath, 'AGENTS.md')

      const statBefore = await fs.stat(agentsPath, { bigint: true })

      // 1. Nothing changed on disk: onlyIfModified must skip rewriting (inode & mtime unchanged)
      await botService.syncInstructions(bot.botId, { onlyIfModified: true })
      const statAfterSkip = await fs.stat(agentsPath, { bigint: true })
      expect(statAfterSkip.ino).toBe(statBefore.ino)
      expect(statAfterSkip.mtimeNs).toBe(statBefore.mtimeNs)

      // 2. Modify MEMORY.md on disk -> onlyIfModified must detect and resync
      await fs.writeFile(
        path.join(bot.homePath, 'MEMORY.md'),
        '# Fast Sync Memory\n- Learned on turn 1.\n',
        'utf8'
      )
      await botService.syncInstructions(bot.botId, { onlyIfModified: true })
      const afterMemSync = await fs.readFile(agentsPath, 'utf8')
      expect(afterMemSync).toContain('Learned on turn 1.')
      const statAfterMemSync = await fs.stat(agentsPath, { bigint: true })

      // 3. Call onlyIfModified again immediately -> skips rewrite
      await botService.syncInstructions(bot.botId, { onlyIfModified: true })
      const statAfterSecondSkip = await fs.stat(agentsPath, { bigint: true })
      expect(statAfterSecondSkip.ino).toBe(statAfterMemSync.ino)
      expect(statAfterSecondSkip.mtimeNs).toBe(statAfterMemSync.mtimeNs)

      // 4. Add a new topic note -> onlyIfModified detects and resyncs
      await fs.writeFile(
        path.join(bot.homePath, 'memory', 'deploy.md'),
        '# Deployment Checklist\nRun migrations first.\n',
        'utf8'
      )
      await botService.syncInstructions(bot.botId, { onlyIfModified: true })
      expect(await fs.readFile(agentsPath, 'utf8')).toContain('Deployment Checklist')

      // 5. Add GLOBAL.md -> onlyIfModified detects and resyncs
      await fs.writeFile(path.join(tmpDir, 'GLOBAL.md'), '- Global rule active.\n', 'utf8')
      await botService.syncInstructions(bot.botId, { onlyIfModified: true })
      expect(await fs.readFile(agentsPath, 'utf8')).toContain('Global rule active.')

      // 6. Calling syncInstructions on a non-existent bot is a safe no-op
      await expect(
        botService.syncInstructions('bot_missing', { onlyIfModified: true })
      ).resolves.toBeUndefined()
    } finally {
      await dispose()
    }
  })
})
