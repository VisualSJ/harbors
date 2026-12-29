import type { AgentEventEnvelope } from '@harbor/contracts'
import { describe, expect, it } from 'vitest'
import { reduceAgentEvent, type AgentSessionModel } from '../../../../frontend/state-agents/index.js'

function env(
  seq: number,
  event: AgentEventEnvelope['event'],
  timestampMs = 1000 + seq * 100
): AgentEventEnvelope {
  return {
    seq,
    timestampMs,
    sessionId: 'sess-1',
    workspaceId: 'ws-1',
    event
  }
}

describe('reduceAgentEvent', () => {
  it('reduces a full turn lifecycle with streaming deltas, tools, approvals, and deduplicates replayed seqs', () => {
    const stream: AgentEventEnvelope[] = [
      env(1, {
        type: 'agent.detected',
        agentKind: 'claude',
        mode: 'structured',
        confidence: 1,
        detectedBy: 'adapter'
      }),
      env(2, {
        type: 'turn.started',
        turnId: 'turn-1',
        userPrompt: 'Fix the failing test'
      }),
      env(3, {
        type: 'message.delta',
        turnId: 'turn-1',
        messageId: 'think-1',
        role: 'thinking',
        delta: 'Inspecting '
      }),
      env(4, {
        type: 'message.delta',
        turnId: 'turn-1',
        messageId: 'think-1',
        role: 'thinking',
        delta: 'test suite...'
      }),
      env(5, {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: 'tool-1',
        toolName: 'bash.exec',
        input: { cmd: 'pnpm test' }
      }),
      env(6, {
        type: 'approval.requested',
        requestId: 'req-1',
        turnId: 'turn-1',
        action: 'bash.exec',
        title: 'Run pnpm test',
        detail: { cmd: 'pnpm test' }
      }),
      env(7, {
        type: 'approval.resolved',
        requestId: 'req-1',
        decision: 'allow',
        resolvedBy: 'user'
      }),
      env(8, {
        type: 'tool.finished',
        turnId: 'turn-1',
        toolCallId: 'tool-1',
        ok: true,
        outputSummary: 'All 12 tests passed',
        durationMs: 420
      }),
      env(9, {
        type: 'message.delta',
        turnId: 'turn-1',
        messageId: 'msg-1',
        role: 'assistant',
        delta: 'Fixed and verified.'
      }),
      env(10, {
        type: 'turn.finished',
        turnId: 'turn-1',
        outcome: 'completed',
        usage: { inputTokens: 1200, outputTokens: 250, cacheReadTokens: 800 }
      })
    ]

    let state: AgentSessionModel | undefined
    for (const item of stream) {
      state = reduceAgentEvent(state, item)
    }

    expect(state).toBeDefined()
    expect(state!.agentKind).toBe('claude')
    expect(state!.mode).toBe('structured')
    expect(state!.status).toBe('idle')
    expect(state!.lastSeq).toBe(10)
    expect(state!.turns).toHaveLength(1)

    const turn = state!.turns[0]!
    expect(turn.turnId).toBe('turn-1')
    expect(turn.userPrompt).toBe('Fix the failing test')
    expect(turn.status).toBe('completed')
    expect(turn.usage).toEqual({ inputTokens: 1200, outputTokens: 250, cacheReadTokens: 800 })
    expect(turn.messages).toHaveLength(2)
    expect(turn.messages[0]).toMatchObject({
      messageId: 'think-1',
      role: 'thinking',
      text: 'Inspecting test suite...'
    })
    expect(turn.messages[1]).toMatchObject({
      messageId: 'msg-1',
      role: 'assistant',
      text: 'Fixed and verified.'
    })

    expect(turn.tools).toHaveLength(1)
    expect(turn.tools[0]).toMatchObject({
      toolCallId: 'tool-1',
      toolName: 'bash.exec',
      status: 'completed',
      outputSummary: 'All 12 tests passed',
      durationMs: 420
    })

    expect(state!.approvals).toHaveLength(1)
    expect(state!.approvals[0]).toMatchObject({
      requestId: 'req-1',
      status: 'allowed',
      resolvedBy: 'user'
    })

    // Duplicate & out-of-order seq envelopes must be ignored without duplicating deltas or turns
    const afterDuplicateDelta = reduceAgentEvent(state, stream[8]!)
    const afterOldSeq = reduceAgentEvent(afterDuplicateDelta, stream[1]!)
    expect(afterDuplicateDelta).toBe(state)
    expect(afterOldSeq).toBe(state)
    expect(afterOldSeq.turns[0]!.messages[1]!.text).toBe('Fixed and verified.')
  })

  it('tracks waiting_approval status until pending approvals are resolved', () => {
    let state = reduceAgentEvent(
      undefined,
      env(1, { type: 'turn.started', turnId: 'turn-2', userPrompt: 'Deploy' })
    )
    state = reduceAgentEvent(
      state,
      env(2, {
        type: 'approval.requested',
        requestId: 'req-2',
        turnId: 'turn-2',
        action: 'fs.write',
        title: 'Write config',
        detail: { path: 'config.json' }
      })
    )
    expect(state.status).toBe('waiting_approval')

    state = reduceAgentEvent(
      state,
      env(3, {
        type: 'approval.resolved',
        requestId: 'req-2',
        decision: 'deny',
        resolvedBy: 'user'
      })
    )
    expect(state.status).toBe('running')
    expect(state.approvals[0]!.status).toBe('denied')
  })

  it('interrupts pending work on a confirmed exit or dormancy, never a tentative disconnect', () => {
    const running = reduceAgentEvent(undefined, env(1, { type: 'turn.started', turnId: 't' }))
    const pending = reduceAgentEvent(running, env(2, {
      type: 'approval.requested', requestId: 'a', turnId: 't', action: 'read', title: 'Check', detail: {}
    }))
    const exit = { type: 'agent.exited', agentKind: 'codex', exitCode: 1 } as const
    const uncertain = reduceAgentEvent(pending, env(3, { ...exit, confirmed: false }))
    expect(uncertain.status).toBe('waiting_approval')
    expect(uncertain.turns[0]?.status).toBe('running')
    expect(uncertain.approvals[0]?.status).toBe('pending')
    const exited = reduceAgentEvent(uncertain, env(4, { ...exit, confirmed: true }))
    const dormant = reduceAgentEvent(uncertain, env(4, { type: 'session.status', status: 'dormant' }))
    expect(exited).toMatchObject({ status: 'exited', statusReason: 'Exited (code 1)' })
    expect(dormant.status).toBe('dormant')
    for (const state of [exited, dormant]) {
      expect(state.turns[0]).toMatchObject({ status: 'interrupted', finishedAtMs: 1400 })
      expect(state.approvals[0]).toMatchObject({ status: 'denied', resolvedBy: 'timeout', resolvedAtMs: 1400 })
    }
  })

  it('tracks turn startedAtMs, finishedAtMs, thinkingStartedAtMs, and thinkingDurationMs deterministically', () => {
    let state = reduceAgentEvent(
      undefined,
      env(1, { type: 'turn.started', turnId: 'turn-t', userPrompt: 'Explain' }, 5000)
    )
    state = reduceAgentEvent(
      state,
      env(
        2,
        {
          type: 'message.delta',
          turnId: 'turn-t',
          messageId: 'think-t',
          role: 'thinking',
          delta: 'Analyzing...'
        },
        5200
      )
    )
    expect(state.turns[0]!.startedAtMs).toBe(5000)
    expect(state.turns[0]!.thinkingStartedAtMs).toBe(5200)
    expect(state.turns[0]!.thinkingDurationMs).toBeUndefined()

    state = reduceAgentEvent(
      state,
      env(
        3,
        {
          type: 'message.delta',
          turnId: 'turn-t',
          messageId: 'msg-t',
          role: 'assistant',
          delta: 'Here is the summary.'
        },
        6050
      )
    )
    expect(state.turns[0]!.thinkingDurationMs).toBe(850)

    state = reduceAgentEvent(
      state,
      env(4, { type: 'turn.finished', turnId: 'turn-t', outcome: 'completed' }, 6500)
    )
    expect(state.turns[0]!.finishedAtMs).toBe(6500)
    expect(state.turns[0]!.thinkingDurationMs).toBe(850)
  })

  it('keeps thinking and assistant messages separate when both share the same messageId', () => {
    let state = reduceAgentEvent(
      undefined,
      env(1, { type: 'turn.started', turnId: 'turn-same-id', userPrompt: 'Check' }, 1000)
    )
    state = reduceAgentEvent(
      state,
      env(
        2,
        {
          type: 'message.delta',
          turnId: 'turn-same-id',
          messageId: 'step-16',
          role: 'thinking',
          delta: 'Reasoning part 1. '
        },
        1200
      )
    )
    state = reduceAgentEvent(
      state,
      env(
        3,
        {
          type: 'message.delta',
          turnId: 'turn-same-id',
          messageId: 'step-16',
          role: 'thinking',
          delta: 'Reasoning part 2.'
        },
        1400
      )
    )
    state = reduceAgentEvent(
      state,
      env(
        4,
        {
          type: 'message.delta',
          turnId: 'turn-same-id',
          messageId: 'step-16',
          role: 'assistant',
          delta: 'Final answer '
        },
        1900
      )
    )
    state = reduceAgentEvent(
      state,
      env(
        5,
        {
          type: 'message.delta',
          turnId: 'turn-same-id',
          messageId: 'step-16',
          role: 'assistant',
          delta: 'part 2.'
        },
        2000
      )
    )

    const turn = state.turns[0]!
    expect(turn.thinkingStartedAtMs).toBe(1200)
    expect(turn.thinkingDurationMs).toBe(700)
    expect(turn.messages).toHaveLength(2)
    expect(turn.messages[0]).toMatchObject({
      messageId: 'step-16',
      role: 'thinking',
      text: 'Reasoning part 1. Reasoning part 2.'
    })
    expect(turn.messages[1]).toMatchObject({
      messageId: 'step-16',
      role: 'assistant',
      text: 'Final answer part 2.'
    })
  })
})

