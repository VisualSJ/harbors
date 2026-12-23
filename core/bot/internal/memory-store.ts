import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHarborError, err, ok } from '@harbor/contracts'
import type {
  BotId,
  BotMemoryNoteSummary,
  BotMemorySnapshot,
  BotRecord,
  Result,
  SyncBotInstructionsOptions,
  UpdateBotMemoryInput
} from '@harbor/contracts'
import {
  buildLayeredInstructionFiles,
  DEFAULT_MAX_INDEXED_NOTES,
  DEFAULT_MEMORY_MAX_CHARS,
  DEFAULT_MEMORY_MAX_LINES,
  INSTRUCTION_FILES,
  normalizeInlineHeading,
  type InstructionFileName
} from './instruction-builder.js'

const GENERATED_MARKER_PREFIX = '<!-- Harbors generated: '
const NOTE_HEAD_MAX_BYTES = 512

export interface BotMemoryStoreOptions {
  readonly globalInstructionsPath: string
  readonly maxIndexedNotes?: number
  readonly memoryMaxLines?: number
  readonly memoryMaxChars?: number
  readonly isTaskPluginEnabled?: () => boolean
}

export interface ScannedNotesResult {
  readonly noteFiles: readonly string[]
  readonly noteSummaries: readonly BotMemoryNoteSummary[]
  readonly totalNoteCount: number
}

export interface InstructionSyncOutcome {
  readonly skipped: boolean
  readonly overriddenInstructionFiles: readonly InstructionFileName[]
}

export interface BotMemoryStore {
  readAndSync(bot: BotRecord): Promise<BotMemorySnapshot>
  updateMemory(bot: BotRecord, input: UpdateBotMemoryInput): Promise<Result<BotMemorySnapshot>>
  syncInstructions(
    bot: Pick<BotRecord, 'botId' | 'name' | 'purpose' | 'homePath'>,
    options?: SyncBotInstructionsOptions
  ): Promise<InstructionSyncOutcome>
  forget(botId: BotId): void
}

export function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function signGeneratedInstruction(doc: string): string {
  const body = doc.endsWith('\n') ? doc : `${doc}\n`
  return `${body}${GENERATED_MARKER_PREFIX}${sha256(body)} -->\n`
}

export function isManagedGeneratedFile(current: string, legacyExpectedDoc?: string): boolean {
  if (legacyExpectedDoc !== undefined && current === legacyExpectedDoc) {
    return true
  }
  const marker = current.lastIndexOf(GENERATED_MARKER_PREFIX)
  if (marker < 0) return false
  const body = current.slice(0, marker)
  return current === `${body}${GENERATED_MARKER_PREFIX}${sha256(body)} -->\n`
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  const base = path.basename(filePath)
  const tmpPath = path.join(dir, `.${base}.tmp-${process.pid}-${randomUUID()}`)
  try {
    await writeFile(tmpPath, content, 'utf8')
    await rename(tmpPath, filePath)
  } catch (cause) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw cause
  }
}

async function readOptionalUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw cause
  }
}

async function statStamp(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath, { bigint: true })
    return `1:${info.ino}:${info.size}:${info.mtimeNs}`
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return '0'
    throw cause
  }
}

async function readFirst512Bytes(filePath: string): Promise<string> {
  const handle = await open(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(NOTE_HEAD_MAX_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, NOTE_HEAD_MAX_BYTES, 0)
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    if (bytesRead === NOTE_HEAD_MAX_BYTES && text.endsWith('\uFFFD')) {
      text = text.replace(/\uFFFD+$/, '')
    }
    return text
  } finally {
    await handle.close()
  }
}

function extractFirstHeading(headContent: string, fallbackFileName: string): string {
  const cleaned = headContent.replace(/^\uFEFF/, '')
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /^#\s+(.+)$/.exec(trimmed)
    if (match) {
      const normalized = normalizeInlineHeading(match[1]!)
      if (normalized) return normalized
    }
    // Check subsequent lines in case the file begins with frontmatter or metadata before the first H1.
  }
  const baseName = fallbackFileName.endsWith('.md')
    ? fallbackFileName.slice(0, -3)
    : fallbackFileName
  return normalizeInlineHeading(baseName) || fallbackFileName
}

