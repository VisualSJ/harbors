import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ok } from '@harbor/contracts'
import type {
  AgentEvent,
  BotRecord,
  IAgentAdapter,
  IAgentRegistry,
  IBotService,
  IPtyRuntime,
  IStructuredAgentSession,
  StructuredAgentSpawnOptions
} from '@harbor/contracts'
import {
  BOT_WORKSPACE_ID,
  createAgentSupervisor,
  createBotService,
  createEventBus,
  createSessionService,
  createSqliteStorage
} from '@harbor/core'
import { startHarborDaemon } from '../../../../server/bootstrap/index.js'
import { createBotInstructionSyncController } from '../../../../server/bootstrap/internal/bot-sync.js'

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

function legacySigned(body: string): string {
  const hash = createHash('sha256').update(body, 'utf8').digest('hex')
  return `${body}<!-- Harbors generated: ${hash} -->\n`
}

describe('bootstrap bot instruction sync lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('syncs instructions on turn.finished (onlyIfModified) and beforeSessionSpawn (create + hibernate wake)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-bot-sync-'))
    tempDirs.push(tmpDir)

    const dbPath = path.join(tmpDir, 'state.db')
    const botsRootDir = path.join(tmpDir, 'bots')
    const binDir = path.join(tmpDir, 'bin')
    await fs.mkdir(binDir, { recursive: true })

    const agentsSnapshotAtSpawn: Array<{ readonly sessionId: string; readonly resumed: boolean; readonly agentsDoc: string }> = []
    let nextTurnDiskWrite: string | null = null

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
      async spawnStructured(spawnOptions: StructuredAgentSpawnOptions) {
        const agentsPath = path.join(spawnOptions.cwd, 'AGENTS.md')
        const agentsDoc = await fs.readFile(agentsPath, 'utf8').catch(() => '')
        agentsSnapshotAtSpawn.push({
          sessionId: spawnOptions.sessionId,
          resumed: Boolean(spawnOptions.resumeExternalSessionId),
          agentsDoc
        })

        const listeners = new Set<(ev: AgentEvent) => void>()
        const emit = (ev: AgentEvent) => {
          for (const listener of listeners) listener(ev)
        }

        const live: IStructuredAgentSession = {
          sessionId: spawnOptions.sessionId,
          agentKind: 'antigravity',
          async sendTurn(content) {
            const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
            emit({ type: 'turn.started', turnId, userPrompt: content })
            emit({ type: 'session.status', status: 'running' })
            if (nextTurnDiskWrite !== null) {
              const payload = nextTurnDiskWrite
              nextTurnDiskWrite = null
              await fs.writeFile(path.join(spawnOptions.cwd, 'MEMORY.md'), payload, 'utf8')
            }
            emit({
              type: 'message.delta',
              turnId,
              messageId: 'msg_1',
              role: 'assistant',
              delta: 'done'
            })
            emit({ type: 'turn.finished', turnId, outcome: 'completed' })
            emit({ type: 'session.status', status: 'idle' })
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async setConfigOption(id, value) {
            return ok([{ id, name: 'Mode', category: 'mode', type: 'select', currentValue: value,
              options: [{ value, name: value }] }])
          },
          async stop() {
            return ok(undefined)
          },
          onEvent(listener) {
            listeners.add(listener)
            listener({
              type: 'agent.session_bound',
              externalSessionId: spawnOptions.resumeExternalSessionId ?? `ext_${spawnOptions.sessionId}`,
              resumable: true
            })
            return () => {
              listeners.delete(listener)
            }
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
    const botSync = createBotInstructionSyncController({ eventBus, sessionService })
    const agentSupervisor = createAgentSupervisor({
      storage,
      eventBus,
      sessionService,
      ptyRuntime,
      agentRegistry: registry,
      harborHome: tmpDir,
      harborBinDir: binDir,
      beforeSessionSpawn: botSync.beforeSessionSpawn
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
      botsRootDir
    })
    const sync = vi.spyOn(botService, 'syncInstructions')
    botSync.attachBotService(botService)

    try {
      const created = await botService.create({ name: 'Sync Bot', agentKind: 'antigravity' })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const bot = created.value
      const chat = await botService.createSession(bot.botId)
      if (!chat.ok) throw Error(chat.error.message)
      const agentsPath = path.join(bot.homePath, 'AGENTS.md')

      // (a) Bot writes to ./MEMORY.md during a turn -> turn.finished triggers automatic sync
      nextTurnDiskWrite = '# Sync Bot Memory\n- Learned during turn 1.\n'
      sync.mockClear()
      const turn1 = await agentSupervisor.sendTurn(chat.value.sessionId, 'Remember fact 1')
      expect(turn1.ok).toBe(true)

      expect(sync).toHaveBeenCalledWith(bot.botId, { onlyIfModified: true })
      await Promise.all(sync.mock.results.map(result => result.value))
      expect(await fs.readFile(agentsPath, 'utf8')).toContain('Learned during turn 1.')
      const statAfterTurn1 = await fs.stat(agentsPath, { bigint: true })

      // Next turn does NOT edit MEMORY.md -> turn.finished short-circuits with 0 rewrite
      sync.mockClear()
      const turn2 = await agentSupervisor.sendTurn(chat.value.sessionId, 'Just say hi')
      expect(turn2.ok).toBe(true)
      expect(sync).toHaveBeenCalledWith(bot.botId, { onlyIfModified: true })
      await Promise.all(sync.mock.results.map(result => result.value))
      const statAfterTurn2 = await fs.stat(agentsPath, { bigint: true })
      expect(statAfterTurn2.ino).toBe(statAfterTurn1.ino)
      expect(statAfterTurn2.mtimeNs).toBe(statAfterTurn1.mtimeNs)

      // (b) Hibernate bot session, modify MEMORY.md externally, then wake -> beforeSessionSpawn syncs BEFORE spawnStructured
      const hib = await agentSupervisor.hibernate(chat.value.sessionId)
      expect(hib.ok).toBe(true)

      await fs.writeFile(
        path.join(bot.homePath, 'MEMORY.md'),
        '# Sync Bot Memory\n- Updated while dormant before wake.\n',
        'utf8'
      )

      const wakeTurn = await agentSupervisor.sendTurn(chat.value.sessionId, 'Wake up')
      expect(wakeTurn.ok).toBe(true)
      const wakeSpawn = agentsSnapshotAtSpawn.find(
        (entry) => entry.sessionId === chat.value.sessionId && entry.resumed
      )
      expect(wakeSpawn).toBeDefined()
      expect(wakeSpawn?.agentsDoc).toContain('Updated while dormant before wake.')

      // (c) Direct createStructuredAgent with botId ALSO runs beforeSessionSpawn before spawning CLI
      await fs.writeFile(
        path.join(bot.homePath, 'MEMORY.md'),
        '# Sync Bot Memory\n- Updated before fresh conversation spawn.\n',
        'utf8'
      )
      const extraSession = await agentSupervisor.createStructuredAgent({
        workspaceId: BOT_WORKSPACE_ID,
        cwd: bot.homePath,
        kind: 'antigravity',
        title: 'Direct Spawn',
        botId: bot.botId
      })
      expect(extraSession.ok).toBe(true)
      if (!extraSession.ok) return
      const directSpawn = agentsSnapshotAtSpawn.find(
        (entry) => entry.sessionId === extraSession.value.sessionId && !entry.resumed
      )
      expect(directSpawn).toBeDefined()
      expect(directSpawn?.agentsDoc).toContain('Updated before fresh conversation spawn.')
    } finally {
      await botSync.dispose()
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }
  })

  it('catches sync warnings without failing session spawn or boot', async () => {
    const eventBus = createEventBus()
    const storage = createSqliteStorage(':memory:')
    const ptyRuntime = createNoopPtyRuntime()
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })
    const warnings: Array<{ botId: string; message: string }> = []
    const controller = createBotInstructionSyncController({
      eventBus,
      sessionService,
      onWarning: (botId, message) => warnings.push({ botId, message })
    })

    const failingBotService = {
      list: () => [{ botId: 'bot_err' } as BotRecord],
      syncInstructions: vi.fn(async () => {
        throw new Error('disk full')
      })
    } as unknown as IBotService
    controller.attachBotService(failingBotService)

    try {
      await expect(controller.syncAllExistingBots()).resolves.toBeUndefined()
      expect(warnings).toEqual([{ botId: 'bot_err', message: 'disk full' }])
    } finally {
      controller.dispose()
      sessionService.dispose()
      storage.close()
    }
  })

  it('upgrades existing legacy Bot instruction files on daemon boot while preserving hand-edited files', async () => {
    const harborHome = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-boot-sync-'))
    tempDirs.push(harborHome)

    const dataDir = path.join(harborHome, 'data')
    const botId = 'bot_legacy01'
    const botHome = path.join(harborHome, 'bots', botId)
    await fs.mkdir(dataDir, { recursive: true })
    await fs.mkdir(path.join(botHome, 'memory'), { recursive: true })

    // Seed legacy Bot record & v1 instruction files before daemon starts
    const storage = createSqliteStorage(path.join(dataDir, 'state.db'))
    try {
      storage.upsertBot!({
        botId,
        name: 'Legacy Bot',
        purpose: 'Upgrade cleanly on daemon boot',
        agentKind: 'antigravity',
        homePath: botHome,
        createdAtMs: 1000,
        updatedAtMs: 1000
      })
    } finally {
      storage.close()
    }

    await fs.writeFile(path.join(botHome, 'SOUL.md'), '# Legacy Bot\nOriginal soul.\n', 'utf8')
    await fs.writeFile(path.join(botHome, 'MEMORY.md'), '# Legacy Memory\n- Carry over.\n', 'utf8')
    const legacyDoc = legacySigned('# Old Unified Bot Instructions\nDuplicated everywhere.\n')
    const customClaude = '# Hand-customized CLAUDE.md\nKeep this verbatim.\n'
    await fs.writeFile(path.join(botHome, 'AGENTS.md'), legacyDoc, 'utf8')
    await fs.writeFile(path.join(botHome, 'GEMINI.md'), legacyDoc, 'utf8')
    await fs.writeFile(path.join(botHome, 'CLAUDE.md'), customClaude, 'utf8')

    const daemon = await startHarborDaemon({ harborHome, wsPort: 0, lanLoopbackOnly: true })
    try {
      const [agents, gemini, claude] = await Promise.all([
        fs.readFile(path.join(botHome, 'AGENTS.md'), 'utf8'),
        fs.readFile(path.join(botHome, 'GEMINI.md'), 'utf8'),
        fs.readFile(path.join(botHome, 'CLAUDE.md'), 'utf8')
      ])

      expect(agents).toContain('# Harbors Bot Instructions — Legacy Bot (bot_legacy01)')
      expect(agents).toContain('Carry over.')
      expect(agents).not.toContain('BypassSandbox')

      expect(gemini).toContain('# Harbors Antigravity Addendum — Legacy Bot (bot_legacy01)')
      expect(gemini).toContain('Use the configured permissions')
      expect(gemini).not.toContain('Carry over.')

      // Hand-edited file must stay untouched
      expect(claude).toBe(customClaude)
    } finally {
      await daemon.shutdown()
    }
  })
})

