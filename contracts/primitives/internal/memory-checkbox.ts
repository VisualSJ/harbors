export interface MemoryLineFenceState {
  readonly char: '`' | '~'
  readonly length: number
}

export type MemoryEntryKind = 'checkbox' | 'heading' | 'plain' | 'blank' | 'code'

export interface MemoryEntry {
  readonly lineIndex: number
  readonly lineNumber: number
  readonly kind: MemoryEntryKind
  readonly rawLine: string
  readonly indent: string
  /** Cleaned display text without checkbox marker or trailing metadata comments. */
  readonly text: string
  /** True for `- [x]` / `- [X]` checkboxes. */
  readonly checked: boolean
  /** True for `- [ ]` pending candidate lines outside fenced code blocks. */
  readonly pending: boolean
  /** True if this line is active when injected into Bot instructions. */
  readonly active: boolean
  readonly inCodeBlock: boolean
  /** Stable short hash (6 lowercase hex chars) of the normalized line text. */
  readonly hash: string
  /** Line-number qualified anchor, e.g. `L12#a3f91b`. */
  readonly anchor: string
  readonly evidenceRef?: string
  readonly evidenceSessionId?: string
  readonly evidenceSeq?: number
  readonly replacesAnchor?: string
  readonly isReplacement: boolean
}

const CHECKBOX_LINE_RE = /^([ \t]*)-\s+\[([ xX])\]\s+(.*)$/
const HEADING_LINE_RE = /^[ \t]*#{1,6}\s+(.*)$/
const TRAILING_META_COMMENT_RE = /\s*<!--\s*([^>]*?)\s*-->\s*$/
const REPLACEMENT_PREFIX_RE = /^\[替换上条\]\s*/

function stepFenceState(current: MemoryLineFenceState | null, line: string): MemoryLineFenceState | null {
  if (current === null) {
    const openMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (!openMatch) return null
    const fence = openMatch[1]!
    const info = openMatch[2]!
    const char = fence[0] as '`' | '~'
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

interface ParsedMetaComments {
  readonly cleaned: string
  readonly evidenceRef?: string
  readonly evidenceSessionId?: string
  readonly evidenceSeq?: number
  readonly replacesAnchor?: string
  readonly hasMetaComment: boolean
}

function parseTrailingMetaComments(text: string): ParsedMetaComments {
  let working = text
  let evidenceRef: string | undefined
  let evidenceSessionId: string | undefined
  let evidenceSeq: number | undefined
  let replacesAnchor: string | undefined
  let hasMetaComment = false

  // Peel trailing metadata comments (only comments that contain ev: or replaces:).
  while (true) {
    const match = TRAILING_META_COMMENT_RE.exec(working)
    if (!match) break
    const body = match[1]!.trim()
    const evMatch = /(?:^|\s)ev:([^\s<>]+)/.exec(body)
    const repMatch = /(?:^|\s)replaces:([^\s<>]+)/.exec(body)
    if (!evMatch && !repMatch) break

    hasMetaComment = true
    if (evMatch && !evidenceRef) {
      evidenceRef = evMatch[1]!
      const hashIdx = evidenceRef.lastIndexOf('#')
      if (hashIdx > 0) {
        evidenceSessionId = evidenceRef.slice(0, hashIdx)
        const parsedSeq = Number(evidenceRef.slice(hashIdx + 1))
        if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0) {
          evidenceSeq = parsedSeq
        }
      }
    }
    if (repMatch && !replacesAnchor) {
      replacesAnchor = repMatch[1]!
    }
    working = working.slice(0, match.index).trimEnd()
  }

  return {
    cleaned: working,
    ...(evidenceRef ? { evidenceRef } : {}),
    ...(evidenceSessionId ? { evidenceSessionId } : {}),
    ...(evidenceSeq !== undefined ? { evidenceSeq } : {}),
    ...(replacesAnchor ? { replacesAnchor } : {}),
    hasMetaComment
  }
}

/**
 * Pure JS FNV-1a 32-bit hash returning 6 lowercase hex characters.
 * Safe in both Node and browser environments without node:crypto.
 */
function shortHashHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6)
}

function normalizeForAnchor(line: string): string {
  const withoutCheckbox = CHECKBOX_LINE_RE.test(line)
    ? line.replace(CHECKBOX_LINE_RE, '$3')
    : line.trim()
  const { cleaned } = parseTrailingMetaComments(withoutCheckbox)
  return cleaned.replace(REPLACEMENT_PREFIX_RE, '').replace(/\s+/g, ' ').trim()
}

export function computeMemoryLineHash(line: string): string {
  return shortHashHex(normalizeForAnchor(line))
}

export function computeMemoryLineAnchor(line: string, lineNumber?: number): string {
  const hash = computeMemoryLineHash(line)
  if (lineNumber !== undefined && Number.isInteger(lineNumber) && lineNumber > 0) {
    return `L${lineNumber}#${hash}`
  }
  return hash
}