it('does not treat a startup notice in an idle Codex session as a pending reply', () => {
  let model = reduceAgentEvent(undefined, env(1, {
    type: 'agent.detected', agentKind: 'codex', mode: 'structured', confidence: 1, detectedBy: 'adapter'
  }))
  model = reduceAgentEvent(model, env(2, {
    type: 'message.delta', turnId: 'startup', role: 'system', messageId: 's', delta: 'Reading prompt from stdin...'
  }))
  expect(model.status).toBe('idle')
  expect(model.turns[0]?.status).toBe('completed')
  model = reduceAgentEvent(model, env(3, { type: 'turn.started', turnId: 'real', userPrompt: 'hello' }))
  expect(model.turns[1]?.status).toBe('running')
})

it('keeps a Worker notification separate from user messages on replay', () => {
  const workerNotice = {worker:'sess_1',title:'Backend',seq:13,outcome:'completed'} as const
  const start = env(1,{type:'turn.started',turnId:'t',workerNotice})
  const model = reduceAgentEvent(reduceAgentEvent(undefined,start),start)
  expect(model.turns).toHaveLength(1)
  expect(model.turns[0]?.workerNotice).toEqual(workerNotice)
  expect(model.turns[0]?.userPrompt).toBeUndefined()
})

it('finalizes running tools and marks interruptedByRestart when daemon restarts mid-turn', () => {
  let state = reduceAgentEvent(
    undefined,
    env(1, { type: 'turn.started', turnId: 'turn-r', userPrompt: 'Do work' }, 1000)
  )
  state = reduceAgentEvent(
    state,
    env(
      2,
      {
        type: 'tool.started',
        turnId: 'turn-r',
        toolCallId: 'tool-1',
        toolName: 'bash',
        input: { command: 'pnpm test' }
      },
      1100
    )
  )
  state = reduceAgentEvent(
    state,
    env(
      3,
      {
        type: 'session.status',
        status: 'dormant',
        reason: 'Daemon restarted; session hibernated'
      },
      2000
    )
  )

  const turn = state.turns[0]!
  expect(turn.status).toBe('interrupted')
  expect(turn.interruptedByRestart).toBe(true)
  expect(turn.finishedAtMs).toBe(2000)
  expect(turn.tools[0]).toMatchObject({
    toolCallId: 'tool-1',
    status: 'interrupted',
    finishedAtMs: 2000
  })
})