it('ignores unbound turns and stops syncing after disposal', async () => {
  const eventBus = createEventBus()
  const storage = createSqliteStorage(':memory:')
  const sessionService = createSessionService({ storage, eventBus, ptyRuntime: createNoopPtyRuntime() })
  let enabled = true
  const sync = createBotInstructionSyncController({ eventBus, sessionService, enabled: () => enabled })
  const warn = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const syncInstructions = vi.fn().mockRejectedValue('offline')
  const bot = { botId: 'bot' } as import('@harbor/contracts').SessionRecord
  try {
    await sync.syncAllExistingBots()
    await sync.beforeSessionSpawn(bot)
    enabled = false
    const list = vi.fn(() => [bot])
    sync.attachBotService({ syncInstructions, list } as unknown as IBotService)
    await sync.syncAllExistingBots()
    await sync.beforeSessionSpawn(bot)
    expect(list).not.toHaveBeenCalled()
    expect(syncInstructions).not.toHaveBeenCalled()
    enabled = true
    await sync.beforeSessionSpawn({ ...bot, botId: undefined })
    eventBus.publish({ kind: 'agent', payload: {
      sessionId: 'missing', workspaceId: 'project', seq: 1, timestampMs: 1,
      event: { type: 'turn.finished', turnId: 't', outcome: 'completed' }
    } })
    for (const error of [new Error('invalid'), 'invalid']) {
      list.mockImplementationOnce(() => { throw error })
      await sync.syncAllExistingBots()
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(catalog): invalid'))
    const pending = sync.beforeSessionSpawn(bot)
    expect(sync.busy()).toBe(true)
    await pending
    expect(sync.busy()).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('(bot): offline'))
    sync.dispose()
    await sync.beforeSessionSpawn(bot)
    expect(syncInstructions).toHaveBeenCalledOnce()
  } finally {
    warn.mockRestore()
    sync.dispose()
    sessionService.dispose()
    storage.close()
  }
})