export async function scanMemoryNotes(
  homePath: string,
  maxIndexedNotes = DEFAULT_MAX_INDEXED_NOTES
): Promise<ScannedNotesResult> {
  const memoryDir = path.join(homePath, 'memory')
  let entries
  try {
    entries = await readdir(memoryDir, { withFileTypes: true })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { noteFiles: [], noteSummaries: [], totalNoteCount: 0 }
    }
    throw cause
  }

  const candidates: Array<{ readonly fileName: string; readonly filePath: string; readonly mtimeMs: number }> = []
  for (const entry of entries) {
    if (!isTopicNote(entry.name) || !entry.isFile()) {
      continue
    }
    const filePath = path.join(memoryDir, entry.name)
    try {
      const info = await stat(filePath)
      candidates.push({ fileName: entry.name, filePath, mtimeMs: info.mtimeMs })
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw cause
    }
  }

  const noteFiles = candidates.map((item) => item.fileName).sort()
  const sortedByMtime = [...candidates].sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return a.fileName.localeCompare(b.fileName)
  })

  const limit = Math.max(0, maxIndexedNotes)
  const selected = sortedByMtime.slice(0, limit)
  const noteSummaries: BotMemoryNoteSummary[] = []

  for (const item of selected) {
    let head = ''
    try {
      head = await readFirst512Bytes(item.filePath)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw cause
    }
    noteSummaries.push({
      fileName: item.fileName,
      title: extractFirstHeading(head, item.fileName),
      updatedAtMs: Math.round(item.mtimeMs)
    })
  }

  return {
    noteFiles,
    noteSummaries,
    totalNoteCount: candidates.length
  }
}

async function computeSyncFingerprint(
  bot: Pick<BotRecord, 'botId' | 'name' | 'purpose' | 'homePath'>,
  globalInstructionsPath: string,
  taskPluginEnabled: boolean
): Promise<string> {
  const memoryDir = path.join(bot.homePath, 'memory')
  const [soulStamp, memoryStamp, globalStamp, memoryDirStamp, ...instructionStamps] =
    await Promise.all([
      statStamp(path.join(bot.homePath, 'SOUL.md')),
      statStamp(path.join(bot.homePath, 'MEMORY.md')),
      statStamp(globalInstructionsPath),
      statStamp(memoryDir),
      ...INSTRUCTION_FILES.map((name) => statStamp(path.join(bot.homePath, name)))
    ])

  const noteStamps: string[] = []
  try {
    const entries = await readdir(memoryDir, { withFileTypes: true })
    const valid = entries
      .filter((entry) => !entry.name.startsWith('.') && entry.name.endsWith('.md') && entry.isFile())
      .map((entry) => entry.name)
      .sort()
    const stats = await Promise.all(
      valid.map(async (name) => `${name}=${await statStamp(path.join(memoryDir, name))}`)
    )
    noteStamps.push(...stats)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
  }

  return JSON.stringify([
    bot.name,
    bot.purpose,
    taskPluginEnabled,
    soulStamp,
    memoryStamp,
    globalStamp,
    memoryDirStamp,
    instructionStamps,
    noteStamps
  ])
}

