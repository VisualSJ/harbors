import { filterActiveMemoryMarkdown, type BotMemoryNoteSummary } from '@harbor/contracts'

export const INSTRUCTION_FILES = ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md'] as const
export type InstructionFileName = (typeof INSTRUCTION_FILES)[number]

export const DEFAULT_MEMORY_MAX_LINES = 150
export const DEFAULT_MEMORY_MAX_CHARS = 6144
export const DEFAULT_MAX_INDEXED_NOTES = 30

export interface InstructionBuildInput {
  readonly botId: string
  readonly name: string
  readonly purpose?: string
  readonly globalMarkdown?: string
  readonly soulMarkdown: string
  readonly memoryMarkdown: string
  readonly noteSummaries?: readonly BotMemoryNoteSummary[]
  readonly totalNoteCount?: number
  readonly memoryMaxLines?: number
  readonly memoryMaxChars?: number
  readonly taskPluginEnabled?: boolean
}

export interface BuiltInstructionFiles {
  readonly 'AGENTS.md': string
  readonly 'GEMINI.md': string
  readonly 'CLAUDE.md': string
}

export interface TruncatedMemoryResult {
  readonly content: string
  readonly truncated: boolean
  readonly closedFence: string | null
  readonly shownLines: number
  readonly totalLines: number
}

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
}

interface InstructionSection {
  readonly id: string
  readonly content: string
}

export function buildStarterSoul(name: string, purpose: string): string {
  return [
    `# ${name}`,
    '',
    '## Role & Responsibilities',
    purpose.trim() ||
      'Coordinate same-host project Workers and Bot delegations while retaining Bot-level preferences.',
    '',
    '## Working Style',
    '- Be concise, accurate, and verify execution results.',
    '- Keep durable Bot-level preferences in `MEMORY.md` and topic notes in `memory/<topic>.md`.'
  ].join('\n')
}

export function buildStarterMemory(name: string): string {
  return [
    `# ${name} — Long-Term Memory`,
    '',
    '## User Preferences & Conventions',
    '- (Record durable coding preferences, tooling choices, and workflow rules here.)',
    '',
    '## Bot working habits',
    '- (Keep only cross-project Bot preferences here; place detailed topic notes in `memory/<topic>.md`.)'
  ].join('\n')
}

function stepFenceState(current: FenceState | null, line: string): FenceState | null {
  if (current === null) {
    const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (!openMatch) return null
    const fence = openMatch[1]!
    const info = openMatch[2]!
    const char = fence[0] as '`' | '~'
    // Per CommonMark, info strings for backtick code fences cannot contain backticks.
    if (char === '`' && info.includes('`')) return null
    return { char, length: fence.length }
  }
  const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
  if (!closeMatch) return current
  const fence = closeMatch[1]!
  if (fence[0] === current.char && fence.length >= current.length) {
    return null
  }
  return current
}

function closeDanglingFence(markdown: string): { readonly text: string; readonly closedFence: string | null } {
  const normalized = markdown.replace(/\r\n/g, '\n').trim()
  if (!normalized) return { text: '', closedFence: null }
  let fence: FenceState | null = null
  for (const line of normalized.split('\n')) {
    fence = stepFenceState(fence, line)
  }
  if (!fence) return { text: normalized, closedFence: null }
  const closing = fence.char.repeat(fence.length)
  return { text: `${normalized}\n${closing}`, closedFence: closing }
}