export function stripMemoryMetaComments(line: string): string {
  return parseTrailingMetaComments(line).cleaned
}

export function parseMemoryEntries(markdown: string): readonly MemoryEntry[] {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized) return []
  const lines = normalized.split('\n')
  // Preserve trailing empty line semantics without emitting a phantom blank item at EOF.
  const effectiveLines = lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines

  const entries: MemoryEntry[] = []
  let fence: MemoryLineFenceState | null = null

  for (let i = 0; i < effectiveLines.length; i++) {
    const rawLine = effectiveLines[i]!
    const lineNumber = i + 1
    const wasInCode = fence !== null
    const nextFence = stepFenceState(fence, rawLine)
    const isFenceBoundary = (!wasInCode && nextFence !== null) || (wasInCode && nextFence === null)
    const inCodeBlock = wasInCode || isFenceBoundary
    fence = nextFence

    if (inCodeBlock) {
      const hash = shortHashHex(rawLine)
      entries.push({
        lineIndex: i,
        lineNumber,
        kind: 'code',
        rawLine,
        indent: '',
        text: rawLine,
        checked: false,
        pending: false,
        active: true,
        inCodeBlock: true,
        hash,
        anchor: `L${lineNumber}#${hash}`,
        isReplacement: false
      })
      continue
    }

    if (rawLine.trim().length === 0) {
      const hash = shortHashHex('')
      entries.push({
        lineIndex: i,
        lineNumber,
        kind: 'blank',
        rawLine,
        indent: '',
        text: '',
        checked: false,
        pending: false,
        active: true,
        inCodeBlock: false,
        hash,
        anchor: `L${lineNumber}#${hash}`,
        isReplacement: false
      })
      continue
    }

    const cbMatch = CHECKBOX_LINE_RE.exec(rawLine)
    if (cbMatch) {
      const indent = cbMatch[1]!
      const marker = cbMatch[2]!
      const body = cbMatch[3]!
      const checked = marker === 'x' || marker === 'X'
      const meta = parseTrailingMetaComments(body)
      const isReplacement = Boolean(meta.replacesAnchor) || REPLACEMENT_PREFIX_RE.test(meta.cleaned)
      const text = meta.cleaned.replace(REPLACEMENT_PREFIX_RE, '').trim()
      const hash = computeMemoryLineHash(rawLine)
      entries.push({
        lineIndex: i,
        lineNumber,
        kind: 'checkbox',
        rawLine,
        indent,
        text,
        checked,
        pending: !checked,
        active: checked,
        inCodeBlock: false,
        hash,
        anchor: `L${lineNumber}#${hash}`,
        ...(meta.evidenceRef ? { evidenceRef: meta.evidenceRef } : {}),
        ...(meta.evidenceSessionId ? { evidenceSessionId: meta.evidenceSessionId } : {}),
        ...(meta.evidenceSeq !== undefined ? { evidenceSeq: meta.evidenceSeq } : {}),
        ...(meta.replacesAnchor ? { replacesAnchor: meta.replacesAnchor } : {}),
        isReplacement
      })
      continue
    }

    const meta = parseTrailingMetaComments(rawLine)
    const headingMatch = HEADING_LINE_RE.exec(meta.cleaned)
    const hash = computeMemoryLineHash(rawLine)
    entries.push({
      lineIndex: i,
      lineNumber,
      kind: headingMatch ? 'heading' : 'plain',
      rawLine,
      indent: /^([ \t]*)/.exec(rawLine)?.[1] ?? '',
      text: headingMatch ? headingMatch[1]!.trim() : meta.cleaned.trim(),
      checked: false,
      pending: false,
      active: true,
      inCodeBlock: false,
      hash,
      anchor: `L${lineNumber}#${hash}`,
      ...(meta.evidenceRef ? { evidenceRef: meta.evidenceRef } : {}),
      ...(meta.evidenceSessionId ? { evidenceSessionId: meta.evidenceSessionId } : {}),
      ...(meta.evidenceSeq !== undefined ? { evidenceSeq: meta.evidenceSeq } : {}),
      ...(meta.replacesAnchor ? { replacesAnchor: meta.replacesAnchor } : {}),
      isReplacement: false
    })
  }

  return entries
}

export function countPendingMemoryEntries(markdown: string): number {
  return parseMemoryEntries(markdown).filter((e) => e.pending).length
}

/**
 * Remove unchecked `- [ ]` lines outside fenced code blocks and strip trailing
 * `<!-- ev:... -->` / `<!-- replaces:... -->` metadata comments from active lines.
 */
