import {
  computeMemoryLineHash,
  parseMemoryEntries,
  type BotId,
  type MemoryEntry
} from '@harbor/contracts'
import { PENDING_CANDIDATE_TTL_MS } from './state-store.js'
import type {
  EvolutionBotState,
  EvolutionCandidateProposal,
  EvolutionPendingMeta,
  EvolutionServiceDeps
} from './types.js'

export const MAX_PENDING_PER_FILE = 10

interface ApplyProposalsToMarkdownInput {
  readonly markdown: string
  readonly targetName: string
  readonly proposals: readonly EvolutionCandidateProposal[]
  readonly signalSignature: string
  readonly pendingMeta: readonly EvolutionPendingMeta[]
  readonly nowMs: number
}

export interface ApplyProposalsToMarkdownResult {
  readonly markdown: string
  readonly changed: boolean
  readonly addedCount: number
  readonly addedMeta: readonly EvolutionPendingMeta[]
  readonly remainingMeta: readonly EvolutionPendingMeta[]
}

function findAnchorLineIndex(entries: readonly MemoryEntry[], anchor: string): number {
  const exact = entries.find(
    (e) =>
      !e.inCodeBlock &&
      e.kind !== 'blank' &&
      e.kind !== 'heading' &&
      e.anchor === anchor
  )
  if (exact) return exact.lineIndex

  const hashPart = anchor.includes('#') ? anchor.slice(anchor.lastIndexOf('#') + 1) : anchor
  const byHash = entries.find(
    (e) =>
      !e.inCodeBlock &&
      e.kind !== 'blank' &&
      e.kind !== 'heading' &&
      e.hash === hashPart
  )
  return byHash ? byHash.lineIndex : -1
}

