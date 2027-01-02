import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ok } from '@harbor/contracts'
import type {
  AgentConfigOption,
  AgentEvent,
  IAgentAdapter,
  IAgentRegistry,
  IPtyRuntime,
  IStructuredAgentSession,
  StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAgentSupervisor } from '../../../../core/agent-supervisor/index.js'
import { createEventBus } from '../../../../core/event-bus/index.js'
import { createSessionService } from '../../../../core/session/index.js'
import { createSqliteStorage } from '../../../../core/storage/index.js'
import { BOT_WORKSPACE_ID, createBotService } from '../../../../core/bot/index.js'

function createNoopPtyRuntime(): IPtyRuntime {
  return {
    async create() {
      throw new Error('Unexpected PTY spawn in structured bot test')
    },
    write() {
      return ok(undefined)
    },
    fencedWrite() {
      return ok(undefined)
    },
    resize() {
      return ok(undefined)
    },
    pause() {
      return ok(undefined)
    },
    resume() {
      return ok(undefined)
    },
    detach() {},
    async attach() {
      throw new Error('Unexpected PTY snapshot')
    },
    async inspectForeground() {
      throw new Error('Unexpected PTY probe')
    },
    async kill() {
      return ok(undefined)
    },
    onData() {
      return () => {}
    },
    onExit() {
      return () => {}
    },
    listSessionIds() {
      return []
    },
    async dispose() {}
  }
}