export function filterActiveMemoryMarkdown(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized) return ''
  const hadTrailingNewline = normalized.endsWith('\n')
  const rawLines = hadTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')

  const kept: string[] = []
  let fence: MemoryLineFenceState | null = null

  for (const line of rawLines) {
    const wasInCode = fence !== null
    const nextFence = stepFenceState(fence, line)
    const isFenceBoundary = (!wasInCode && nextFence !== null) || (wasInCode && nextFence === null)
    const inCodeBlock = wasInCode || isFenceBoundary
    fence = nextFence

    if (inCodeBlock) {
      kept.push(line)
      continue
    }

    const cbMatch = CHECKBOX_LINE_RE.exec(line)
    if (cbMatch) {
      const marker = cbMatch[2]!
      if (marker === ' ') {
        continue
      }
      const indent = cbMatch[1]!
      const meta = parseTrailingMetaComments(cbMatch[3]!)
      const cleanedBody = meta.cleaned.replace(REPLACEMENT_PREFIX_RE, '').trim()
      kept.push(`${indent}- [${marker}] ${cleanedBody}`)
      continue
    }

    const meta = parseTrailingMetaComments(line)
    kept.push(meta.hasMetaComment ? meta.cleaned : line)
  }

  const joined = kept.join('\n')
  return hadTrailingNewline && joined.length > 0 ? `${joined}\n` : joined
}

function findReplacedLineIndex(
  entries: readonly MemoryEntry[],
  selfLineIndex: number,
  replacesAnchor: string
): number {
  const trimmed = replacesAnchor.trim()
  if (!trimmed) return -1
  const exact = entries.find(
    (e) =>
      e.lineIndex !== selfLineIndex &&
      !e.inCodeBlock &&
      e.kind !== 'blank' &&
      e.kind !== 'heading' &&
      e.anchor === trimmed
  )
  if (exact) return exact.lineIndex

  const hashPart = trimmed.includes('#') ? trimmed.slice(trimmed.lastIndexOf('#') + 1) : trimmed
  if (!hashPart) return -1
  const byHash = entries.find(
    (e) =>
      e.lineIndex !== selfLineIndex &&
      !e.inCodeBlock &&
      e.kind !== 'blank' &&
      e.kind !== 'heading' &&
      (e.hash === hashPart || e.hash.startsWith(hashPart))
  )
  return byHash ? byHash.lineIndex : -1
}

function formatMetaSuffix(evidenceRef?: string, replacesAnchor?: string): string {
  const parts: string[] = []
  if (evidenceRef) parts.push(`ev:${evidenceRef}`)
  if (replacesAnchor) parts.push(`replaces:${replacesAnchor}`)
  return parts.length > 0 ? ` <!-- ${parts.join(' ')} -->` : ''
}

/**
 * Toggle a checkbox line at `lineIndex` (0-based).
 * When checking a line that carries `replaces:<anchor>`, the replaced line is removed
 * in the same edit and the `[替换上条]` badge / `replaces:` metadata is cleared.
 */
export function toggleMemoryCheckbox(
  markdown: string,
  lineIndex: number,
  checked?: boolean
): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const hadTrailingNewline = normalized.endsWith('\n')
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
  if (lineIndex < 0 || lineIndex >= lines.length) return markdown

  const entries = parseMemoryEntries(normalized)
  const target = entries.find((e) => e.lineIndex === lineIndex)
  if (!target || target.inCodeBlock || target.kind !== 'checkbox') return markdown

  const nextChecked = checked ?? !target.checked
  let removeIdx = -1
  let nextReplaces = target.replacesAnchor

  if (nextChecked && target.replacesAnchor) {
    removeIdx = findReplacedLineIndex(entries, lineIndex, target.replacesAnchor)
    nextReplaces = undefined
  }

  const marker = nextChecked ? 'x' : ' '
  const displayPrefix = !nextChecked && nextReplaces ? '[替换上条] ' : ''
  const suffix = formatMetaSuffix(target.evidenceRef, nextReplaces)
  lines[lineIndex] = `${target.indent}- [${marker}] ${displayPrefix}${target.text}${suffix}`

  if (removeIdx >= 0 && removeIdx !== lineIndex) {
    lines.splice(removeIdx, 1)
  }

  const result = lines.join('\n')
  return hadTrailingNewline ? `${result}\n` : result
}

export function removeMemoryEntry(markdown: string, lineIndex: number): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const hadTrailingNewline = normalized.endsWith('\n')
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
  if (lineIndex < 0 || lineIndex >= lines.length) return markdown

  lines.splice(lineIndex, 1)
  const result = lines.join('\n')
  return hadTrailingNewline && result.length > 0 ? `${result}\n` : result
}

export function annotateMemoryWithAnchors(markdown: string): string {
  const entries = parseMemoryEntries(markdown)
  return entries
    .map((entry) => {
      if (entry.kind === 'blank' || entry.inCodeBlock) {
        return `${entry.rawLine}`
      }
      if (entry.kind === 'heading') {
        return `${entry.rawLine}`
      }
      return `[${entry.anchor}] ${entry.rawLine}`
    })
    .join('\n')
}