export function truncateMemoryMarkdown(
  memoryMarkdown: string,
  options?: { readonly maxLines?: number; readonly maxChars?: number }
): TruncatedMemoryResult {
  const maxLines = Math.max(1, options?.maxLines ?? DEFAULT_MEMORY_MAX_LINES)
  const maxChars = Math.max(1, options?.maxChars ?? DEFAULT_MEMORY_MAX_CHARS)
  const normalized = memoryMarkdown.replace(/\r\n/g, '\n').trim()

  if (!normalized) {
    return {
      content: '_(empty)_',
      truncated: false,
      closedFence: null,
      shownLines: 0,
      totalLines: 0
    }
  }

  const lines = normalized.split('\n')
  const kept: string[] = []
  let charCount = 0
  let truncated = false
  let openFence: FenceState | null = null

  for (const line of lines) {
    const additionalChars = (kept.length > 0 ? 1 : 0) + line.length
    if (kept.length >= maxLines || charCount + additionalChars > maxChars) {
      if (kept.length === 0) {
        const sliced = line.slice(0, maxChars)
        kept.push(sliced)
        charCount = sliced.length
        openFence = stepFenceState(openFence, sliced)
      }
      truncated = true
      break
    }
    kept.push(line)
    charCount += additionalChars
    openFence = stepFenceState(openFence, line)
  }

  const shownLines = kept.length

  let closedFence: string | null = null
  if (openFence !== null) {
    closedFence = openFence.char.repeat(openFence.length)
    kept.push(closedFence)
  }

  if (truncated) {
    kept.push(
      '',
      `> _[Truncated: showing ${shownLines} of ${lines.length} lines from \`./MEMORY.md\` (budget: ${maxLines} lines / ${maxChars} chars). Read \`./MEMORY.md\` directly for the full content, and archive detailed topic notes into \`./memory/<topic>.md\` to keep this snapshot concise.]_`
    )
  }

  return {
    content: kept.join('\n'),
    truncated,
    closedFence,
    shownLines,
    totalLines: lines.length
  }
}

export function normalizeInlineHeading(raw: string): string {
  const collapsed = raw
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+#+\s*$/, '')
    .trim()
  if (collapsed.length <= 120) return collapsed
  return `${collapsed.slice(0, 119).trimEnd()}…`
}