describe('multi-bot service, file-backed memory, and session orchestration', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  async function setup() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harbor-bot-test-'))
    tempDirs.push(tmpDir)

    const dbPath = path.join(tmpDir, 'state.db')
    const botsRootDir = path.join(tmpDir, 'bots')
    const binDir = path.join(tmpDir, 'bin')
    await fs.mkdir(binDir, { recursive: true })

    const spawnedCalls: StructuredAgentSpawnOptions[] = []
    const modeConfigsBySession = new Map<string, string>()

    const fakeAdapter: IAgentAdapter = {
      kind: 'antigravity',
      manifest: {
        kind: 'antigravity', displayName: 'Antigravity', defaultCommand: 'agy', description: 'fixture',
        supportsStructured: true, supportsPty: false, supportsResume: true, source: 'builtin'
      },
      supportsStructured: true,
      async spawnStructured(options) {
        spawnedCalls.push(options)
        const listeners = new Set<(ev: AgentEvent) => void>()
        let currentMode = 'default'
        const buildOptions = (): readonly AgentConfigOption[] => [
          {
            id: 'mode',
            name: 'Safety',
            category: 'mode',
            type: 'select',
            currentValue: currentMode,
            options: [
              { value: 'plan', name: 'Plan' },
              { value: 'default', name: 'Request Review' },
              { value: 'accept-edits', name: 'Accept Edits' },
              { value: 'auto', name: 'Auto' },
              { value: 'bypass', name: 'Turbo' }
            ]
          }
        ]

        const emit = (ev: AgentEvent): void => {
          for (const listener of listeners) {
            listener(ev)
          }
        }

        const live: IStructuredAgentSession = {
          sessionId: options.sessionId,
          agentKind: 'antigravity',
          async sendTurn(content) {
            const turnId = `turn_${Date.now()}`
            emit({ type: 'turn.started', turnId, userPrompt: content })
            emit({ type: 'session.status', status: 'running' })
            setTimeout(() => {
              emit({
                type: 'message.delta',
                turnId,
                messageId: 'msg_1',
                role: 'assistant',
                delta: `Completed task in ${options.cwd}: ${content}`
              })
              emit({ type: 'turn.finished', turnId, outcome: 'completed' })
              emit({ type: 'session.status', status: 'idle' })
            }, 10)
            return ok(undefined)
          },
          async resolveApproval() {
            return ok(undefined)
          },
          async setConfigOption(configId, value) {
            if (configId === 'mode') {
              currentMode = value
              modeConfigsBySession.set(options.sessionId, value)
            }
            const next = buildOptions()
            emit({ type: 'config.updated', options: next })
            return ok(next)
          },
          async stop() { return ok(undefined) },
          onEvent(listener) {
            listeners.add(listener)
            listener({
              type: 'agent.session_bound',
              externalSessionId: `ext_${options.sessionId}`,
              resumable: true
            })
            listener({ type: 'config.updated', options: buildOptions() })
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
      unregister() {
        return false
      },
      getAdapter(kind) {
        return kind === 'antigravity' ? fakeAdapter : undefined
      },
      listManifests: () => [fakeAdapter.manifest],
      listKinds: () => ['antigravity'],
      async catalog() { return [] },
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
      botsRootDir
    })
    return {
      botService, storage, eventBus, sessionService, agentSupervisor, spawnedCalls, modeConfigsBySession,
      tmpDir, binDir, dbPath
    }
  }

  it('uses Bot default as initial permission tier and allows unconstrained live & post-wake switching on Bot and Worker sessions', async () => {
    const { botService, storage, agentSupervisor, sessionService, modeConfigsBySession, tmpDir } = await setup()
    try {
      const created = await botService.create({ name: 'Policy', agentKind: 'antigravity' })
      if (!created.ok) throw Error(created.error.message)
      const bot = created.value
      await botService.update({ ...bot, safetyMode: 'default' })

      const botChatRes = await botService.createSession(bot.botId, 'Main')
      if (!botChatRes.ok) throw Error(botChatRes.error.message)
      const botChatId = botChatRes.value.sessionId
      expect((await agentSupervisor.sendTurn(botChatId, 'hello')).ok).toBe(true)
      expect(modeConfigsBySession.get(botChatId)).toBe('default')
      await agentSupervisor.waitForIdle(botChatId, { afterSeq: 0, timeoutMs: 5000 })

      // Human can freely switch Bot conversation bottom bar directly to 'bypass' (Turbo)
      expect((await agentSupervisor.setConfigOption(botChatId, 'mode', 'bypass')).ok).toBe(true)
      expect(modeConfigsBySession.get(botChatId)).toBe('bypass')
      expect((await agentSupervisor.hibernate(botChatId)).ok).toBe(true)
      modeConfigsBySession.delete(botChatId)
      expect((await agentSupervisor.sendTurn(botChatId, 'still turbo')).ok).toBe(true)
      expect(modeConfigsBySession.get(botChatId)).toBe('bypass')

      // Worker starts with Bot default ('default') and human can freely switch Worker to 'bypass' with zero ceiling lock
      const worker = await agentSupervisor.createStructuredAgent({
        workspaceId: 'ws', cwd: tmpDir, kind: 'antigravity', createdByBotId: bot.botId
      })
      if (!worker.ok) throw Error(worker.error.message)
      const workerId = worker.value.sessionId
      expect(modeConfigsBySession.get(workerId)).toBe('default')
      expect((await agentSupervisor.setConfigOption(workerId, 'mode', 'bypass')).ok).toBe(true)
      expect(modeConfigsBySession.get(workerId)).toBe('bypass')
      expect((await agentSupervisor.hibernate(workerId)).ok).toBe(true)
      modeConfigsBySession.delete(workerId)
      expect((await agentSupervisor.sendTurn(workerId, 'worker turbo after wake')).ok).toBe(true)
      expect(modeConfigsBySession.get(workerId)).toBe('bypass')
    } finally {
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }
  })

  it('keeps the original engine and model per chat, including a failed first launch', async () => {
    const {botService, storage, sessionService, agentSupervisor, spawnedCalls} = await setup()
    try {
      const created = await botService.create({name:'Offline', agentKind:'missing', model:'old'})
      if (!created.ok) throw Error(created.error.message)
      const botId = created.value.botId
      expect((await botService.update({botId, name:'Ready', purpose:'test'})).ok).toBe(true)
      const old = await botService.createSession(botId)
      if (!old.ok) throw Error(old.error.message)
      expect(storage.defaults.save({scope:'bot', id:botId, version:1,
        values:{agent:'antigravity', model:'new'}})).toBe(true)
      const next = await botService.createSession(botId)
      if (!next.ok) throw Error(next.error.message)
      expect(spawnedCalls).toHaveLength(0)
      expect(await agentSupervisor.sendTurn(old.value.sessionId,'keep')).toMatchObject({ok:false,error:{code:'UNAVAILABLE'}})
      expect(sessionService.getSession(old.value.sessionId)).toMatchObject({
        status:'dormant', agentKind:'missing', launch:{model:'old'}, capabilities:expect.arrayContaining(['send'])
      })
      expect((await agentSupervisor.sendTurn(next.value.sessionId,'go')).ok).toBe(true)
      expect(spawnedCalls).toMatchObject([{sessionId:next.value.sessionId,model:'new'}])
    } finally {
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }
  })

  it('edits the profile separately from source files, the live session and user-modified instructions', async () => {
    const { botService, storage, eventBus, sessionService, agentSupervisor, spawnedCalls, dbPath } = await setup()
    try {
      const created = await botService.create({ name: 'First', agentKind: 'antigravity' })
      if (!created.ok) throw new Error(created.error.message)
      const { botId, homePath } = created.value
      const soul = path.join(homePath, 'SOUL.md')
      const memory = path.join(homePath, 'MEMORY.md')
      const doc = path.join(homePath, 'AGENTS.md')
      const custom = '  # Custom persona  \r\n\r\n'
      const editedDoc = (await fs.readFile(doc, 'utf8')) + '\nPersonal rules\n'
      await fs.writeFile(soul, custom)
      await fs.writeFile(memory, '')
      await fs.writeFile(doc, editedDoc)
      const changed: unknown[] = []
      const off = eventBus.subscribe(event => { if (event.kind === 'bot') changed.push(event.payload) })
      const input = { botId, name: '  Renamed  ', purpose: '  Manage tests ' }
      expect(await botService.update({ ...input, name: ' ' })).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } })
      expect(await botService.update({ ...input, botId: 'gone' })).toMatchObject({ error: { code: 'NOT_FOUND' } })
      const updated = await botService.update(input)
      if (!updated.ok) throw new Error(updated.error.message)
      expect(updated.value).toEqual({
        ...created.value, name: 'Renamed', purpose: 'Manage tests', updatedAtMs: expect.any(Number)
      })
      expect(updated.value.updatedAtMs).toBeGreaterThan(created.value.updatedAtMs)
      expect(await botService.update(input)).toEqual(updated)
      off()
      expect(changed).toEqual([{ type: 'bot.updated', bot: updated.value }])
      const reader = createSqliteStorage(dbPath)
      try {
        expect(reader.getBot!(botId)).toEqual(updated.value)
      } finally {
        reader.close()
      }
      expect(spawnedCalls).toHaveLength(0)
      expect(sessionService.listSessions()).toHaveLength(0)
      expect(await botService.getMemory(botId)).toMatchObject({ value: { soulMarkdown: custom, memoryMarkdown: '' } })
      expect(await fs.readFile(memory, 'utf8')).toBe('')

      // Interleave the slower disk operation with a profile edit, then removal.
      const [save, clear] = await Promise.all([
        botService.setMemory({ botId, memoryMarkdown: '  New memory  ' }),
        botService.update({ ...input, purpose: '' })
      ])
      expect(save).toMatchObject({ value: { soulMarkdown: custom, memoryMarkdown: '  New memory  ' } })
      expect(clear.ok).toBe(true)
      expect(botService.get(botId)).toMatchObject({ name: 'Renamed', purpose: '' })
      expect(await fs.readFile(soul, 'utf8')).toBe(custom)
      expect(await fs.readFile(doc, 'utf8')).toBe(editedDoc)
      expect(await fs.readFile(path.join(homePath, 'CLAUDE.md'), 'utf8')).toContain('New memory')
      const [removed, late] = await Promise.all([botService.remove(botId), botService.update(input)])
      expect(removed.ok).toBe(true)
      expect(late).toMatchObject({ error: { code: 'NOT_FOUND' } })
      expect(botService.get(botId)).toBeUndefined()
    } finally {
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }
  })

  it('creates multiple bots with isolated SOUL.md/MEMORY.md homes, injects HARBOR_BOT_ID + auto safety mode, and orchestrates child sessions into hibernation', async () => {
    const { botService, storage, sessionService, agentSupervisor, spawnedCalls, modeConfigsBySession, tmpDir, binDir } =
      await setup()
    try {
      // 1. Create two distinct Bots (Multi-Bot)
      const botARes = await botService.create({
        name: 'Architecture Bot',
        purpose: 'Guard layered module boundaries',
        agentKind: 'antigravity'
      })
      const botBRes = await botService.create({
        name: 'QA Bot',
        purpose: 'Run test suites in project sessions',
        agentKind: 'antigravity'
      })

      expect(botARes.ok).toBe(true)
      expect(botBRes.ok).toBe(true)
      if (!botARes.ok || !botBRes.ok) return

      const botA = botARes.value
      const botB = botBRes.value
      expect(botService.list()).toHaveLength(2)
      expect(botA.botId).not.toBe(botB.botId)

      expect(spawnedCalls).toHaveLength(0)
      const first = await botService.createSession(botA.botId)
      const other = await botService.createSession(botB.botId)
      if (!first.ok || !other.ok) throw Error('Failed to create conversations')
      expect(spawnedCalls).toHaveLength(0)
      expect((await agentSupervisor.sendTurn(first.value.sessionId,'hello')).ok).toBe(true)
      // Verify Bot Home files & injected env + fail-safe default safety mode (unconfigured Antigravity converges to default)
      const botASpawn = spawnedCalls.find((c) => c.sessionId === first.value.sessionId)
      expect(botASpawn?.workspaceId).toBe(BOT_WORKSPACE_ID)
      expect(botASpawn?.env?.HARBOR_BOT_ID).toBe(botA.botId)
      expect(botASpawn?.env?.HARBOR_HOME).toBe(tmpDir)
      expect(botASpawn?.env?.PATH?.startsWith(`${binDir}${path.delimiter}`)).toBe(true)
      expect(modeConfigsBySession.get(first.value.sessionId)).toBe('default')

      const agentsDoc = await fs.readFile(path.join(botA.homePath, 'AGENTS.md'), 'utf8')
      expect(agentsDoc).toContain('harbor session child start')
      expect(agentsDoc).toContain('Delegate project edits and tests to local children by default')
      expect(agentsDoc).toContain('Verify results, tests and risks against acceptance criteria')
      expect(agentsDoc).toContain('harbor session dispatch bots')
      expect(agentsDoc).toContain('Guard layered module boundaries')

      // 2. Simulate Bot A editing MEMORY.md directly on disk & verify getMemory syncs instruction files
      await fs.writeFile(
        path.join(botA.homePath, 'MEMORY.md'),
        '# Architecture Bot — Long-Term Memory\n\n- Always compose UI from frontend/design-system.\n',
        'utf8'
      )
      await fs.writeFile(
        path.join(botA.homePath, 'memory', 'ui-rules.md'),
        '# UI Rules\nUse Radix primitives.\n',
        'utf8'
      )

      const memRes = await botService.getMemory(botA.botId)
      expect(memRes.ok).toBe(true)
      if (!memRes.ok) return
      expect(memRes.value.memoryMarkdown).toContain('frontend/design-system')
      expect(memRes.value.noteFiles).toEqual(['ui-rules.md'])

      const updatedAgentsDoc = await fs.readFile(path.join(botA.homePath, 'AGENTS.md'), 'utf8')
      expect(updatedAgentsDoc).toContain('Always compose UI from frontend/design-system.')
      expect(updatedAgentsDoc).toContain('UI Rules')

      const geminiDoc = await fs.readFile(path.join(botA.homePath, 'GEMINI.md'), 'utf8')
      expect(geminiDoc).toContain('Use the configured permissions')
      expect(geminiDoc).not.toContain('Always compose UI from frontend/design-system.')

      // 3. Bot A orchestrates a child session in a project, waits for turn completion, and hibernates it
      const projectCwd = path.join(tmpDir, 'project-alpha')
      await fs.mkdir(projectCwd, { recursive: true })

      const chat = await botService.createSession(botA.botId, 'Review')
      expect(chat.ok).toBe(true)
      if (!chat.ok) return
      const parent = chat.value.sessionId
      expect(parent).not.toBe(first.value.sessionId)
      expect(chat.value).toMatchObject({ title: 'Review', botId: botA.botId, cwd: botA.homePath })
      expect(botASpawn?.env?.HARBOR_BOT_SESSION_ID).toBe(first.value.sessionId)
      expect((await agentSupervisor.sendTurn(parent,'hello')).ok).toBe(true)
      expect(spawnedCalls.find(s => s.sessionId === parent)?.env?.HARBOR_BOT_SESSION_ID).toBe(parent)
      expect((await botService.remove(botA.botId)).ok).toBe(false)
      expect((await botService.createSession('missing')).ok).toBe(false)
      const childRes = await agentSupervisor.createStructuredAgent({
        workspaceId: 'ws_alpha',
        cwd: projectCwd,
        kind: 'antigravity',
        title: 'Inspect alpha repo',
        initialPrompt: 'Summarize package layout',
        createdByBotId: botA.botId, createdBySessionId: parent,
        defaultSafetyMode: 'auto'
      })
      expect(childRes.ok).toBe(true)
      if (!childRes.ok) return

      expect(childRes.value.createdByBotId).toBe(botA.botId)
      expect(modeConfigsBySession.get(childRes.value.sessionId)).toBe('auto')

      const waitRes = await agentSupervisor.waitForIdle(childRes.value.sessionId, {
        afterSeq: 0,
        timeoutMs: 5000
      })
      expect(waitRes.ok).toBe(true)
      if (!waitRes.ok) return
      expect(waitRes.value.assistantReply).toContain('Summarize package layout')
      expect(waitRes.value.status).toBe('idle')

      const hibRes = await agentSupervisor.hibernate(childRes.value.sessionId)
      expect(hibRes.ok).toBe(true)
      if (!hibRes.ok) return
      expect(hibRes.value.status).toBe('dormant')

      // 4. Remove Bot B and ensure Bot A + its child session remain intact
      expect((await sessionService.deleteSession(other.value.sessionId, true)).ok).toBe(false)
      expect((await sessionService.archiveSession(other.value.sessionId)).ok).toBe(true)
      const rmRes = await botService.remove(botB.botId)
      expect(rmRes.ok).toBe(true)
      expect(botService.list().map((b) => b.botId)).toEqual([botA.botId])
      expect(sessionService.getSession(other.value.sessionId)?.management).toBe('archived')
      expect((await sessionService.restoreSession(other.value.sessionId)).ok).toBe(false)
      expect((await sessionService.archiveSession(parent)).ok).toBe(true)
      expect((await sessionService.restoreSession(parent)).ok).toBe(true)
      expect((await sessionService.archiveSession(parent)).ok).toBe(true)
      expect((await sessionService.archiveSession(first.value.sessionId)).ok).toBe(true)
      expect((await botService.remove(botA.botId)).ok).toBe(true)
      expect((await sessionService.restoreSession(parent)).ok).toBe(false)
      expect((await sessionService.deleteSession(parent, true)).ok).toBe(true)
      expect(sessionService.getSession(childRes.value.sessionId)?.createdBySessionId).toBe(parent)
      expect(sessionService.getSession(childRes.value.sessionId)).toMatchObject({
        status: 'dormant', management: 'archived', createdByBotId: botA.botId
      })
      expect(storage.listAgentEvents(childRes.value.sessionId).length).toBeGreaterThan(0)
    } finally {
      await agentSupervisor.dispose()
      sessionService.dispose()
      storage.close()
    }
  })
})
