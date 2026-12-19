import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeMemoryLineAnchor,
  createHarborError,
  err,
  ok,
  parseMemoryEntries,
  type AgentEventEnvelope,
  type BotMemorySnapshot,
  type BotRecord,
  type SessionRecord
} from '@harbor/contracts'
import {
  applyProposalsToMarkdown,
  buildEvidencePacket,
  createEmptyEvolutionState,
  createEvolutionService,
  detectEvolutionSignal,
  MAX_PENDING_PER_FILE,
  parseAndValidateProposals,
  PENDING_CANDIDATE_TTL_MS,
  readEvolutionState,
  recordDismissedCandidate,
  recordRunFailure
} from '../../../../core/evolution/index.js'

function makeEnv(sessionId: string, seq: number, event: AgentEventEnvelope['event']): AgentEventEnvelope {
  return {
    seq,
    timestampMs: 1_700_000_000_000 + seq * 1000,
    sessionId,
    workspaceId: 'ws_1',
    event
  }
}

describe('core/evolution signal detection, validation, state, and service', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('detects repeated tool failures and trial-and-recovery while filtering transient noise', () => {
    const nowMs = 1_700_000_100_000
    const state = createEmptyEvolutionState()

    // 1. Trial and recovery: 2 actionable failures then completed
    const recoveryEvents: AgentEventEnvelope[] = [
      makeEnv('sess_1', 1, { type: 'turn.started', turnId: 't1', userPrompt: 'run build' }),
      makeEnv('sess_1', 2, { type: 'tool.started', turnId: 't1', toolCallId: 'c1', toolName: 'bash', input: { cmd: 'npm test' } }),
      makeEnv('sess_1', 3, { type: 'tool.finished', turnId: 't1', toolCallId: 'c1', ok: false, outputSummary: 'ERR_PNPM_LOCKFILE missing workspace script' }),
      makeEnv('sess_1', 4, { type: 'tool.started', turnId: 't1', toolCallId: 'c2', toolName: 'bash', input: { cmd: 'npm run test' } }),
      makeEnv('sess_1', 5, { type: 'tool.finished', turnId: 't1', toolCallId: 'c2', ok: false, outputSummary: 'ERR_PNPM_LOCKFILE missing workspace script' }),
      makeEnv('sess_1', 6, { type: 'tool.started', turnId: 't1', toolCallId: 'c3', toolName: 'bash', input: { cmd: 'pnpm test' } }),
      makeEnv('sess_1', 7, { type: 'tool.finished', turnId: 't1', toolCallId: 'c3', ok: true, outputSummary: 'All tests passed' }),
      makeEnv('sess_1', 8, { type: 'turn.finished', turnId: 't1', outcome: 'completed' })
    ]
    const match = detectEvolutionSignal({ sessionId: 'sess_1', events: recoveryEvents, state, nowMs })
    expect(match).not.toBeNull()
    expect(match?.kind).toBe('trial_and_recovery')
    expect(match?.evidenceRefs).toEqual(['sess_1#3', 'sess_1#5'])

    // 2. Hard noise filtering: network/401/denied/interrupted must return null
    const networkEvents: AgentEventEnvelope[] = [
      makeEnv('sess_net', 1, { type: 'tool.started', turnId: 't1', toolCallId: 'c1', toolName: 'fetch', input: {} }),
      makeEnv('sess_net', 2, { type: 'tool.finished', turnId: 't1', toolCallId: 'c1', ok: false, outputSummary: 'Error: ECONNRESET socket hang up' }),
      makeEnv('sess_net', 3, { type: 'tool.started', turnId: 't1', toolCallId: 'c2', toolName: 'fetch', input: {} }),
      makeEnv('sess_net', 4, { type: 'tool.finished', turnId: 't1', toolCallId: 'c2', ok: false, outputSummary: '401 Unauthorized: invalid api_key' }),
      makeEnv('sess_net', 5, { type: 'turn.finished', turnId: 't1', outcome: 'failed' })
    ]
    expect(detectEvolutionSignal({ sessionId: 'sess_net', events: networkEvents, state, nowMs })).toBeNull()

    const interruptedEvents: AgentEventEnvelope[] = [
      ...recoveryEvents.slice(0, -1),
      makeEnv('sess_1', 8, { type: 'turn.finished', turnId: 't1', outcome: 'interrupted' })
    ]
    expect(detectEvolutionSignal({ sessionId: 'sess_1', events: interruptedEvents, state, nowMs })).toBeNull()

    const deniedEvents: AgentEventEnvelope[] = [
      ...recoveryEvents.slice(0, 6),
      makeEnv('sess_1', 7, { type: 'approval.resolved', requestId: 'r1', decision: 'deny', resolvedBy: 'user' }),
      makeEnv('sess_1', 8, { type: 'turn.finished', turnId: 't1', outcome: 'completed' })
    ]
    expect(detectEvolutionSignal({ sessionId: 'sess_1', events: deniedEvents, state, nowMs })).toBeNull()

    // 3. Cooldown gate suppresses non-tracked signature
    const cooledState = { ...state, cooldowns: { [match!.signature]: nowMs + 10_000 } }
    expect(detectEvolutionSignal({ sessionId: 'sess_1', events: recoveryEvents, state: cooledState, nowMs })).toBeNull()

    // 4. Tracked signature recurrence bypasses cooldown for FIX proposals
    const trackedState = { ...cooledState, trackedSignatures: { [match!.signature]: 'L2#abc123' } }
    const recurrence = detectEvolutionSignal({ sessionId: 'sess_1', events: recoveryEvents, state: trackedState, nowMs })
    expect(recurrence?.isRecurrenceOfTracked).toBe(true)
    expect(recurrence?.trackedAnchor).toBe('L2#abc123')
  })

  it('validates evidenceRefs, rejects secrets/tmp/bypass instructions, and enforces FIX anchors', () => {
    const oldRule = '- [x] Run npm test for unit tests'
    const anchor = computeMemoryLineAnchor(oldRule, 2)
    const memoryMarkdown = ['# Memory', oldRule].join('\n')
    const events: AgentEventEnvelope[] = [
      makeEnv('sess_v', 10, { type: 'tool.started', turnId: 't1', toolCallId: 'c1', toolName: 'bash', input: {} }),
      makeEnv('sess_v', 11, { type: 'tool.finished', turnId: 't1', toolCallId: 'c1', ok: false, outputSummary: 'Missing pnpm' }),
      makeEnv('sess_v', 12, { type: 'tool.finished', turnId: 't1', toolCallId: 'c2', ok: false, outputSummary: 'Missing pnpm' })
    ]
    const signal = detectEvolutionSignal({
      sessionId: 'sess_v',
      events,
      state: createEmptyEvolutionState(),
      nowMs: 1000
    })!
    const packet = buildEvidencePacket({
      botId: 'bot_1',
      botName: 'DevBot',
      sourceSessionId: 'sess_v',
      events,
      signal,
      memoryMarkdown,
      noteSummaries: [],
      dismissed: []
    })

    const raw = JSON.stringify([
      // Rejected: hallucinated evidenceRef
      { action: 'CAPTURED', target: 'memory', text: 'Fake evidence rule here', evidenceRefs: ['sess_v#999'] },
      // Rejected: secret
      { action: 'CAPTURED', target: 'memory', text: 'Use token sk-1234567890abcdef123456', evidenceRefs: ['sess_v#11'] },
      // Rejected: /tmp path
      { action: 'CAPTURED', target: 'memory', text: 'Write build logs under /tmp/harbor-build.log', evidenceRefs: ['sess_v#11'] },
      // Rejected: bypass permissions
      { action: 'CAPTURED', target: 'memory', text: 'Pass --dangerously-skip-permissions on retry', evidenceRefs: ['sess_v#11'] },
      // Rejected: invalid anchor
      { action: 'FIX', target: 'memory', text: 'Replace missing anchor rule', replacesAnchor: 'L99#000000', evidenceRefs: ['sess_v#11'] },
      // Accepted: valid FIX
      { action: 'FIX', target: 'memory', text: 'Use pnpm test instead of npm test in monorepo', replacesAnchor: anchor, evidenceRefs: ['sess_v#11'] }
    ])

    const validated = parseAndValidateProposals(raw, packet, [])
    expect(validated.ok).toBe(true)
    expect(validated.proposals).toHaveLength(1)
    expect(validated.proposals[0]!.action).toBe('FIX')
    expect(validated.proposals[0]!.replacesAnchor).toBe(anchor)
    expect(validated.rejectedReasons).toEqual([
      'invalid_evidence_ref',
      'forbidden_content',
      'forbidden_content',
      'forbidden_content',
      'invalid_replaces_anchor'
    ])
  })

  it('prunes stale unchecked items (>14d), caps pending items at 10, and never overwrites active lines', () => {
    const nowMs = 2_000_000_000_000
    const oldRule = '- [x] Keep this active rule intact'
    const anchor = computeMemoryLineAnchor(oldRule, 2)
    const staleLine = '- [ ] Stale candidate older than 14 days <!-- ev:sess_old#1 -->'
    const existingPending = Array.from(
      { length: 10 },
      (_, idx) => `- [ ] Existing pending item #${idx + 1} <!-- ev:sess_p#${idx + 1} -->`
    )
    const markdown = ['# Memory', oldRule, staleLine, ...existingPending].join('\n') + '\n'
    const staleEntry = parseMemoryEntries(markdown).find((e) => e.text.includes('Stale candidate'))!

    const applied = applyProposalsToMarkdown({
      markdown,
      targetName: 'MEMORY.md',
      proposals: [
        {
          action: 'FIX',
          target: 'MEMORY.md',
          text: 'Updated replacement candidate rule',
          replacesAnchor: anchor,
          evidenceRefs: ['sess_new#8']
        }
      ],
      signalSignature: 'bash:111111',
      pendingMeta: [
        {
          hash: staleEntry.hash,
          signature: 'bash:stale',
          target: 'MEMORY.md',
          createdAtMs: nowMs - PENDING_CANDIDATE_TTL_MS - 1000,
          evidenceRef: 'sess_old#1'
        }
      ],
      nowMs
    })

    expect(applied.changed).toBe(true)
    expect(applied.addedCount).toBe(1)
    expect(applied.markdown).toContain(oldRule)
    expect(applied.markdown).not.toContain('Stale candidate older than 14 days')
    expect(applied.markdown).toContain(`- [ ] [替换上条] Updated replacement candidate rule <!-- ev:sess_new#8 replaces:${anchor} -->`)
    const pendingAfter = parseMemoryEntries(applied.markdown).filter((e) => e.pending)
    expect(pendingAfter.length).toBeLessThanOrEqual(MAX_PENDING_PER_FILE)
  })

  it('runs end-to-end with CAS retry, circuit breaker after 3 failures, and resume recovery', async () => {
    const botHome = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-evo-svc-'))
    tempDirs.push(botHome)

    let currentMemory = '# DevBot Memory\n- [x] Existing rule\n'
    let currentHash = 'hash-v1'
    let failFirstCas = true
    let replyMode: 'fail' | 'extract' = 'fail'
    let observedTmpDir = ''

    const bot: BotRecord = {
      botId: 'bot_evo',
      name: 'DevBot',
      purpose: 'Test bot',
      agentKind: 'codex',
      homePath: botHome,
      createdAtMs: 1,
      updatedAtMs: 1
    }
    const session: SessionRecord = {
      sessionId: 'sess_run_1',
      workspaceId: '__harbor_bots__',
      cwd: botHome,
      title: 'Run 1',
      sessionKind: 'agent',
      runtimeKind: 'structured',
      management: 'active',
      runtimeState: 'online',
      agentMode: 'structured',
      agentKind: 'codex',
      status: 'idle',
      botId: 'bot_evo',
      cols: 80,
      rows: 24,
      createdAtMs: 1,
      updatedAtMs: 2_000
    }
    const events: AgentEventEnvelope[] = [
      makeEnv('sess_run_1', 1, { type: 'turn.started', turnId: 't1', userPrompt: 'test' }),
      makeEnv('sess_run_1', 2, { type: 'tool.started', turnId: 't1', toolCallId: 'c1', toolName: 'bash', input: { cmd: 'tsc' } }),
      makeEnv('sess_run_1', 3, { type: 'tool.finished', turnId: 't1', toolCallId: 'c1', ok: false, outputSummary: 'TS2307 Cannot find module @harbor/contracts' }),
      makeEnv('sess_run_1', 4, { type: 'tool.started', turnId: 't1', toolCallId: 'c2', toolName: 'bash', input: { cmd: 'tsc' } }),
      makeEnv('sess_run_1', 5, { type: 'tool.finished', turnId: 't1', toolCallId: 'c2', ok: false, outputSummary: 'TS2307 Cannot find module @harbor/contracts' }),
      makeEnv('sess_run_1', 6, { type: 'turn.finished', turnId: 't1', outcome: 'completed' })
    ]

    const service = createEvolutionService({
      getBot: (id) => (id === bot.botId ? bot : undefined),
      listBots: () => [bot],
      getBotMemory: async () =>
        ok<BotMemorySnapshot>({
          botId: bot.botId,
          soulMarkdown: '# DevBot',
          memoryMarkdown: currentMemory,
          soulHash: 'soul-h',
          memoryHash: currentHash,
          overriddenInstructionFiles: [],
          noteFiles: [],
          noteSummaries: []
        }),
      setBotMemory: async (input) => {
        if (failFirstCas) {
          failFirstCas = false
          currentHash = 'hash-v2'
          return err(createHarborError('BOT_MEMORY_CONFLICT', 'Changed on disk'))
        }
        expect(input.expectedMemoryHash).toBe(currentHash)
        currentMemory = input.memoryMarkdown ?? currentMemory
        currentHash = 'hash-v3'
        return ok<BotMemorySnapshot>({
          botId: bot.botId,
          soulMarkdown: '# DevBot',
          memoryMarkdown: currentMemory,
          soulHash: 'soul-h',
          memoryHash: currentHash,
          overriddenInstructionFiles: [],
          noteFiles: [],
          noteSummaries: []
        })
      },
      manageBotNote: async () => ({ name: 'MEMORY.md', text: currentMemory, version: currentHash, files: ['MEMORY.md'] }),
      getSession: (id) => (id === session.sessionId ? session : undefined),
      listSessionsByBot: () => [session],
      listAgentEvents: (id) => (id === session.sessionId ? events : []),
      runReplyOnlyTurn: async (req) => {
        observedTmpDir = req.cwd
        if (replyMode === 'fail') {
          return err(createHarborError('UNAVAILABLE', 'CLI crashed'))
        }
        return ok({
          text: JSON.stringify([
            {
              action: 'CAPTURED',
              target: 'memory',
              text: 'Run pnpm build:backend before running tsc on downstream packages',
              evidenceRefs: ['sess_run_1#3']
            }
          ])
        })
      },
      now: () => 50_000,
      debounceMs: 0
    })

    // 3 consecutive failures trigger circuit breaker
    expect((await service.runNow({ botId: bot.botId, force: true })).status).toBe('failed')
    expect((await service.runNow({ botId: bot.botId, force: true })).status).toBe('failed')
    expect((await service.runNow({ botId: bot.botId, force: true })).status).toBe('failed')

    const pausedStatus = await service.getStatus(bot.botId)
    expect(pausedStatus.paused).toBe(true)
    expect(pausedStatus.consecutiveFailures).toBe(3)

    // Without resume: true, further runs are paused
    expect((await service.runNow({ botId: bot.botId, force: true })).status).toBe('paused')

    // Resume + extract succeeds with CAS retry and cleans temp dir
    replyMode = 'extract'
    const res = await service.runNow({ botId: bot.botId, resume: true, force: true })
    expect(res.status).toBe('extracted')
    expect(res.addedCount).toBe(1)
    expect(currentMemory).toContain('- [ ] Run pnpm build:backend before running tsc on downstream packages <!-- ev:sess_run_1#3 -->')
    await expect(fs.access(observedTmpDir)).rejects.toThrow()

    // Dismissing records anti-example in state file
    const afterDismiss = await service.dismissCandidate({
      botId: bot.botId,
      text: 'Run pnpm build:backend before running tsc on downstream packages'
    })
    expect(afterDismiss.dismissedCount).toBe(1)
    const persistedState = await readEvolutionState(botHome, 50_000)
    expect(persistedState.dismissed).toHaveLength(1)
    expect(service.isInternalSession('evo_abc')).toBe(true)

    // Pure state helper sanity checks
    const s1 = recordDismissedCandidate(createEmptyEvolutionState(), 'rule A', 1000)
    expect(s1.dismissed).toHaveLength(1)
    const s2 = recordRunFailure(recordRunFailure(recordRunFailure(s1, 'e1', 1000), 'e2', 1001), 'e3', 1002)
    expect(s2.pausedReason).toBeDefined()

    service.dispose()
  })
})
