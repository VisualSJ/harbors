import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHarborError, err, ok } from '@harbor/contracts'
import type {
  AgentKind,
  BotId,
  BotMemorySnapshot,
  BotRecord,
  IEventBus,
  ISessionStorage,
  SessionRecord,
  Result
} from '@harbor/contracts'
import type { IAgentSupervisor } from '../../agent-supervisor/index.js'
import type { ISessionService } from '../../session/index.js'

export const BOT_WORKSPACE_ID = '__harbor_bots__'

export interface BotServiceOptions {
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly agentSupervisor: IAgentSupervisor
  readonly botsRootDir: string
}

export interface CreateBotInput {
  readonly name: string
  readonly purpose?: string
  readonly agentKind: AgentKind
  readonly model?: string
}

export type UpdateBotInput = Pick<BotRecord, 'botId' | 'name' | 'purpose'>

export interface UpdateBotMemoryInput {
  readonly botId: BotId
  readonly soulMarkdown?: string
  readonly memoryMarkdown?: string
}

export interface IBotService {
  list(): readonly BotRecord[]
  get(botId: BotId): BotRecord | undefined
  create(input: CreateBotInput): Promise<Result<BotRecord>>
  createSession(botId: BotId, title?: string): Promise<Result<SessionRecord>>
  update(input: UpdateBotInput): Promise<Result<BotRecord>>
  remove(botId: BotId): Promise<Result<void>>
  getMemory(botId: BotId): Promise<Result<BotMemorySnapshot>>
  setMemory(input: UpdateBotMemoryInput): Promise<Result<BotMemorySnapshot>>
}

function buildStarterSoul(name: string, purpose: string): string {
  return [
    `# ${name}`,
    '',
    '## Role & Responsibilities',
    purpose.trim() || 'Coordinate development tasks across projects, retain long-term context, and keep project sessions clean.',
    '',
    '## Working Style',
    '- Be concise, accurate, and proactive.',
    '- Keep lasting user preferences, architectural conventions, and project decisions updated in `MEMORY.md`.',
    '- Delegate concrete project code inspections, edits, and tests to project sessions via the `harbor` CLI, then hibernate finished project sessions.'
  ].join('\n')
}

function buildStarterMemory(name: string): string {
  return [
    `# ${name} — Long-Term Memory`,
    '',
    '## User Preferences & Conventions',
    '- (Record durable coding preferences, tooling choices, and workflow rules here.)',
    '',
    '## Project Notes & Takeaways',
    '- (Record key project facts, architecture decisions, and lessons learned here; place detailed topic notes in `memory/<topic>.md`.)'
  ].join('\n')
}

function buildAgentInstructionDoc(
  name: string,
  botId: string,
  soulMarkdown: string,
  memoryMarkdown: string
): string {
  return [
    `# Harbors Bot Instructions — ${name} (${botId})`,
    '',
    'You are a persistent **Harbors Bot** living in your own dedicated Bot Home directory.',
    'You own long-term memory across conversations and orchestrate sessions inside registered projects using the `harbor` CLI.',
    '',
    '## 1. Long-Term Memory Protocol',
    '- Your identity and responsibilities live in `./SOUL.md`.',
    '- Your durable memory index lives in `./MEMORY.md` (with optional detailed topic notes under `./memory/*.md`).',
    '- **Always read `./MEMORY.md` before acting on past conventions**, and **update `./MEMORY.md` directly** whenever your owner shares a lasting preference, rule, or important project conclusion.',
    '',
    '## 2. Orchestrating Project Sessions via `harbor` CLI',
    'Do NOT modify project repositories directly from your Bot Home without checking projects first. Use the `harbor` CLI (already on your `PATH`) to inspect projects and start, message, inspect, or hibernate project sessions:',
    '',
    '> **Sandbox note**: `harbor` lives in `~/.harbor/bin/harbor` and connects to `~/.harbor/run/daemon.sock` outside your Bot Home directory. If your shell tool executes inside a workspace-restricted sandbox (for example, `run_command` with `BypassSandbox`), **always run `harbor` commands with `BypassSandbox: true` on the first try** so they do not fail with `operation not permitted: harbor` (exit code 127) and require a retry.',
    '',
    '1. **List registered projects**:',
    '   ```sh',
    '   harbor project list --json',
    '   ```',
    '2. **Start a worker session in a project and wait for its result** (automatically runs in `auto` safety mode and tags the session under you):',
    '   ```sh',
    "   harbor session start --project '<workspaceNameOrId>' --kind antigravity --title '<short task title>' --prompt '<clear task instructions>' --wait --json",
    '   ```',
    '3. **Send a follow-up instruction to an existing or hibernated project session**:',
    '   ```sh',
    "   harbor session send --id '<sessionId>' --prompt '<follow-up instructions>' --wait --json",
    '   ```',
    '4. **Inspect project sessions or read a session summary**:',
    '   ```sh',
    "   harbor session list --project '<workspaceNameOrId>' --json",
    "   harbor session read --id '<sessionId>' --json",
    '   ```',
    '5. **Clean up / finish rule (MANDATORY)**:',
    '   Once a project session has completed its task and you have verified its output, **hibernate it** so background process memory is freed while preserving its full chat transcript for the user:',
    '   ```sh',
    "   harbor session hibernate --id '<sessionId>' --json",
    '   ```',
    '',
    '---',
    '',
    '## Current `SOUL.md`',
    '',
    soulMarkdown.trim(),
    '',
    '---',
    '',
    '## Current `MEMORY.md`',
    '',
    memoryMarkdown.trim(),
    ''
  ].join('\n')
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return
    throw cause
  }
}