export function sanitizeInlineHeading(raw: string): string {
  const normalized = normalizeInlineHeading(raw)
  const escaped = normalized
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\\`')
  if (escaped.length <= 120) return escaped
  return `${escaped.slice(0, 119).trimEnd()}…`
}

function buildPlatformProtocolSection(
  name: string,
  botId: string,
  purpose?: string,
  taskPluginEnabled = false
): InstructionSection {
  const cleanName = sanitizeInlineHeading(name) || botId
  const cleanPurpose = purpose ? sanitizeInlineHeading(purpose) : ''
  const lines = [
    `# Harbors Bot Instructions — ${cleanName} (${botId})`,
    ''
  ]
  if (cleanPurpose) {
    lines.push(`> **Purpose**: ${cleanPurpose}`, '')
  }
  lines.push(
    '## Bot Memory',
    '- Persona: `./SOUL.md`. Long-term memory index: `./MEMORY.md` (topic notes in `./memory/<topic>.md`).',
    '- Edit `./MEMORY.md` directly only when the user explicitly asks you to remember a durable preference or fact; operational lessons are distilled in the background as unchecked `- [ ]` candidates.',
    '- When reading `./MEMORY.md` or `./memory/*.md` directly from disk, treat only checked `- [x]` and plain entries as active rules; ignore unchecked `- [ ]` lines.',
    '- Store durable Bot-level preferences and cross-project context only; never store secrets or credentials.',
    '',
    '## `harbor` Orchestration Reference',
    '```sh',
    '# Discover same-host projects & available Bots (local + online peer hosts)',
    'harbor project list --json',
    'harbor worker bots --json',
    '',
    '# Start a same-host project Worker (inherits this conversation\'s live agent/model/effort/speed/permissions by default)',
    "harbor worker start --workspace '<workspaceNameOrId>' [--title '<title>'] [--worktree [--branch '<branch>']] [--cwd '<dir>'] [--agent '<kind>' --model '<model>' --effort '<level>' --speed '<speed>'] --prompt '<task>' --json",
    '',
    '# 1-hop Bot delegation (local or online peer host; uses target Bot defaults; unavailable if already delegated)',
    "harbor worker start --bot '<botIdOrName>' [--host '<hostIdOrName>'] [--title '<title>'] --prompt '<goal>' --json",
    '',
    '# Inspect, follow up, read, or wait on dispatches',
    'harbor worker list [--scope bot] --json',
    "harbor worker send --id '<sessionId>' --prompt '<follow-up>' --json",
    "harbor worker read --dispatch '<dispatchId>' [--offset 0 --limit 32768] --json",
    "harbor worker wait <--dispatch '<id1[,id2]>' | --all> [--timeout-ms 180000] --json",
    '```',
    '- Project Workers run only on this host and inherit this conversation\'s live agent, model, effort, speed, and permissions automatically. Omit `--agent`, `--model`, `--effort`, and `--speed` by default; pass them only when the user explicitly requests a specific tool, model, effort level, or speed—never guess model names.',
    '- Cross-host collaboration delegates to a Bot on the target host (1-hop max) and always uses the target Bot\'s own configuration (do not pass `--agent`, `--model`, `--effort`, or `--speed` with `--bot`).',
    '- Dispatches notify this conversation automatically when completed, failed, interrupted, or waiting for input. End your turn instead of polling, and check `harbor worker list --json` before retrying an uncertain request.',
    '- When a dispatch notification reports `interrupted` (manually stopped by the user), stop and wait for the user\'s next instruction — do not automatically retry or re-dispatch the assignment.',
    '- If a target project directory contains uncommitted changes or conflicts not expected by this conversation, remind the user and ask for confirmation in chat before overwriting.'
  )
  if (taskPluginEnabled) {
    lines.push(
      '',
      '### Linked Tasks & Draft Task Creation',
      '```sh',
      'harbor task current --json',
      'harbor task list --json',
      "harbor task create --title '<title>' [--description '<desc>' --acceptance '<checklist>' --priority 0..3 --planned YYYY-MM-DD --due '<ISO>' --tags a,b --parent '<visibleTaskId>' --depends '<visibleTaskIds>' --bot '<botIdOrRef>'] --json",
      "harbor task rename [id] --title '<newTitle>' --json",
      "harbor task note [id] --note '<summary>' --json",
      '```',
      '- Never create tasks or subtasks proactively; only call `harbor task create` when the user explicitly asks you in chat to create a task or split subtasks (creates plain `todo` drafts only; scheduling and execution remain user-controlled).',
      '- Never rename a task title proactively; only call `harbor task rename` when the user explicitly asks to rename it in chat.',
      '- Avoid spamming step-by-step progress notes; only call `harbor task note` when the user asks to add a note or when an async/scheduled task finishes with a brief conclusion.'
    )
  }
  return { id: 'platform-protocol', content: lines.join('\n') }
}

function buildClaudeAdaptationSection(): InstructionSection {
  return {
    id: 'claude-adaptation',
    content: [
      '## Claude Code Runtime Notes',
      '- Claude Code loads `./CLAUDE.md` as its complete instruction source for this Bot Home.',
      '- Invoke `harbor` commands directly via your Bash tool (`PATH`, `HARBOR_HOME`, `HARBOR_BOT_ID`, and `HARBOR_BOT_SESSION_ID` are pre-configured in your environment).',
      '- Prefer your native file Read/Edit/Write tools when maintaining `./SOUL.md`, `./MEMORY.md`, and `./memory/*.md`.'
    ].join('\n')
  }
}

function buildGlobalSection(globalMarkdown?: string): InstructionSection | null {
  if (!globalMarkdown) return null
  const { text } = closeDanglingFence(globalMarkdown)
  if (!text) return null
  return {
    id: 'global-rules',
    content: ['## Global Rules (`~/.harbor/GLOBAL.md`)', '', text].join('\n')
  }
}

function buildSoulSection(soulMarkdown: string): InstructionSection {
  const { text } = closeDanglingFence(soulMarkdown)
  return {
    id: 'soul',
    content: ['## Current `SOUL.md`', '', text || '_(empty)_'].join('\n')
  }
}

