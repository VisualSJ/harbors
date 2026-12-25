import { open, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import {
  sanitizeComposerCommands,
  type AgentComposerCommand,
  type AgentKind
} from '@harbor/contracts'

const MAX_MD_BYTES = 32 * 1024
const MAX_DIR_ENTRIES = 200

export interface DiscoverComposerCommandsInput {
  readonly agentKind: AgentKind | string
  readonly cwd?: string
  readonly userHomeDir?: string
  readonly protocolCommands?: readonly AgentComposerCommand[]
}

interface ParsedMarkdownMeta {
  readonly name?: string
  readonly description?: string
  readonly argumentHint?: string
  readonly body: string
}

export function parseMarkdownCommandMeta(raw: string): ParsedMarkdownMeta {
  const normalized = raw.replace(/\r\n/g, '\n')
  let body = normalized
  let name: string | undefined
  let description: string | undefined
  let argumentHint: string | undefined

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4)
    if (endIdx !== -1) {
      const fm = normalized.slice(4, endIdx)
      body = normalized.slice(endIdx + 4).replace(/^\n+/, '')
      for (const line of fm.split('\n')) {
        const colon = line.indexOf(':')
        if (colon <= 0) continue
        const key = line.slice(0, colon).trim().toLowerCase()
        const val = line
          .slice(colon + 1)
          .trim()
          .replace(/^['"]|['"]$/g, '')
          .trim()
        if (!val) continue
        if (key === 'name') name = val
        else if (key === 'description' || key === 'summary') description = val
        else if (key === 'argument-hint' || key === 'argument_hint' || key === 'argumenthint')
          argumentHint = val
      }
    }
  }

  if (!description) {
    const firstLine = body
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#') && !l.startsWith('```'))
    if (firstLine) {
      description = firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    body: body.trim()
  }
}

async function readBoundedUtf8(filePath: string): Promise<string | null> {
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(MAX_MD_BYTES)
    const { bytesRead } = await handle.read(buf, 0, MAX_MD_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function scanSkillDirectories(
  skillsRoot: string,
  trigger: '/' | '$',
  source: 'workspace' | 'user'
): Promise<readonly AgentComposerCommand[]> {
  let entries
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const results: AgentComposerCommand[] = []
  for (const entry of entries.slice(0, MAX_DIR_ENTRIES)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.')) continue
    const skillMd = join(skillsRoot, entry.name, 'SKILL.md')
    const content = await readBoundedUtf8(skillMd)
    if (content === null) continue
    const meta = parseMarkdownCommandMeta(content)
    results.push({
      name: meta.name || entry.name,
      trigger,
      kind: 'skill',
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      source
    })
  }
  return results
}

async function scanMarkdownCommandTree(
  commandsRoot: string,
  options: {
    readonly trigger: '/' | '$'
    readonly kind: 'command' | 'prompt'
    readonly source: 'workspace' | 'user'
    readonly includeTemplate?: boolean
    readonly maxDepth?: number
  },
  prefix = '',
  depth = 0
): Promise<readonly AgentComposerCommand[]> {
  let entries
  try {
    entries = await readdir(commandsRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const maxDepth = options.maxDepth ?? 2
  const results: AgentComposerCommand[] = []
  for (const entry of entries.slice(0, MAX_DIR_ENTRIES)) {
    if (entry.name.startsWith('.')) continue
    const fullPath = join(commandsRoot, entry.name)
    if (entry.isDirectory() && depth + 1 < maxDepth) {
      const nextPrefix = prefix ? `${prefix}:${entry.name}` : entry.name
      const nested = await scanMarkdownCommandTree(fullPath, options, nextPrefix, depth + 1)
      results.push(...nested)
      continue
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (extname(entry.name).toLowerCase() !== '.md') continue
    const base = basename(entry.name, extname(entry.name))
    if (!base) continue
    const content = await readBoundedUtf8(fullPath)
    if (content === null) continue
    const meta = parseMarkdownCommandMeta(content)
    const cmdName = prefix ? `${prefix}:${meta.name || base}` : (meta.name || base)
    results.push({
      name: cmdName,
      trigger: options.trigger,
      kind: options.kind,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.argumentHint ? { argumentHint: meta.argumentHint } : {}),
      ...(options.includeTemplate && meta.body ? { template: meta.body } : {}),
      source: options.source
    })
  }
  return results
}

const COLD_FALLBACK_COMMANDS: Readonly<Record<string, readonly AgentComposerCommand[]>> = {
  antigravity: [
    { name: 'plan', trigger: '/', kind: 'command', description: 'Create a step-by-step plan before executing', source: 'protocol' },
    { name: 'compact', trigger: '/', kind: 'command', description: 'Compact conversation context window', source: 'protocol' },
    { name: 'goal', trigger: '/', kind: 'command', description: 'Run a thorough autonomous goal loop', source: 'protocol' },
    { name: 'learn', trigger: '/', kind: 'command', description: 'Persist learned workflow preferences', source: 'protocol' },
    { name: 'boost', trigger: '/', kind: 'command', description: 'Deep multi-angle reasoning & verification', source: 'protocol' }
  ],
  claude: [
    { name: 'compact', trigger: '/', kind: 'command', description: 'Compact conversation history and free context', source: 'protocol' },
    { name: 'clear', trigger: '/', kind: 'command', description: 'Clear current conversation context', source: 'protocol' },
    { name: 'init', trigger: '/', kind: 'command', description: 'Initialize project CLAUDE.md instructions', source: 'protocol' },
    { name: 'review', trigger: '/', kind: 'command', description: 'Review recent code changes', source: 'protocol' },
    { name: 'pr-comments', trigger: '/', kind: 'command', description: 'Address pull request review comments', source: 'protocol' },
    { name: 'security-review', trigger: '/', kind: 'command', description: 'Run a security audit on modified code', source: 'protocol' }
  ]
}

export async function discoverLocalComposerCommands(
  input: DiscoverComposerCommandsInput
): Promise<readonly AgentComposerCommand[]> {
  const kind = input.agentKind
  const cwd = input.cwd?.trim() || undefined
  const home = input.userHomeDir?.trim() || homedir()
  const collected: AgentComposerCommand[] = []

  if (kind === 'codex') {
    // Non-interactive codex exec --json does not accept pure TUI slash commands.
    // Expose workspace & user Skills ($skill-name) and Custom Prompts (~/.codex/prompts/*.md).
    const tasks: Promise<readonly AgentComposerCommand[]>[] = []
    if (cwd) {
      tasks.push(
        scanSkillDirectories(join(cwd, '.agents', 'skills'), '$', 'workspace'),
        scanSkillDirectories(join(cwd, '.codex', 'skills'), '$', 'workspace'),
        scanMarkdownCommandTree(join(cwd, '.codex', 'prompts'), {
          trigger: '/',
          kind: 'prompt',
          source: 'workspace',
          includeTemplate: true,
          maxDepth: 1
        })
      )
    }
    if (home) {
      tasks.push(
        scanSkillDirectories(join(home, '.codex', 'skills'), '$', 'user'),
        scanSkillDirectories(join(home, '.agents', 'skills'), '$', 'user'),
        scanMarkdownCommandTree(join(home, '.codex', 'prompts'), {
          trigger: '/',
          kind: 'prompt',
          source: 'user',
          includeTemplate: true,
          maxDepth: 1
        })
      )
    }
    for (const group of await Promise.all(tasks)) {
      collected.push(...group)
    }
    return sanitizeComposerCommands(collected)
  }

  const protocol =
    input.protocolCommands && input.protocolCommands.length > 0
      ? input.protocolCommands
      : (COLD_FALLBACK_COMMANDS[kind] ?? [])
  collected.push(...protocol)

  const tasks: Promise<readonly AgentComposerCommand[]>[] = []
  if (kind === 'claude') {
    if (cwd) {
      tasks.push(
        scanMarkdownCommandTree(join(cwd, '.claude', 'commands'), {
          trigger: '/',
          kind: 'command',
          source: 'workspace',
          maxDepth: 2
        }),
        scanSkillDirectories(join(cwd, '.claude', 'skills'), '/', 'workspace'),
        scanSkillDirectories(join(cwd, '.agents', 'skills'), '/', 'workspace')
      )
    }
    if (home) {
      tasks.push(
        scanMarkdownCommandTree(join(home, '.claude', 'commands'), {
          trigger: '/',
          kind: 'command',
          source: 'user',
          maxDepth: 2
        }),
        scanSkillDirectories(join(home, '.claude', 'skills'), '/', 'user'),
        scanSkillDirectories(join(home, '.agents', 'skills'), '/', 'user')
      )
    }
  } else {
    // antigravity, acp, or custom structured ACP plugins
    if (cwd) {
      tasks.push(
        scanSkillDirectories(join(cwd, '.agents', 'skills'), '/', 'workspace'),
        scanSkillDirectories(join(cwd, '.agent', 'skills'), '/', 'workspace'),
        scanSkillDirectories(join(cwd, '.gemini', 'skills'), '/', 'workspace')
      )
    }
    if (home) {
      tasks.push(
        scanSkillDirectories(join(home, '.agents', 'skills'), '/', 'user'),
        scanSkillDirectories(join(home, '.gemini', 'skills'), '/', 'user'),
        scanSkillDirectories(join(home, '.gemini', 'config', 'skills'), '/', 'user'),
        scanSkillDirectories(join(home, '.gemini', 'antigravity', 'skills'), '/', 'user')
      )
    }
  }

  for (const group of await Promise.all(tasks)) {
    collected.push(...group)
  }
  return sanitizeComposerCommands(collected)
}

export function createComposerCommandCache(userHomeDir?: string) {
  const protocolByKind = new Map<string, readonly AgentComposerCommand[]>()

  return {
    recordProtocolCommands(kind: string | null | undefined, commands: readonly AgentComposerCommand[]) {
      if (!kind) return
      const sanitized = sanitizeComposerCommands(commands)
      if (sanitized.length > 0) {
        protocolByKind.set(kind, sanitized)
      }
    },
    getCachedProtocolCommands(kind: string | null | undefined): readonly AgentComposerCommand[] | undefined {
      return kind ? protocolByKind.get(kind) : undefined
    },
    clearKind(kind: string | null | undefined): void {
      if (kind) {
        protocolByKind.delete(kind)
      }
    },
    clear(): void {
      protocolByKind.clear()
    },
    async discover(params: {
      readonly agentKind: string
      readonly cwd?: string
      readonly sessionCommands?: readonly AgentComposerCommand[]
    }): Promise<readonly AgentComposerCommand[]> {
      const protocolCommands =
        params.sessionCommands && params.sessionCommands.length > 0
          ? params.sessionCommands
          : protocolByKind.get(params.agentKind)
      return discoverLocalComposerCommands({
        agentKind: params.agentKind,
        cwd: params.cwd,
        userHomeDir,
        protocolCommands
      })
    }
  }
}