function generated(doc: string): string {
  const hash = createHash('sha256').update(doc).digest('hex')
  return doc + `<!-- Harbors generated: ${hash} -->\n`
}

// Only replace our own unchanged output. Before checksums, an exact match with
// the previous source snapshot also identifies an unmodified generated file.
async function syncInstructions(homePath: string, doc: string, previous = doc) {
  const output = generated(doc)
  for (const name of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
    const file = path.join(homePath, name)
    const current = await readOptional(file)
    if (current === output) continue
    if (current !== undefined && current !== previous) {
      const marker = current.lastIndexOf('<!-- Harbors generated: ')
      if (marker < 0 || generated(current.slice(0, marker)) !== current) continue
    }
    await writeFile(file, output, 'utf8')
  }
}

async function readMemory(bot: BotRecord): Promise<BotMemorySnapshot> {
  const [soul, memory, notes] = await Promise.all([
    readOptional(path.join(bot.homePath, 'SOUL.md')),
    readOptional(path.join(bot.homePath, 'MEMORY.md')),
    readdir(path.join(bot.homePath, 'memory')).catch(() => [] as string[])
  ])
  return {
    botId: bot.botId, soulMarkdown: soul ?? '', memoryMarkdown: memory ?? '',
    noteFiles: notes.filter(f => f.endsWith('.md')).sort()
  }
}

function instructions(bot: BotRecord, snapshot: BotMemorySnapshot) {
  return buildAgentInstructionDoc(bot.name, bot.botId, snapshot.soulMarkdown, snapshot.memoryMarkdown)
}

