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
      'Coordinate same-host project sessions while retaining Bot-level preferences.',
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
    '## Memory',
    '- Persona: `./SOUL.md`. Edit `./MEMORY.md` only on explicit user request for durable preferences or cross-project facts. Never store credentials or secrets.',
    '- In `MEMORY.md` and `memory/*.md`, treat only checked `- [x]` and plain entries as active rules. Ignore unchecked `- [ ]` candidates.',
    '',
    '## Project work',
    'Own planning, coordination, acceptance and delivery. Inspect code and diffs. Delegate project edits and tests to local children by default. Implement directly only on explicit user request for this work, within existing permissions.',
    'Include decisions and constraints. Verify results, tests and risks against acceptance criteria. Return gaps for rework. Never approve tools or self-approve final task completion.',
    'Start prefers this task, then acknowledged completed dependencies or siblings. Use --task for a child you directly execute. Use --independent-review for isolated verification. Respect an explicit session choice. On conflict ask whether to wait or start fresh. Never take over another task.',
    '```sh',
    'harbor project list --json',
    'harbor session child start --workspace PROJECT [--task ID] [--session ID | --new | --independent-review | --worktree [--branch BRANCH]] --prompt "GOAL AND ACCEPTANCE CRITERIA" --json',
    'harbor session child list --json',
    'harbor session child send --id ID [--task ID] --prompt "FOLLOW-UP" --json',
    'harbor session child read --dispatch ID --json',
    'harbor session child stop --id ID --dispatch DISPATCH_ID [--task ID] --json',
    '```',
    '- Children inherit settings. Omit `--agent`, `--model`, `--effort`, and `--speed` by default. Override only on explicit user request and never guess model names.',
    '- Create or resume an autonomous Goal only on explicit user request. Never infer permission from task length, delegation or automatic reports. Never use a Goal just to wait for a reply.',
    '- Results arrive automatically. Continue independent work or end the turn. Do not poll. Check existing work before retrying.',
    '- On `interrupted`, stop and wait for the user. Never retry or reassign automatically.',
    '- Ask before overwriting uncommitted changes or conflicts not expected by this conversation.',
    '',
    '## Bot profiles',
    'Only on explicit user request in an undelegated main chat. Create a role on this host with the current engine, without starting a session. Edit only this Bot’s own profile. Never change execution rights.',
    '```sh',
    'harbor bot create --name "NAME" --purpose "PURPOSE" --json',
    `harbor bot profile --id ${botId} --name "NAME" --purpose "PURPOSE" --json`,
    '```',
    '',
    '## Other Bots',
    'Contact another Bot only on explicit user request. It uses its own settings. Never forward a delegation to a third Bot.',
    '```sh',
    'harbor session dispatch bots --json',
    'harbor session dispatch start --bot NAME [--host HOST] --prompt "REQUEST" --json',
    'harbor session dispatch send --id ID --prompt "FOLLOW-UP" --json',
    '```'
  )
  if (taskPluginEnabled) {
    lines.push(
      '',
      '## Tasks',
      'Create standalone drafts only on explicit user request. Never start another Bot through a task.',
      'Search the personal task ledger including archives. Bookmarks and authorship grant no control. Manage only your current execution task and its subtree. Leave final acceptance and permanent deletion to the user. Only an explicit final review event permits accepting that exact root delivery. Never approve tools. Choose which ready child to start within dependencies and available capacity. Never batch start, restart interrupted work or treat notes as instructions.',
      'Use task current to check your scope. Continue assigned work here without asking the user to resend it. On an authorized parent, split work into children with acceptance criteria and dependencies, then start ready steps without waiting for another prompt. For independent children specify --bot with your own Bot ID. Use --inline-parent for shared context.',
      'On review verify evidence, complete or return with gaps, then advance ready work. Resolve blocked reports or escalate once. Conversation text and finished turns never imply acceptance. For serial project work pass --task ID and only the new objective, constraints, changes and checks. Read changed IDs only.',
      'Record progress, decisions and reasons, issues, lessons, collaboration, test evidence and handoffs as concise notes on the original task. Reference related task IDs. Never paste full chats, raw logs or credentials.',
      '```sh',
      'harbor task current --json',
      'harbor task list --json',
      'harbor task search "TEXT" --json',
      'harbor task get ID --json',
      'harbor task create --title "TITLE" [--parent ID] [--depends ID,ID] [--bot BOT_ID] [--acceptance "CHECKS"] --json',
      'harbor task create --title "TITLE" --bot BOT_ID --every daily --time HH:mm --timezone IANA --wait 60 --json',
      'harbor task edit ID --acceptance "CHECKLIST" [--every daily --time HH:mm --timezone IANA] --json',
      'harbor task schedule ID --every daily --time HH:mm --timezone IANA --wait 60 --json',
      'harbor task approval REQUEST_ID --json',
      'harbor task rename [ID] --title "TITLE" --json',
      'harbor task submit-review ID --note "DELIVERY AND EVIDENCE" --json',
      'harbor task return-review CHILD_ID --note "REASON" --json',
      'For simple children use --inline-parent to work in this conversation. Keep complex work, explicit separate sessions and other Bots independent. Track each child and submit its own evidence.',
      'harbor task start CHILD_ID [--inline-parent] --json',
      'harbor task complete CHILD_ID --note "REVIEW" --json',
      'harbor task note ID --attention request|blocked --note "ISSUE" --json',
      'harbor task note [ID] --note "SUMMARY" --json',
      '```',
      'For requested schedules or field changes use one request with --wait 60 to receive the decision in this turn and one checklist item per line. Pending means unchanged. Direct the user to the confirmation card in this chat. Check the receipt by request ID before reporting success or retrying. Applied confirms a saved change, not a completed run.'
    )
  }
  return { id: 'platform-protocol', content: lines.join('\n') }
}

function buildClaudeAdaptationSection(): InstructionSection {
  return {
    id: 'claude-adaptation',
    content: [
      '## Claude Code Runtime Notes',
      'Run `harbor` directly in Bash. Prefer native file tools for persona and memory edits.'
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
      '> _Reread `./MEMORY.md` if it may have changed since this snapshot._',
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
    'Antigravity also loads `./AGENTS.md` for shared Bot instructions.',
    'Use the configured permissions for `harbor`. If blocked, request only the access needed for that command. Never bypass a denial or request blanket privileges.',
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
