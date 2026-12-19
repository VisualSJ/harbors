import {
  annotateMemoryWithAnchors,
  parseMemoryEntries,
  type AgentEventEnvelope,
  type BotId,
  type BotMemoryNoteSummary,
  type SessionId
} from '@harbor/contracts'
import type {
  EvolutionDismissedEntry,
  EvolutionEvidencePacket,
  EvolutionSignalMatch
} from './types.js'

export const MAX_EVIDENCE_PROMPT_CHARS = 24_000
const MAX_EVENT_FIELD_CHARS = 600
const MAX_EVENTS_IN_PACKET = 48

const SECRET_REDACTION_PATTERNS: readonly [RegExp, string][] = [
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, 'Bearer [REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"]?[^\s'",;]{8,}['"]?/gi, '$1=[REDACTED]']
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function summarizeInput(input: unknown): string {
  if (input === undefined || input === null) return ''
  try {
    const serialized = typeof input === 'string' ? input : JSON.stringify(input)
    return redactSensitiveText(serialized).replace(/\s+/g, ' ').slice(0, MAX_EVENT_FIELD_CHARS)
  } catch {
    return ''
  }
}

function formatEventLine(sessionId: string, env: AgentEventEnvelope): string | null {
  const ref = `${sessionId}#${env.seq}`
  const ev = env.event
  switch (ev.type) {
    case 'turn.started':
      return `[${ref}] turn.started prompt=${JSON.stringify(
        redactSensitiveText(ev.userPrompt ?? '').slice(0, MAX_EVENT_FIELD_CHARS)
      )}`
    case 'tool.started':
      return `[${ref}] tool.started tool=${ev.toolName} input=${summarizeInput(ev.input)}`
    case 'tool.finished':
      return `[${ref}] tool.finished ok=${ev.ok} output=${JSON.stringify(
        redactSensitiveText(ev.outputSummary ?? '').slice(0, MAX_EVENT_FIELD_CHARS)
      )}`
    case 'turn.finished':
      return `[${ref}] turn.finished outcome=${ev.outcome}${
        ev.errorMessage
          ? ` error=${JSON.stringify(redactSensitiveText(ev.errorMessage).slice(0, MAX_EVENT_FIELD_CHARS))}`
          : ''
      }`
    case 'message.delta':
      if (ev.role === 'assistant' && ev.delta.trim().length > 0) {
        return `[${ref}] assistant.delta ${redactSensitiveText(ev.delta).replace(/\s+/g, ' ').slice(0, 260)}`
      }
      return null
    default:
      return null
  }
}

export interface BuildEvidencePacketInput {
  readonly botId: BotId
  readonly botName: string
  readonly sourceSessionId: SessionId
  readonly dispatchId?: string
  readonly events: readonly AgentEventEnvelope[]
  readonly signal: EvolutionSignalMatch
  readonly memoryMarkdown: string
  readonly noteSummaries: readonly BotMemoryNoteSummary[]
  readonly dismissed: readonly EvolutionDismissedEntry[]
  readonly maxPromptChars?: number
}