it('finalizes running tools when turn.finished reports interrupted or failed', () => {
  let state = reduceAgentEvent(
    undefined,
    env(1, { type: 'turn.started', turnId: 'turn-i', userPrompt: 'Work' }, 1000)
  )
  state = reduceAgentEvent(
    state,
    env(
      2,
      {
        type: 'tool.started',
        turnId: 'turn-i',
        toolCallId: 'tool-running',
        toolName: 'read_file',
        input: { path: 'README.md' }
      },
      1100
    )
  )
  state = reduceAgentEvent(
    state,
    env(3, { type: 'turn.finished', turnId: 'turn-i', outcome: 'interrupted' }, 1500)
  )

  const turn = state.turns[0]!
  expect(turn.status).toBe('interrupted')
  expect(turn.interruptedByRestart).toBeUndefined()
  expect(turn.tools[0]).toMatchObject({
    toolCallId: 'tool-running',
    status: 'interrupted',
    finishedAtMs: 1500
  })
})

it('keeps attachment metadata across live deltas and leaves older turns without attachments', () => {
  const attachments = [{ id: 'ref', kind: 'file' as const, name: 'notes.md', mimeType: 'text/markdown', size: 5 }]
  const model = reduceAgentEvent(undefined, env(1, { type: 'turn.started', turnId: 't', attachments }))
  const next = reduceAgentEvent(model, env(2, {
    type: 'message.delta', role: 'assistant', turnId: 't', messageId: 'm', delta: 'ok'
  }))
  expect(next.turns[0]?.attachments).toEqual(attachments)
  expect(reduceAgentEvent(next, env(3, { type: 'turn.started', turnId: 'old' })).turns[1]!.attachments).toBeUndefined()
})

