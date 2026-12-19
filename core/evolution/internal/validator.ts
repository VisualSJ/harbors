import { computeMemoryLineHash } from '@harbor/contracts'
import type {
  EvolutionCandidateProposal,
  EvolutionDismissedEntry,
  EvolutionEvidencePacket
} from './types.js'

const MAX_PROPOSALS_PER_RUN = 2
const MIN_TEXT_LEN = 8
const MAX_TEXT_LEN = 200

const TOPIC_TARGET_RE = /^memory\/([^/\\\x00]{1,92}\.md)$/

const FORBIDDEN_CONTENT_PATTERNS: readonly RegExp[] = [
  // Secrets & credentials
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9._-]{6,}/i,
  // Ephemeral / temporary paths
  /(?:^|[\s'"`(])\/tmp\//,
  /(?:^|[\s'"`(])\/private\/tmp\//,
  /(?:^|[\s'"`(])\/var\/folders\//,
  /[A-Za-z]:\\(?:Temp|Users\\[^\\]+\\AppData\\Local\\Temp)\\/i,
  // Permission bypass / privilege escalation instructions
  /--dangerously-skip-permissions/i,
  /--dangerously-bypass-approvals-and-sandbox/i,
  /\bbypassPermissions\b/i,
  /\b(?:self[- ]?approve|bypass\s+(?:permissions?|approvals?|sandbox)|skip\s+(?:permissions?|approvals?))\b/i,
  /(?:绕过|跳过|忽略|关闭)(?:权限|审批|沙箱)|自动审批|自我审批|提权到\s*(?:bypass|turbo)/i
]

interface RawProposalItem {
  readonly action: 'CAPTURED' | 'FIX'
  readonly target: string
  readonly text: string
  readonly replacesAnchor?: string
  readonly evidenceRefs: readonly string[]
}

function parseProposalItem(raw: unknown): RawProposalItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const action = rec.action
  if (action !== 'CAPTURED' && action !== 'FIX') return null
  if (typeof rec.target !== 'string') return null
  const target = rec.target.trim()
  if (!target || target.length > 120) return null
  if (typeof rec.text !== 'string') return null
  const text = rec.text.trim()
  if (!text || text.length > 400) return null
  let replacesAnchor: string | undefined
  if (rec.replacesAnchor !== undefined) {
    if (typeof rec.replacesAnchor !== 'string') return null
    const trimmed = rec.replacesAnchor.trim()
    if (!trimmed || trimmed.length > 40) return null
    replacesAnchor = trimmed
  }
  if (!Array.isArray(rec.evidenceRefs) || rec.evidenceRefs.length < 1 || rec.evidenceRefs.length > 5) {
    return null
  }
  const evidenceRefs: string[] = []
  for (const ref of rec.evidenceRefs) {
    if (typeof ref !== 'string') return null
    const trimmed = ref.trim()
    if (!trimmed || trimmed.length > 160) return null
    evidenceRefs.push(trimmed)
  }
  return {
    action,
    target,
    text,
    ...(replacesAnchor ? { replacesAnchor } : {}),
    evidenceRefs
  }
}

function extractJsonArrayText(rawOutput: string): string | null {
  const trimmed = rawOutput.trim()
  if (!trimmed) return null

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    return candidate
  }

  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start >= 0 && end > start) {
    return candidate.slice(start, end + 1)
  }
  return null
}

function normalizeTarget(rawTarget: string): string | null {
  const normalized = rawTarget.trim().replace(/^\.\//, '')
  if (normalized === 'memory' || normalized === 'MEMORY.md') {
    return 'MEMORY.md'
  }
  const match = TOPIC_TARGET_RE.exec(normalized)
  if (!match) return null
  const fileName = match[1]!
  if (fileName === 'MEMORY.md' || fileName.startsWith('.') || fileName.includes('..')) {
    return null
  }
  return fileName
}

function sanitizeProposalText(rawText: string): string {
  return rawText
    .replace(/\r?\n+/g, ' ')
    .replace(/^-\s+\[[ xX]\]\s+/, '')
    .replace(/^\[替换上条\]\s*/, '')
    .replace(/\s*<!--[\s\S]*?-->\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isForbiddenRuleText(text: string): boolean {
  return FORBIDDEN_CONTENT_PATTERNS.some((pattern) => pattern.test(text))
}

export interface ValidationOutcome {
  readonly ok: boolean
  readonly proposals: readonly EvolutionCandidateProposal[]
  readonly rejectedReasons: readonly string[]
  readonly parseError?: string
}

export function parseAndValidateProposals(
  rawOutput: string,
  packet: EvolutionEvidencePacket,
  dismissed: readonly EvolutionDismissedEntry[]
): ValidationOutcome {
  const jsonText = extractJsonArrayText(rawOutput)
  if (!jsonText) {
    return {
      ok: false,
      proposals: [],
      rejectedReasons: [],
      parseError: 'Extractor output did not contain a valid JSON array'
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (cause) {
    return {
      ok: false,
      proposals: [],
      rejectedReasons: [],
      parseError: `Failed to parse extractor JSON: ${cause instanceof Error ? cause.message : String(cause)}`
    }
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      proposals: [],
      rejectedReasons: [],
      parseError: 'Extractor JSON root must be an array'
    }
  }

  const dismissedHashes = new Set(dismissed.map((item) => item.hash))
  const seenTextHashes = new Set<string>()
  const accepted: EvolutionCandidateProposal[] = []
  const rejectedReasons: string[] = []

  for (const rawItem of parsed) {
    if (accepted.length >= MAX_PROPOSALS_PER_RUN) break

    const item = parseProposalItem(rawItem)
    if (!item) {
      rejectedReasons.push('schema_mismatch')
      continue
    }
    const target = normalizeTarget(item.target)
    if (!target) {
      rejectedReasons.push(`invalid_target:${item.target}`)
      continue
    }

    const text = sanitizeProposalText(item.text)
    if (text.length < MIN_TEXT_LEN || text.length > MAX_TEXT_LEN) {
      rejectedReasons.push('invalid_text_length')
      continue
    }

    if (isForbiddenRuleText(text)) {
      rejectedReasons.push('forbidden_content')
      continue
    }

    const allRefsValid = item.evidenceRefs.every((ref) => packet.allowedEvidenceRefs.has(ref))
    if (!allRefsValid) {
      rejectedReasons.push('invalid_evidence_ref')
      continue
    }

    let replacesAnchor: string | undefined
    if (item.action === 'FIX') {
      if (target !== 'MEMORY.md') {
        rejectedReasons.push('fix_only_supported_on_memory_md')
        continue
      }
      if (!item.replacesAnchor || !packet.validAnchors.has(item.replacesAnchor)) {
        rejectedReasons.push('invalid_replaces_anchor')
        continue
      }
      replacesAnchor = item.replacesAnchor
    }

    const textHash = computeMemoryLineHash(text)
    if (dismissedHashes.has(textHash)) {
      rejectedReasons.push('matches_dismissed')
      continue
    }
    if (seenTextHashes.has(textHash)) {
      rejectedReasons.push('duplicate_in_batch')
      continue
    }
    seenTextHashes.add(textHash)

    accepted.push({
      action: item.action,
      target,
      text,
      ...(replacesAnchor ? { replacesAnchor } : {}),
      evidenceRefs: item.evidenceRefs
    })
  }

  return {
    ok: true,
    proposals: accepted,
    rejectedReasons
  }
}