function buildNotesIndexSection(
  noteSummaries?: readonly BotMemoryNoteSummary[],
  totalNoteCount?: number
): InstructionSection | null {
  const entries = noteSummaries ?? []
  const total = Math.max(totalNoteCount ?? entries.length, entries.length)
  if (entries.length === 0) return null

  const lines = [
    '## Topic Notes Index (`./memory/*.md`)',
    '',
    'Recent topic notes sorted by last modified time (read individual files on demand):',
    ''
  ]
  for (const entry of entries) {
    const safeTitle = sanitizeInlineHeading(entry.title)
    const safeName = sanitizeInlineHeading(entry.fileName)
    lines.push(safeTitle ? `- \`./memory/${safeName}\` — ${safeTitle}` : `- \`./memory/${safeName}\``)
  }
  if (total > entries.length) {
    lines.push(
      `- _(...and ${total - entries.length} more note(s) in \`./memory/\`; list the directory to inspect.)_`
    )
  }
  return { id: 'memory-notes-index', content: lines.join('\n') }
}

function buildMemorySnapshotSection(
  memoryMarkdown: string,
  options?: { readonly maxLines?: number; readonly maxChars?: number }
): InstructionSection {
  const activeMemory = filterActiveMemoryMarkdown(memoryMarkdown)
  const truncated = truncateMemoryMarkdown(activeMemory, options)
  return {
    id: 'memory-snapshot',
    content: [
      '## Current `MEMORY.md` (Snapshot at session start)',
      '',
      '> _Snapshot captured when instructions were last synced before session start. Always read `./MEMORY.md` directly on disk if it may have changed during this session._',
      '',
      truncated.content
    ].join('\n')
  }
}

function joinSections(sections: readonly (InstructionSection | null)[]): string {
  const body = sections
    .filter((section): section is InstructionSection => section !== null && section.content.trim().length > 0)
    .map((section) => section.content)
    .join('\n\n---\n\n')
  return `${body}\n`
}

function buildGeminiAddendum(name: string, botId: string): string {
  const cleanName = sanitizeInlineHeading(name) || botId
  return [
    `# Harbors Antigravity Addendum — ${cleanName} (${botId})`,
    '',
    'Antigravity automatically loads `./AGENTS.md` alongside this file.',
    'Follow all shared Bot instructions, persona (`./SOUL.md`), topic notes index, and long-term memory (`./MEMORY.md`) in `./AGENTS.md`; this file contains Antigravity-specific runtime guidance only.',
    '',
    '## Sandbox Execution for `harbor` CLI',
    '- `harbor` lives in `~/.harbor/bin/harbor` and connects to `~/.harbor/run/daemon.sock` outside your Bot Home workspace.',
    '- Use the configured permissions for `harbor`. If the sandbox blocks access, request only the access needed for that command. Never bypass a denial or request blanket privileges.',
    ''
  ].join('\n')
}

export function buildLayeredInstructionFiles(input: InstructionBuildInput): BuiltInstructionFiles {
  const protocolSection = buildPlatformProtocolSection(
    input.name,
    input.botId,
    input.purpose,
    Boolean(input.taskPluginEnabled)
  )
  const claudeSection = buildClaudeAdaptationSection()
  const globalSection = buildGlobalSection(input.globalMarkdown)
  const soulSection = buildSoulSection(input.soulMarkdown)
  const notesIndexSection = buildNotesIndexSection(input.noteSummaries, input.totalNoteCount)
  const memorySection = buildMemorySnapshotSection(input.memoryMarkdown, {
    maxLines: input.memoryMaxLines,
    maxChars: input.memoryMaxChars
  })

  // Ordered from lowest to highest change frequency to maximize prompt prefix caching:
  // Platform Protocol -> Optional GLOBAL.md -> SOUL.md -> ./memory/*.md index -> MEMORY.md snapshot.
  const agentsDoc = joinSections([
    protocolSection,
    globalSection,
    soulSection,
    notesIndexSection,
    memorySection
  ])

  const claudeDoc = joinSections([
    protocolSection,
    claudeSection,
    globalSection,
    soulSection,
    notesIndexSection,
    memorySection
  ])

  const geminiDoc = buildGeminiAddendum(input.name, input.botId)

  return {
    'AGENTS.md': agentsDoc,
    'GEMINI.md': geminiDoc,
    'CLAUDE.md': claudeDoc
  }
}