it('preserves session state without returning undefined on unknown future AgentEvent types', () => {
  const existing = reduceAgentEvent(
    undefined,
    env(1, { type: 'turn.started', turnId: 't1', userPrompt: 'hello' })
  )
  const unknownEvent = { type: 'future.unknown_event', payload: { x: 1 } } as unknown as Parameters<
    typeof reduceAgentEvent
  >[1]['event']

  const afterUnknown = reduceAgentEvent(existing, env(2, unknownEvent))
  expect(afterUnknown).toBe(existing)
  expect(afterUnknown.lastSeq).toBe(1)

  const fromEmpty = reduceAgentEvent(undefined, env(1, unknownEvent))
  expect(fromEmpty).toBeDefined()
  expect(fromEmpty.lastSeq).toBe(0)
  expect(fromEmpty.turns).toEqual([])
})

it('splits reused message IDs at tool boundaries even within one millisecond', () => {
  const delta = { type: 'message.delta', turnId: 't', role: 'assistant', messageId: 'm', delta: 'a' } as const
  let state = reduceAgentEvent(undefined, env(1, delta, 100))
  state = reduceAgentEvent(state, env(2, {
    type: 'tool.started', turnId: 't', toolCallId: 'c', toolName: 'File x', toolKind: 'read', input: {}
  }, 100))
  state = reduceAgentEvent(state, env(3, { ...delta, delta: 'b' }, 100))
  state = reduceAgentEvent(state, env(4, { ...delta, delta: 'c' }, 100))
  expect(state.turns[0]?.messages).toMatchObject([{ text: 'abc' }])
  expect(state.turns[0]?.messageSegments).toMatchObject([{ startSeq: 1, text: 'a' }, { startSeq: 3, text: 'bc' }])
  expect(state.turns[0]?.tools[0]).toMatchObject({ startSeq: 2, toolKind: 'read' })
})