export function createBotMemoryStore(options: BotMemoryStoreOptions): BotMemoryStore {
  const maxIndexedNotes = options.maxIndexedNotes ?? DEFAULT_MAX_INDEXED_NOTES
  const memoryMaxLines = options.memoryMaxLines ?? DEFAULT_MEMORY_MAX_LINES
  const memoryMaxChars = options.memoryMaxChars ?? DEFAULT_MEMORY_MAX_CHARS
  const taskPluginEnabled = () => Boolean(options.isTaskPluginEnabled?.())

  const lastSyncByBot = new Map<
    BotId,
    { readonly fingerprint: string; readonly overriddenInstructionFiles: readonly InstructionFileName[] }
  >()

  async function syncWithSources(
    bot: Pick<BotRecord, 'botId' | 'name' | 'purpose' | 'homePath'>,
    sources: {
      readonly soulMarkdown: string
      readonly memoryMarkdown: string
      readonly globalMarkdown?: string
      readonly notes: ScannedNotesResult
    },
    legacyDocs?: Partial<Record<InstructionFileName, string>>
  ): Promise<readonly InstructionFileName[]> {
    const enabledTask = taskPluginEnabled()
    const docs = buildLayeredInstructionFiles({
      botId: bot.botId,
      name: bot.name,
      purpose: bot.purpose,
      globalMarkdown: sources.globalMarkdown,
      soulMarkdown: sources.soulMarkdown,
      memoryMarkdown: sources.memoryMarkdown,
      noteSummaries: sources.notes.noteSummaries,
      totalNoteCount: sources.notes.totalNoteCount,
      memoryMaxLines,
      memoryMaxChars,
      taskPluginEnabled: enabledTask
    })

    const overridden: InstructionFileName[] = []

    for (const fileName of INSTRUCTION_FILES) {
      const filePath = path.join(bot.homePath, fileName)
      const desired = signGeneratedInstruction(docs[fileName])
      const current = await readOptionalUtf8(filePath)

      if (current === desired) {
        continue
      }
      if (current !== undefined && !isManagedGeneratedFile(current, legacyDocs?.[fileName])) {
        overridden.push(fileName)
        continue
      }
      await writeFileAtomic(filePath, desired)
    }

    const postFingerprint = await computeSyncFingerprint(bot, options.globalInstructionsPath, enabledTask)
    lastSyncByBot.set(bot.botId, {
      fingerprint: postFingerprint,
      overriddenInstructionFiles: overridden
    })

    return overridden
  }

  async function inspectOverriddenFiles(homePath: string): Promise<readonly InstructionFileName[]> {
    const overridden: InstructionFileName[] = []
    for (const fileName of INSTRUCTION_FILES) {
      const current = await readOptionalUtf8(path.join(homePath, fileName))
      if (current !== undefined && !isManagedGeneratedFile(current)) {
        overridden.push(fileName)
      }
    }
    return overridden
  }

  async function readAllSources(homePath: string) {
    const [soulRaw, memoryRaw, globalMarkdown, notes] = await Promise.all([
      readOptionalUtf8(path.join(homePath, 'SOUL.md')),
      readOptionalUtf8(path.join(homePath, 'MEMORY.md')),
      readOptionalUtf8(options.globalInstructionsPath),
      scanMemoryNotes(homePath, maxIndexedNotes)
    ])
    return {
      soulMarkdown: soulRaw ?? '',
      memoryMarkdown: memoryRaw ?? '',
      globalMarkdown,
      notes
    }
  }

  return {
    async syncInstructions(bot, syncOptions): Promise<InstructionSyncOutcome> {
      if (syncOptions?.onlyIfModified) {
        const cached = lastSyncByBot.get(bot.botId)
        if (cached) {
          const currentFingerprint = await computeSyncFingerprint(
            bot,
            options.globalInstructionsPath,
            taskPluginEnabled()
          )
          if (currentFingerprint === cached.fingerprint) {
            return {
              skipped: true,
              overriddenInstructionFiles: cached.overriddenInstructionFiles
            }
          }
        }
      }

      const sources = await readAllSources(bot.homePath)
      const overriddenInstructionFiles = await syncWithSources(bot, sources)
      return {
        skipped: false,
        overriddenInstructionFiles
      }
    },

    async readAndSync(bot): Promise<BotMemorySnapshot> {
      const sources = await readAllSources(bot.homePath)
      let overriddenInstructionFiles: readonly InstructionFileName[]
      try {
        overriddenInstructionFiles = await syncWithSources(bot, sources)
      } catch {
        overriddenInstructionFiles = await inspectOverriddenFiles(bot.homePath).catch(
          () => [] as readonly InstructionFileName[]
        )
      }
      return {
        botId: bot.botId,
        soulMarkdown: sources.soulMarkdown,
        memoryMarkdown: sources.memoryMarkdown,
        soulHash: sha256(sources.soulMarkdown),
        memoryHash: sha256(sources.memoryMarkdown),
        overriddenInstructionFiles,
        noteFiles: sources.notes.noteFiles,
        noteSummaries: sources.notes.noteSummaries
      }
    },

    async updateMemory(bot, input): Promise<Result<BotMemorySnapshot>> {
      const before = await readAllSources(bot.homePath)
      const currentSoulHash = sha256(before.soulMarkdown)
      const currentMemoryHash = sha256(before.memoryMarkdown)

      const conflictedFields: Array<'soul' | 'memory'> = []
      if (input.expectedSoulHash !== undefined && input.expectedSoulHash !== currentSoulHash) {
        conflictedFields.push('soul')
      }
      if (input.expectedMemoryHash !== undefined && input.expectedMemoryHash !== currentMemoryHash) {
        conflictedFields.push('memory')
      }
      if (conflictedFields.length > 0) {
        return err(
          createHarborError(
            'BOT_MEMORY_CONFLICT',
            `Bot memory changed on disk (${conflictedFields.join(', ')})`,
            {
              botId: bot.botId,
              conflictedFields,
              currentSoulHash,
              currentMemoryHash
            }
          )
        )
      }

      const legacyBeforeDocs = buildLayeredInstructionFiles({
        botId: bot.botId,
        name: bot.name,
        purpose: bot.purpose,
        globalMarkdown: before.globalMarkdown,
        soulMarkdown: before.soulMarkdown,
        memoryMarkdown: before.memoryMarkdown,
        noteSummaries: before.notes.noteSummaries,
        totalNoteCount: before.notes.totalNoteCount,
        memoryMaxLines,
        memoryMaxChars,
        taskPluginEnabled: taskPluginEnabled()
      })

      if (input.soulMarkdown !== undefined) {
        await writeFileAtomic(path.join(bot.homePath, 'SOUL.md'), input.soulMarkdown)
      }
      if (input.memoryMarkdown !== undefined) {
        await writeFileAtomic(path.join(bot.homePath, 'MEMORY.md'), input.memoryMarkdown)
      }

      const after = await readAllSources(bot.homePath)
      const overriddenInstructionFiles = await syncWithSources(bot, after, legacyBeforeDocs)

      return ok({
        botId: bot.botId,
        soulMarkdown: after.soulMarkdown,
        memoryMarkdown: after.memoryMarkdown,
        soulHash: sha256(after.soulMarkdown),
        memoryHash: sha256(after.memoryMarkdown),
        overriddenInstructionFiles,
        noteFiles: after.notes.noteFiles,
        noteSummaries: after.notes.noteSummaries
      })
    },

    forget(botId: BotId): void {
      lastSyncByBot.delete(botId)
    }
  }
}