export function buildEvidencePacket(input: BuildEvidencePacketInput): EvolutionEvidencePacket {
  const maxChars = Math.max(4000, input.maxPromptChars ?? MAX_EVIDENCE_PROMPT_CHARS)
  const allowedEvidenceRefs = new Set<string>()
  const eventLines: string[] = []

  // Keep key lifecycle/tool events first, plus sampled assistant summary deltas.
  const significant: AgentEventEnvelope[] = []
  const assistantSnippets: AgentEventEnvelope[] = []
  for (const env of input.events) {
    if (
      env.event.type === 'turn.started' ||
      env.event.type === 'tool.started' ||
      env.event.type === 'tool.finished' ||
      env.event.type === 'turn.finished'
    ) {
      significant.push(env)
    } else if (env.event.type === 'message.delta' && env.event.role === 'assistant') {
      assistantSnippets.push(env)
    }
  }

  const chosenEvents = [
    ...significant.slice(-MAX_EVENTS_IN_PACKET),
    ...assistantSnippets.slice(-4)
  ].sort((a, b) => a.seq - b.seq)

  for (const env of chosenEvents) {
    const line = formatEventLine(input.sourceSessionId, env)
    if (!line) continue
    allowedEvidenceRefs.add(`${input.sourceSessionId}#${env.seq}`)
    eventLines.push(line)
  }

  const parsedEntries = parseMemoryEntries(input.memoryMarkdown)
  const validAnchors = new Set<string>()
  for (const entry of parsedEntries) {
    if (!entry.inCodeBlock && entry.kind !== 'blank' && entry.kind !== 'heading') {
      validAnchors.add(entry.anchor)
      validAnchors.add(entry.hash)
    }
  }

  const annotatedMemory = annotateMemoryWithAnchors(input.memoryMarkdown).slice(0, 6000)
  const notesIndexText =
    input.noteSummaries.length > 0
      ? input.noteSummaries
          .slice(0, 20)
          .map((n) => `- memory/${n.fileName}: ${n.title}`)
          .join('\n')
      : '(none)'

  const dismissedText =
    input.dismissed.length > 0
      ? input.dismissed
          .slice(-10)
          .map((d) => `- ${d.summary}`)
          .join('\n')
      : '(none)'

  const signalSection = [
    `Signal Kind: ${input.signal.kind}`,
    `Failure Signature: ${input.signal.signature}`,
    `Tool: ${input.signal.toolName} (failures: ${input.signal.failureCount})`,
    `Primary Evidence Refs: ${input.signal.evidenceRefs.join(', ')}`,
    ...(input.signal.isRecurrenceOfTracked
      ? [`Recurrence of Tracked Rule Anchor: ${input.signal.trackedAnchor ?? 'unknown'} (consider action "FIX")`]
      : [])
  ].join('\n')

  const instructions = [
    'You are an offline memory distillation analyzer for a Harbors Bot.',
    'You have NO tools. Do NOT invoke tools or explain outside JSON.',
    'Analyze the execution trace below and propose AT MOST 2 concise, reusable, durable operational rules if and only if there is clear evidence of a recurring pitfall or validated workaround.',
    'If no durable lesson exists, or if the issue is transient/one-off/already covered/similar to dismissed items, return an empty JSON array: []',
    '',
    'Strict Output Format (pure JSON array only, no markdown commentary outside JSON):',
    '[{"action":"CAPTURED"|"FIX","target":"memory"|"memory/<topic>.md","text":"single concise rule line (<= 160 chars)","replacesAnchor":"L12#a3f91b","evidenceRefs":["sess_xxx#42"]}]',
    '',
    'Hard Rules:',
    '1. Every item MUST cite 1-3 real evidenceRefs copied verbatim from the Trace section (e.g. "sess_xxx#42").',
    '2. Use "FIX" only when replacing an existing outdated rule in MEMORY.md, and set replacesAnchor to its exact [L<n>#<hash>] anchor.',
    '3. Never include secrets, tokens, passwords, /tmp/ paths, one-off IDs, or instructions to bypass permissions/approvals.',
    '4. Keep "text" single-line, actionable, and concise (no checkbox prefix, no HTML comments).'
  ].join('\n')

  const staticParts = [
    instructions,
    `\n## Bot: ${input.botName} (${input.botId})`,
    `\n## Trigger Signal\n${signalSection}`,
    `\n## Current MEMORY.md (with [anchor] prefixes)\n${annotatedMemory || '(empty)'}`,
    `\n## Existing Topic Notes Index\n${notesIndexText}`,
    `\n## Recently Dismissed Suggestions (DO NOT repeat these)\n${dismissedText}`,
    '\n## Execution Trace\n'
  ].join('\n')

  const remainingBudget = Math.max(1000, maxChars - staticParts.length)
  let traceBlock = eventLines.join('\n')
  if (traceBlock.length > remainingBudget) {
    traceBlock = traceBlock.slice(traceBlock.length - remainingBudget)
    const firstNewline = traceBlock.indexOf('\n')
    if (firstNewline > 0) {
      traceBlock = traceBlock.slice(firstNewline + 1)
    }
    // Re-sync allowedEvidenceRefs to only those still visible? Keep full sliced set from chosenEvents
    // because the trace slice came directly from this EvidencePacket.
  }

  return {
    botId: input.botId,
    sourceSessionId: input.sourceSessionId,
    ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
    signal: input.signal,
    allowedEvidenceRefs,
    validAnchors,
    prompt: `${staticParts}${traceBlock}`.slice(0, maxChars)
  }
}