it('tracks turn retry countdown metadata on session.status and clears it on resumed output or finish, marking failed turns as error', () => {
  let state = reduceAgentEvent(
    undefined,
    env(1, { type: 'turn.started', turnId: 'turn-429', userPrompt: 'Refactor' }, 1000)
  )
  state = reduceAgentEvent(
    state,
    env(
      2,
      {
        type: 'session.status',
        status: 'running',
        reason: '429 Too Many Requests',
        retry: {
          turnId: 'turn-429',
          attempt: 1,
          maxAttempts: 4,
          delayMs: 5000,
          retryAtMs: 6000,
          reason: '429 Too Many Requests'
        }
      },
      1100
    )
  )
  expect(state.status).toBe('running')
  expect(state.turns[0]?.retry).toMatchObject({
    turnId: 'turn-429',
    attempt: 1,
    maxAttempts: 4,
    retryAtMs: 6000
  })

  // Streaming a delta immediately clears the retry banner
  state = reduceAgentEvent(
    state,
    env(
      3,
      {
        type: 'message.delta',
        turnId: 'turn-429',
        messageId: 'm1',
        role: 'assistant',
        delta: 'Working...'
      },
      6100
    )
  )
  expect(state.turns[0]?.retry).toBeUndefined()

  // Final failed turn sets session status to error and retains statusReason
  state = reduceAgentEvent(
    state,
    env(
      4,
      {
        type: 'turn.finished',
        turnId: 'turn-429',
        outcome: 'failed',
        errorMessage: 'Quota exhausted'
      },
      6500
    )
  )
  expect(state.status).toBe('error')
  expect(state.statusReason).toBe('Quota exhausted')
  expect(state.turns[0]?.status).toBe('failed')

  // Starting a subsequent turn clears statusReason and moves back to running
  state = reduceAgentEvent(
    state,
    env(5, { type: 'turn.started', turnId: 'turn-next', userPrompt: 'Retry now' }, 7000)
  )
  expect(state.status).toBe('running')
  expect(state.statusReason).toBeUndefined()
})

it('replays concurrent subagents in finish sequence across a split history page and reconnect', async () => {
  const { HistoryProjection } = await import('../../../../frontend/state-agents/internal/history-projection.js')
  const events = [
    env(1, { type: 'tool.started', turnId: 't', toolCallId: 's', toolName: 'spawnAgent', input: {} }),
    env(2, { type: 'tool.finished', turnId: 't', toolCallId: 's', ok: true, outputSummary: '',
      subagents: [{ id: 'a', task: 'review', status: 'running' }, { id: 'b', status: 'starting' }] }),
    env(3, { type: 'tool.finished', turnId: 't', toolCallId: 'wait', ok: true, outputSummary: '',
      subagents: [{ id: 'a', name: 'Reviewer', status: 'completed', message: 'done' }, { id: 'b' }] }),
    env(4, { type: 'tool.finished', turnId: 't', toolCallId: 'wait2', ok: true, outputSummary: '',
      subagents: [{ id: 'b', status: 'failed', message: 'error' }] })
  ]
  const projection = new HistoryProjection()
  projection.apply(events.slice(2, 3), false, true)
  projection.apply(events.slice(0, 2), true, false)
  projection.apply(events.slice(2), false, false)
  const full = new HistoryProjection()
  full.apply(events, false, false)
  expect(projection.turns).toEqual(full.turns)
  expect(projection.turns[0]?.subagents).toMatchObject([
    { id: 'a', task: 'review', name: 'Reviewer', status: 'completed', message: 'done', startedAtMs: 1100, finishedAtMs: 1300 },
    { id: 'b', status: 'failed', message: 'error', finishedAtMs: 1400 }
  ])
})