export function createBotService(options: BotServiceOptions): IBotService {
  const { storage, eventBus, sessionService, agentSupervisor, botsRootDir } = options
  const fallbackBots = new Map<BotId, BotRecord>()

  const storeUpsert = (bot: BotRecord): void => {
    if (storage.upsertBot) {
      storage.upsertBot(bot)
    } else {
      fallbackBots.set(bot.botId, bot)
    }
  }

  const storeGet = (botId: BotId): BotRecord | undefined =>
    storage.getBot ? storage.getBot(botId) : fallbackBots.get(botId)

  const storeList = (): readonly BotRecord[] =>
    storage.listBots ? storage.listBots() : [...fallbackBots.values()]

  const storeDelete = (botId: BotId): void => {
    if (storage.deleteBot) {
      storage.deleteBot(botId)
    } else {
      fallbackBots.delete(botId)
    }
  }

  // A slow file write must not restore stale metadata or resurrect a removed Bot.
  const pending = new Map<BotId, Promise<void>>()
  async function withBot<T>(
    id: BotId, action: (bot: BotRecord) => Promise<Result<T>>
  ): Promise<Result<T>> {
    const turn = (pending.get(id) ?? Promise.resolve()).then(async () => {
      const bot = storeGet(id)
      if (!bot) return err(createHarborError('NOT_FOUND', `Bot not found: ${id}`))
      return action(bot)
    })
    const done = turn.then(() => {}, () => {})
    pending.set(id, done)
    try {
      return await turn
    } catch (cause) {
      return err(createHarborError('INTERNAL', cause instanceof Error ? cause.message : String(cause)))
    } finally {
      if (pending.get(id) === done) pending.delete(id)
    }
  }

  function publishUpdate(bot: BotRecord): BotRecord {
    const updated = { ...bot, updatedAtMs: Math.max(Date.now(), bot.updatedAtMs + 1) }
    storeUpsert(updated)
    eventBus.publish({ kind: 'bot', payload: { type: 'bot.updated', bot: updated } })
    return updated
  }

  return {
    list(): readonly BotRecord[] {
      return storeList()
    },

    get(botId: BotId): BotRecord | undefined {
      return storeGet(botId)
    },

    async create(input: CreateBotInput): Promise<Result<BotRecord>> {
      const name = input.name.trim()
      if (!name) {
        return err(createHarborError('INVALID_ARGUMENT', 'Bot name must not be empty'))
      }
      const purpose =
        input.purpose?.trim() ||
        'Maintain long-term project memory and coordinate project sessions.'

      const botId: BotId = `bot_${randomUUID().slice(0, 8)}`
      const homePath = path.join(botsRootDir, botId)
      const soulMarkdown = buildStarterSoul(name, purpose)
      const memoryMarkdown = buildStarterMemory(name)

      try {
        await mkdir(path.join(homePath, 'memory'), { recursive: true })
        await writeFile(path.join(homePath, 'SOUL.md'), soulMarkdown + '\n', { flag: 'wx' })
        await writeFile(path.join(homePath, 'MEMORY.md'), memoryMarkdown + '\n', { flag: 'wx' })
        await syncInstructions(homePath, buildAgentInstructionDoc(name, botId, soulMarkdown, memoryMarkdown))
      } catch (fsErr) {
        const msg = fsErr instanceof Error ? fsErr.message : String(fsErr)
        return err(createHarborError('INTERNAL', `Failed to initialize Bot Home: ${msg}`))
      }

      const sessionRes = await agentSupervisor.createStructuredAgent({
        workspaceId: BOT_WORKSPACE_ID,
        cwd: homePath,
        kind: input.agentKind,
        title: name,
        model: input.model,
        botId,
        defaultSafetyMode: 'auto'
      })

      if (!sessionRes.ok) {
        await rm(homePath, { recursive: true, force: true }).catch(() => {})
        return sessionRes
      }

      const now = Date.now()
      const bot: BotRecord = {
        botId,
        name,
        purpose,
        agentKind: input.agentKind,
        homePath,
        mainSessionId: sessionRes.value.sessionId,
        createdAtMs: now,
        updatedAtMs: now
      }

      storeUpsert(bot)
      eventBus.publish({
        kind: 'bot',
        payload: { type: 'bot.created', bot }
      })

      return ok(bot)
    },

    update(input) {
      return withBot(input.botId, async existing => {
        const name = input.name.trim()
        if (!name) return err(createHarborError('INVALID_ARGUMENT', 'Bot name must not be empty'))
        const purpose = input.purpose.trim()
        if (existing.name === name && existing.purpose === purpose) return ok(existing)
        // Profile metadata is independent of the live session and user-authored persona.
        return ok(publishUpdate({ ...existing, name, purpose }))
      })
    },

    createSession(botId, title) {
      return withBot(botId, bot => {
        const count = sessionService.listSessions(BOT_WORKSPACE_ID).filter(s => s.botId === botId).length
        return agentSupervisor.createStructuredAgent({
          workspaceId: BOT_WORKSPACE_ID, cwd: bot.homePath, kind: bot.agentKind, botId,
          title: title?.trim() || '#' + (count + 1)
        })
      })
    },

    remove(botId) {
      return withBot(botId, async existing => {
        if (sessionService.listSessions().some(s => s.botId === botId &&
            s.sessionId !== existing.mainSessionId && s.management !== 'archived')) {
          return err(createHarborError('CONFLICT', 'Archive the other Bot conversations first'))
        }
        const archived = await sessionService.archiveBotMain(existing.mainSessionId, botId, () => storeDelete(botId))
        if (!archived.ok) return archived
        await rm(existing.homePath, { recursive: true, force: true }).catch(() => {})
        eventBus.publish({ kind: 'bot', payload: { type: 'bot.removed', botId } })
        return ok(undefined)
      })
    },

    getMemory(botId) {
      return withBot(botId, async bot => {
        const snapshot = await readMemory(bot)
        // A Bot may edit the source files directly. Refresh derived CLI instructions only.
        await syncInstructions(bot.homePath, instructions(bot, snapshot)).catch(() => {})
        return ok(snapshot)
      })
    },

    setMemory(input) {
      return withBot(input.botId, async bot => {
        const before = await readMemory(bot)
        if (input.soulMarkdown !== undefined) {
          await writeFile(path.join(bot.homePath, 'SOUL.md'), input.soulMarkdown, 'utf8')
        }
        if (input.memoryMarkdown !== undefined) {
          await writeFile(path.join(bot.homePath, 'MEMORY.md'), input.memoryMarkdown, 'utf8')
        }
        const after = await readMemory(bot)
        await syncInstructions(bot.homePath, instructions(bot, after), instructions(bot, before))
        publishUpdate(bot)
        return ok(after)
      })
    }
  }
}