function isTopicNote(name: string) {
  return name !== 'MEMORY.md' && name.length <= 100 && !name.startsWith('.') &&
    !name.includes('..') && !/[/\\\x00]/.test(name) && name.endsWith('.md')
}

function resolveBotNotePath(homePath: string, name: string): string {
  if (name === 'MEMORY.md') return path.join(homePath, 'MEMORY.md')
  if (!isTopicNote(name)) {
    throw new Error('Invalid Bot topic note file name')
  }
  return path.join(homePath, 'memory', name)
}

export async function manageBotTopicNote(
  homePath: string,
  input: {
    readonly name?: string
    readonly action: 'read' | 'save' | 'delete' | 'search'
    readonly text?: string
    readonly version?: string
  }
): Promise<{
  path: string
  files: string[]
  name: string
  text: string
  version: string
  status: string
  results?: { name: string; text: string; version: string; status: string }[]
}> {
  const requestedName = input.name ?? 'MEMORY.md'
  const requestedPath = resolveBotNotePath(homePath, requestedName)

  if (input.action === 'save') {
    const existing = await readOptionalUtf8(requestedPath)
    const currentText = existing ?? ''
    const currentVersion = sha256(currentText)
    if (existing !== undefined && input.version !== currentVersion) {
      throw new Error('Bot topic note changed on disk; reload before saving')
    }
    if (requestedName !== 'MEMORY.md') {
      await mkdir(path.join(homePath, 'memory'), { recursive: true })
    }
    await writeFileAtomic(requestedPath, input.text ?? '')
  } else if (input.action === 'delete') {
    if (requestedName === 'MEMORY.md') {
      throw new Error('MEMORY.md cannot be deleted')
    }
    const existing = await readOptionalUtf8(requestedPath)
    if (existing !== undefined) {
      if (input.version !== sha256(existing)) {
        throw new Error('Bot topic note changed on disk; reload before deleting')
      }
      await rm(requestedPath, { force: true })
    }
  }

  const scanned = await scanMemoryNotes(homePath, 200)
  const files = ['MEMORY.md', ...scanned.noteFiles]
  const activeName = input.action === 'delete' ? 'MEMORY.md' : requestedName
  const activePath = resolveBotNotePath(homePath, activeName)
  const activeText = (await readOptionalUtf8(activePath)) ?? ''

  let results: { name: string; text: string; version: string; status: string }[] | undefined
  if (input.action === 'search') {
    const needle = (input.text ?? '').trim().toLowerCase()
    results = []
    if (needle) {
      for (const fileName of files) {
        const filePath = resolveBotNotePath(homePath, fileName)
        const content = (await readOptionalUtf8(filePath)) ?? ''
        if (fileName.toLowerCase().includes(needle) || content.toLowerCase().includes(needle)) {
          results.push({
            name: fileName,
            text: content,
            version: sha256(content),
            status: 'manual'
          })
        }
      }
    }
  }

  return {
    path: activePath,
    files,
    name: activeName,
    text: activeText,
    version: sha256(activeText),
    status: 'manual',
    ...(results !== undefined ? { results } : {})
  }
}