export function applyProposalsToMarkdown(
  input: ApplyProposalsToMarkdownInput
): ApplyProposalsToMarkdownResult {
  const { targetName, proposals, signalSignature, pendingMeta, nowMs } = input
  const normalized = input.markdown.replace(/\r\n/g, '\n')
  const hadTrailingNewline = normalized.endsWith('\n') || normalized.length === 0
  let lines = normalized.length === 0
    ? []
    : (normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n'))

  const metaByHash = new Map<string, EvolutionPendingMeta>()
  for (const item of pendingMeta) {
    if (item.target === targetName) {
      metaByHash.set(item.hash, item)
    }
  }

  // Step 1: prune expired (>14d) unchecked candidates & older unchecked candidates for the same failure signature.
  const entriesBefore = parseMemoryEntries(lines.join('\n'))
  const dropLineIndices = new Set<number>()
  for (const entry of entriesBefore) {
    if (!entry.pending || entry.inCodeBlock) continue
    const meta = metaByHash.get(entry.hash)
    if (!meta) continue
    const expired = nowMs - meta.createdAtMs > PENDING_CANDIDATE_TTL_MS
    const sameSignature = meta.signature === signalSignature && proposals.length > 0
    if (expired || sameSignature) {
      dropLineIndices.add(entry.lineIndex)
    }
  }

  if (dropLineIndices.size > 0) {
    lines = lines.filter((_, idx) => !dropLineIndices.has(idx))
  }

  let addedCount = 0
  const addedMeta: EvolutionPendingMeta[] = []

  // Step 2: apply proposals without overwriting any active `- [x]` or plain line.
  for (const proposal of proposals) {
    const currentText = lines.join('\n')
    const currentEntries = parseMemoryEntries(currentText)
    const propHash = computeMemoryLineHash(proposal.text)

    const duplicateExists = currentEntries.some(
      (e) => !e.inCodeBlock && (e.kind === 'checkbox' || e.kind === 'plain') && e.hash === propHash
    )
    if (duplicateExists) continue

    const primaryRef = proposal.evidenceRefs[0]!
    if (proposal.action === 'FIX' && proposal.replacesAnchor) {
      const targetIdx = findAnchorLineIndex(currentEntries, proposal.replacesAnchor)
      if (targetIdx < 0) continue
      const targetEntry = currentEntries[targetIdx]!
      const candidateLine = `${targetEntry.indent}- [ ] [替换上条] ${proposal.text} <!-- ev:${primaryRef} replaces:${targetEntry.anchor} -->`
      lines.splice(targetIdx + 1, 0, candidateLine)
      addedCount++
      addedMeta.push({
        hash: propHash,
        signature: signalSignature,
        target: targetName,
        createdAtMs: nowMs,
        evidenceRef: primaryRef
      })
    } else {
      const candidateLine = `- [ ] ${proposal.text} <!-- ev:${primaryRef} -->`
      lines.push(candidateLine)
      addedCount++
      addedMeta.push({
        hash: propHash,
        signature: signalSignature,
        target: targetName,
        createdAtMs: nowMs,
        evidenceRef: primaryRef
      })
    }
  }

  // Step 3: enforce max 10 unchecked `- [ ]` lines per file (drop oldest unchecked lines first).
  const afterEntries = parseMemoryEntries(lines.join('\n'))
  const pendingEntries = afterEntries.filter((e) => e.pending && !e.inCodeBlock)
  if (pendingEntries.length > MAX_PENDING_PER_FILE) {
    const allMetaByHash = new Map(metaByHash)
    for (const m of addedMeta) allMetaByHash.set(m.hash, m)

    const sortedOldestFirst = [...pendingEntries].sort((a, b) => {
      const ta = allMetaByHash.get(a.hash)?.createdAtMs ?? 0
      const tb = allMetaByHash.get(b.hash)?.createdAtMs ?? 0
      if (ta !== tb) return ta - tb
      return a.lineIndex - b.lineIndex
    })
    const excess = pendingEntries.length - MAX_PENDING_PER_FILE
    const overflowDrop = new Set(sortedOldestFirst.slice(0, excess).map((e) => e.lineIndex))
    lines = lines.filter((_, idx) => !overflowDrop.has(idx))
  }

  const finalBody = lines.join('\n')
  const finalMarkdown = finalBody.length > 0 && hadTrailingNewline ? `${finalBody}\n` : finalBody

  // Rebuild remaining pending metadata for this target.
  const finalPendingHashes = new Set(
    parseMemoryEntries(finalMarkdown)
      .filter((e) => e.pending && !e.inCodeBlock)
      .map((e) => e.hash)
  )
  const otherTargetsMeta = pendingMeta.filter((m) => m.target !== targetName)
  const keptThisTargetMeta = [
    ...pendingMeta.filter((m) => m.target === targetName && (!dropLineIndices.size || m.signature !== signalSignature)),
    ...addedMeta
  ].filter((m) => finalPendingHashes.has(m.hash))

  // Dedupe metadata by hash+target.
  const deduped = new Map<string, EvolutionPendingMeta>()
  for (const m of [...otherTargetsMeta, ...keptThisTargetMeta]) {
    deduped.set(`${m.target}:${m.hash}`, m)
  }

  const changed = finalMarkdown !== input.markdown
  return {
    markdown: finalMarkdown,
    changed,
    addedCount,
    addedMeta,
    remainingMeta: [...deduped.values()]
  }
}

export interface PersistProposalsResult {
  readonly addedCount: number
  readonly remainingPendingMeta: readonly EvolutionPendingMeta[]
}

/**
 * Persist validated proposals to `MEMORY.md` or `memory/<topic>.md` with CAS optimistic locking.
 * Retries once on CAS conflict to avoid overwriting concurrent user edits.
 */
export async function persistEvolutionProposals(
  deps: Pick<EvolutionServiceDeps, 'getBotMemory' | 'setBotMemory' | 'manageBotNote'>,
  botId: BotId,
  proposals: readonly EvolutionCandidateProposal[],
  signalSignature: string,
  state: EvolutionBotState,
  nowMs: number
): Promise<PersistProposalsResult> {
  const byTarget = new Map<string, EvolutionCandidateProposal[]>()
  for (const proposal of proposals) {
    const list = byTarget.get(proposal.target)
    if (list) list.push(proposal)
    else byTarget.set(proposal.target, [proposal])
  }

  let totalAdded = 0
  let currentPendingMeta = state.pendingCandidates

  for (const [targetName, targetProposals] of byTarget.entries()) {
    if (targetName === 'MEMORY.md') {
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapRes = await deps.getBotMemory(botId)
        if (!snapRes.ok) {
          throw new Error(snapRes.error.message)
        }
        const applied = applyProposalsToMarkdown({
          markdown: snapRes.value.memoryMarkdown,
          targetName: 'MEMORY.md',
          proposals: targetProposals,
          signalSignature,
          pendingMeta: currentPendingMeta,
          nowMs
        })
        if (!applied.changed) {
          currentPendingMeta = applied.remainingMeta
          break
        }
        const saved = await deps.setBotMemory({
          botId,
          memoryMarkdown: applied.markdown,
          expectedMemoryHash: snapRes.value.memoryHash
        })
        if (saved.ok) {
          totalAdded += applied.addedCount
          currentPendingMeta = applied.remainingMeta
          break
        }
        if (saved.error.code === 'BOT_MEMORY_CONFLICT' && attempt === 0) {
          continue
        }
        throw new Error(saved.error.message)
      }
    } else {
      for (let attempt = 0; attempt < 2; attempt++) {
        const readRes = await deps.manageBotNote(botId, {
          name: targetName,
          action: 'read'
        })
        const applied = applyProposalsToMarkdown({
          markdown: readRes.text,
          targetName,
          proposals: targetProposals,
          signalSignature,
          pendingMeta: currentPendingMeta,
          nowMs
        })
        if (!applied.changed) {
          currentPendingMeta = applied.remainingMeta
          break
        }
        try {
          await deps.manageBotNote(botId, {
            name: targetName,
            action: 'save',
            text: applied.markdown,
            version: readRes.version
          })
          totalAdded += applied.addedCount
          currentPendingMeta = applied.remainingMeta
          break
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause)
          if (attempt === 0 && msg.includes('changed on disk')) {
            continue
          }
          throw cause
        }
      }
    }
  }

  return {
    addedCount: totalAdded,
    remainingPendingMeta: currentPendingMeta
  }
}
