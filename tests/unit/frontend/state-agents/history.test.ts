import { HistoryProjection, pageEvents } from '../../../../frontend/state-agents/internal/history-projection.js'
import { sessionFromReply } from '../../../../frontend/protocol-client/internal/session-reply.js'
import {
  createHarborError, createTrace, err, ok, type AgentEvent, type AgentEventEnvelope, type AgentHistoryPage,
  type Result, type SessionRecord
} from '@harbor/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clientDiagnostics, sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import {
  DEFAULT_HISTORY_PAGE_MAX_BYTES,
  resolveHistoryPageMaxBytes,
  useAgentsStore
} from '../../../../frontend/state-agents/index.js'

const SESSION: SessionRecord = {
  sessionId: 'one', workspaceId: 'workspace', cwd: '/', title: 'agent',
  agentMode: 'structured', agentKind: 'codex', status: 'idle', cols: 100, rows: 32,
  createdAtMs: 1, updatedAtMs: 1
}
const id = SESSION.sessionId
const state = useAgentsStore.getState
const readOptions = expect.objectContaining({ retry: false, signal: expect.any(AbortSignal) })
const model = () => state().bySession[id]!
const view = () => state().historyBySession[id]!
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function event(seq: number, body: AgentEvent): AgentEventEnvelope {
  return { sessionId: id, workspaceId: SESSION.workspaceId, seq, timestampMs: seq * 10, event: body }
}
const start = event(1, { type: 'turn.started', turnId: 't', userPrompt: 'Keep this prompt' })
function delta(seq: number, text = String(seq)) {
  return event(seq, { type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: text })
}
function approval(seq: number, requestId = 'a') {
  return event(seq, { type: 'approval.requested', turnId: 't', requestId, action: 'read', title: 'Review', detail: {} })
}
function page(events: AgentEventEnvelope[], overrides: Partial<AgentHistoryPage> = {}): AgentHistoryPage {
  const fromSeq = events[0]?.seq ?? 0
  const toSeq = events.at(-1)?.seq ?? 0
  return {
    sessionId: id, events, fromSeq, toSeq, throughSeq: toSeq, gaps: [], hasOlder: fromSeq > 1,
    hasNewer: false, partialStart: false, partialEnd: false, ...overrides
  }
}
function deferred() {
  let send!: (page: AgentHistoryPage) => void
  const result = new Promise<Result<AgentHistoryPage>>(resolve => { send = page => resolve(ok(page)) })
  return { result, send }
}
function rpc() {
  return vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok(page([])))
}

beforeEach(() => {
  state().reset()
  state().seedFromSession(SESSION)
  state().setHistoryConnected(true)
})
afterEach(() => {
  state().reset()
  vi.restoreAllMocks()
})

describe('history ownership', () => {
  it('invalidates stale mode across A → B → A and ignores a delayed prior subscription', async () => {
    const snapshot = (mode: string) => page([], { configOptions: [
      { id: 'mode', name: 'Mode', currentValue: mode, type: 'select', options: [] }
    ] })
    const old = deferred()
    const fresh = deferred()
    const call = rpc().mockResolvedValueOnce(ok(snapshot('bypass')))
    const release = state().retainHistory(id, 'live')
    await flush()
    expect(view().configReady).toBe(true)
    release()
    expect(view().configReady).toBe(false)
    expect(model().configOptions).toEqual([])
    call.mockReturnValueOnce(old.result)
    const releaseAgain = state().retainHistory(id, 'live')
    await flush()
    releaseAgain()
    const other = 'two'
    state().seedFromSession({ ...SESSION, sessionId: other })
    call.mockResolvedValueOnce(ok({ ...snapshot('default'), sessionId: other }))
    const leaveOther = state().retainHistory(other, 'live')
    await flush()
    expect(state().bySession[other]?.configOptions[0]?.currentValue).toBe('default')
    leaveOther()
    call.mockReturnValueOnce(fresh.result)
    state().retainHistory(id, 'live')
    await flush()
    old.send(snapshot('bypass'))
    await flush()
    expect(view()).toMatchObject({ configReady: false, loading: false })
    expect(model().configOptions).toEqual([])
    fresh.send(snapshot('plan'))
    await flush()
    expect(model().configOptions[0]?.currentValue).toBe('plan')
    expect(view().configReady).toBe(true)
    state().setHistoryConnected(false)
    expect(view().configReady).toBe(false)
    expect(model().configOptions).toEqual([])
  })

  it('shares the initial page, unsubscribes once and does not kill the session on release', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([start])))
    const releaseA = state().retainHistory(id, 'live')
    const releaseB = state().retainHistory(id, 'live')
    const inspect = state().retainHistory(id, 'readonly')
    await flush()
    expect(call.mock.calls).toEqual([['agent.subscribe', { sessionId: id, paged: true, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions]])
    releaseA()
    releaseA()
    inspect()
    expect(call).toHaveBeenCalledOnce()
    releaseB()
    releaseB()
    expect(call.mock.calls.slice(1)).toEqual([['agent.unsubscribe', { sessionId: id }]])
    state().applyAgentEvent(delta(2))
    expect(model().turns[0]!.messages).toEqual([])
    expect(model().lastSeq).toBe(1)
  })

  it('cancels an unmounted retain and reads archived history without subscribing or waking', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([start, approval(2)])))
    state().retainHistory(id, 'live')()
    await flush()
    expect(call).not.toHaveBeenCalled()
    state().seedFromSession({ ...SESSION, status: 'dormant', management: 'archived' })
    const close = state().retainHistory(id, 'readonly')
    await flush()
    expect(model().status).toBe('dormant')
    expect(model().approvals).toEqual([])
    expect(view().approvals[0]?.requestId).toBe('a')
    close()
    expect(call.mock.calls).toEqual([['agent.history', { sessionId: id, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions]])
  })

  it('retains a failed turn across archive and restore without marking the whole runtime failed', async () => {
    rpc().mockResolvedValueOnce(ok(page([start, event(2, {
      type: 'turn.finished', turnId: 't', outcome: 'failed', errorMessage: 'turn failed'
    })])))
    const release = state().retainHistory(id, 'live')
    await flush()
    const history = model()
    expect(history.status).toBe('idle')
    expect(history.turns[0]?.status).toBe('failed')
    state().seedFromSession({ ...SESSION, management: 'archived', status: 'dormant' })
    release()
    state().seedFromSession({ ...SESSION, management: 'active', status: 'dormant' })
    expect(model().turns).toBe(history.turns)
  })

  it('rejects a late response on release, re-open, removal and reset', async () => {
    const old = deferred()
    const call = rpc().mockReturnValueOnce(old.result)
    const close = state().retainHistory(id, 'live')
    await flush()
    close()
    expect(call.mock.calls[0]?.[3]?.signal?.aborted).toBe(true)
    call.mockResolvedValueOnce(ok(page([start])))
    state().retainHistory(id, 'live')
    await flush()
    old.send(page([start, delta(2, 'stale')]))
    await flush()
    expect(model().lastSeq).toBe(1)

    const late = deferred()
    call.mockReturnValueOnce(late.result)
    const retry = state().retryHistory(id)
    state().removeAgentSession(id)
    late.send(page([delta(2)]))
    await retry
    state().seedFromSession(SESSION)
    state().applyAgentEvent(delta(3))
    state().retainHistory(id, 'live')
    await flush()
    expect(state().bySession).toEqual({})
    expect(state().historyBySession).toEqual({})

    state().reset()
    state().setHistoryConnected(true)
    const changedHost = deferred()
    call.mockReturnValueOnce(changedHost.result)
    state().retainHistory(id, 'live')
    await flush()
    state().reset()
    changedHost.send(page([start]))
    await flush()
    expect(state().bySession).toEqual({})
    expect(state().historyBySession).toEqual({})
  })
})

describe('incremental replay', () => {
  it('uses independent cursors on reconnect and buffers live frames across multiple pages', async () => {
    const second = 'second'
    const other = { ...delta(6), sessionId: second }
    state().seedFromSession({ ...SESSION, sessionId: second })
    state().seedFromSession({ ...SESSION, sessionId: 'unopened' })
    const call = rpc().mockResolvedValueOnce(ok(page([start])))
      .mockResolvedValueOnce(ok(page([other], { sessionId: second })))
    state().retainHistory(id, 'live')
    state().retainHistory(second, 'live')
    await flush()
    state().setHistoryConnected(false)
    state().applyAgentEvent(delta(2, 'offline'))
    const next = deferred()
    call.mockResolvedValueOnce(ok(page([delta(2)], { throughSeq: 4, hasNewer: true })))
      .mockResolvedValueOnce(ok(page([], { sessionId: second, throughSeq: 6 })))
      .mockReturnValueOnce(next.result)
    state().setHistoryConnected(true)
    state().setHistoryConnected(true)
    await flush()
    state().applyAgentEvent(delta(5))
    state().applyAgentEvent(delta(4))
    expect(model().lastSeq).toBe(2)
    next.send(page([delta(3), delta(4)]))
    await flush()
    expect(call.mock.calls.slice(2)).toEqual([
      ['agent.subscribe', { sessionId: id, paged: true, afterSeq: 1, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions],
      ['agent.subscribe', { sessionId: second, paged: true, afterSeq: 6, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions],
      ['agent.history', { sessionId: id, afterSeq: 2, throughSeq: 4, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions]
    ])
    expect(model().turns[0]!.messages[0]!.text).toBe('2345')
    expect(model().lastSeq).toBe(5)
    expect(state().bySession[second]!.lastSeq).toBe(6)
  })

  it('merges a live turn arriving before the snapshot and suppresses identical replay frames', async () => {
    const pending = deferred()
    rpc().mockReturnValueOnce(pending.result)
    state().retainHistory(id, 'live')
    await flush()
    state().applyAgentEvent(event(3, { type: 'turn.finished', turnId: 't', outcome: 'completed' }))
    state().applyAgentEvent(delta(2))
    pending.send(page([start, delta(2), delta(2)]))
    await flush()
    expect(model().turns[0]?.status).toBe('completed')
    expect(model().turns[0]?.messages[0]?.text).toBe('2')
  })

  it('holds 12 until 11 arrives and ignores foreign or duplicate frames', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([delta(10)])))
    state().retainHistory(id, 'live')
    await flush()
    state().applyAgentEvent(delta(12))
    expect(model().lastSeq).toBe(10)
    state().applyAgentEvent({ ...delta(11), workspaceId: 'other' })
    state().applyAgentEvent(delta(11))
    state().applyAgentEvent(delta(11))
    state().applyAgentEvent(delta(12))
    await flush()
    expect(model().turns[0]?.messages[0]?.text).toBe('101112')
    expect(model().lastSeq).toBe(12)
    expect(call).toHaveBeenCalledOnce()
  })

  it('repairs a missing frame and skips only confirmed gaps, including very sparse ranges', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([delta(10)])))
      .mockResolvedValueOnce(ok(page([delta(11)])))
      .mockResolvedValueOnce(ok(page([], {
        throughSeq: 9000000, fromSeq: 13, toSeq: 9000000, gaps: [
          { fromSeq: 13, toSeq: 13, reason: 'oversized' },
          { fromSeq: 14, toSeq: 8999999, reason: 'missing' },
          { fromSeq: 9000000, toSeq: 9000000, reason: 'invalid' }
        ]
      })))
    state().retainHistory(id, 'live')
    await flush()
    state().applyAgentEvent(delta(12))
    await flush()
    expect(call).toHaveBeenLastCalledWith('agent.history', { sessionId: id, afterSeq: 10, throughSeq: 11, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(model().lastSeq).toBe(12)
    expect(view().incomplete).toBe(false)
    state().notifyHistoryGap(id, 9000000)
    await flush()
    expect(view().incomplete).toBe(true)
    expect(model().lastSeq).toBe(9000000)
    state().applyAgentEvent(delta(9000001))
    expect(model().lastSeq).toBe(9000001)
  })

  it('suspends stale approvals after a failed gap repair until a fresh subscription catches up', async () => {
    const current = approval(2)
    const resolved = event(3, { type: 'approval.resolved', requestId: 'a', decision: 'allow', resolvedBy: 'user' })
    const call = rpc().mockResolvedValueOnce(ok(page([start, current], { pendingApprovals: [current] })))
      .mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'Repair stalled')))
      .mockResolvedValueOnce(ok(page([resolved, delta(4), delta(5)], { pendingApprovals: [] })))
    state().retainHistory(id, 'live')
    await flush()
    expect(model().approvals).toHaveLength(1)
    state().applyAgentEvent(delta(4))
    await flush()
    expect(view().error).toBe('Repair stalled')
    expect(model().approvals).toEqual([])
    expect(await state().approve(id, 'a', 'deny')).toBe(false)
    state().applyAgentEvent(delta(5))
    await flush()
    expect(call).toHaveBeenCalledTimes(2)
    await state().retryHistory(id)
    expect(call).toHaveBeenLastCalledWith('agent.subscribe', { sessionId: id, paged: true, afterSeq: 2, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(view().error).toBeNull()
    expect(model().lastSeq).toBe(5)
    expect(model().turns[0]?.messages[0]?.text).toBe('45')
    expect(view().approvals[0]?.status).toBe('allowed')
  })

  it('does not advance across unconfirmed holes or a foreign session, and retries from the last good cursor', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([start])))
      .mockResolvedValueOnce(ok(page([delta(2), delta(4)])))
      .mockResolvedValueOnce(ok(page([{ ...delta(2), sessionId: 'foreign' }])))
      .mockResolvedValueOnce(ok(page([delta(2)])))
    state().retainHistory(id, 'live')
    await flush()
    await state().retryHistory(id)
    expect(view().error).toBeTruthy()
    expect(model().lastSeq).toBe(1)
    await state().retryHistory(id)
    expect(view().error).toBeTruthy()
    expect(model().lastSeq).toBe(1)
    await state().retryHistory(id)
    expect(call).toHaveBeenLastCalledWith('agent.subscribe', { sessionId: id, paged: true, afterSeq: 1, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(view().error).toBeNull()
    expect(model().lastSeq).toBe(2)
  })
})

describe('older pages, runtime authority and approval boundaries', () => {
  it('stages partial pages until a turn boundary and replays once with concurrent live events', async () => {
    const boundary = deferred()
    const call = rpc().mockResolvedValueOnce(ok(page([delta(5)])))
      .mockResolvedValueOnce(ok(page([delta(4)], { partialStart: true, throughSeq: 5 })))
      .mockReturnValueOnce(boundary.result)
    state().retainHistory(id, 'live')
    await flush()
    const tail = model()
    const loading = state().loadOlder(id)
    await flush()
    expect(model()).toBe(tail)
    expect(view().loadingOlder).toBe(true)
    await state().loadOlder(id)
    expect(call).toHaveBeenCalledTimes(3)
    expect(call.mock.calls[2]?.[1]).toMatchObject({ beforeSeq: 4, throughSeq: 5 })
    state().applyAgentEvent(delta(6))
    boundary.send(page([{ ...start, seq: 2 }, delta(3)], { throughSeq: 5 }))
    await loading
    expect(view()).toMatchObject({ hasOlder: true, partialStart: false, loadingOlder: false, error: null })
    expect(model().turns).toMatchObject([{ userPrompt: 'Keep this prompt', messages: [{ text: '3456' }] }])
  })

  it('bounds partial reads and resumes from the oldest committed cursor', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([delta(6)])))
    for (const seq of [5, 4, 3, 2]) {
      call.mockResolvedValueOnce(ok(page([delta(seq)], { throughSeq: 6, partialStart: true })))
    }
    call.mockResolvedValueOnce(ok(page([start], { throughSeq: 6 })))
    state().retainHistory(id, 'live')
    await flush()
    await state().loadOlder(id)
    expect(call).toHaveBeenCalledTimes(5)
    expect(view()).toMatchObject({ loadingOlder: false, partialStart: true, hasOlder: true })
    await state().loadOlder(id)
    expect(model().turns).toMatchObject([{ userPrompt: 'Keep this prompt', messages: [{ text: '23456' }] }])
    expect(view().hasOlder).toBe(false)
  })

  it('retries a failed continuation without committing or duplicating a partial turn', async () => {
    const middle = ok(page([delta(2)], { throughSeq: 3, partialStart: true }))
    rpc().mockResolvedValueOnce(ok(page([delta(3)]))).mockResolvedValueOnce(middle)
      .mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'slow continuation')))
      .mockResolvedValueOnce(middle).mockResolvedValueOnce(ok(page([start], { throughSeq: 3 })))
    state().retainHistory(id, 'live')
    await flush()
    const tail = model()
    await state().loadOlder(id)
    expect(model()).toBe(tail)
    expect(view()).toMatchObject({ loadingOlder: false, olderFailed: true, error: 'slow continuation' })
    await state().retryHistory(id)
    expect(model().turns).toMatchObject([{ messages: [{ text: '23' }] }])
    expect(view()).toMatchObject({ olderFailed: false, error: null, hasOlder: false })
  })

  it('merges a split turn, tool and approval across pages without moving the live cursor backwards', async () => {
    const earlier = deferred()
    const config = [{ type: 'select' as const, id: 'm', name: 'Model', currentValue: 'current', options: [] }]
    const reply = page([
      delta(6, 'world'),
      event(7, { type: 'tool.finished', toolCallId: 'tool', turnId: 't', ok: true, outputSummary: 'done' }),
      event(8, { type: 'approval.resolved', requestId: 'a', decision: 'allow', resolvedBy: 'user' })
    ], { partialStart: true, pendingApprovals: [], configOptions: config })
    const call = rpc().mockResolvedValueOnce(ok(reply)).mockReturnValueOnce(earlier.result)
    state().retainHistory(id, 'live')
    await flush()
    expect(view()).toMatchObject({ hasOlder: true, partialStart: true, loadingOlder: false })
    const loading = state().loadOlder(id)
    await state().loadOlder(id)
    expect(call).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenLastCalledWith('agent.history', { sessionId: id, throughSeq: 8, beforeSeq: 6, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(view().loadingOlder).toBe(true)
    state().applyAgentEvent(delta(9, '!'))
    state().applyAgentEvent(event(10, { type: 'turn.finished', turnId: 't', outcome: 'completed' }))
    state().applyAgentEvent(event(11, { type: 'turn.started', turnId: 'next' }))
    const newest = model().turns.at(-1)
    earlier.send(page([
      start,
      event(2, { type: 'config.updated', options: [] }),
      delta(3, 'hello '),
      event(4, { type: 'tool.started', toolCallId: 'tool', turnId: 't', toolName: 'read', input: { path: 'test' } }),
      approval(5)
    ], { throughSeq: 8, hasNewer: true }))
    await loading
    expect(view()).toMatchObject({ hasOlder: false, partialStart: false, loadingOlder: false })
    expect(model().turns.map(t => t.turnId)).toEqual(['t', 'next'])
    expect(model().turns.at(-1)).toBe(newest)
    expect(model().turns[0]).toMatchObject({
      userPrompt: 'Keep this prompt', status: 'completed',
      messages: [{ text: 'hello world!' }],
      tools: [{ status: 'completed', toolName: 'read', outputSummary: 'done' }]
    })
    expect(view().approvals[0]?.status).toBe('allowed')
    expect(model()).toMatchObject({ status: 'running', lastSeq: 11, approvals: [], configOptions: config })
  })

  it('keeps the live state intact on an older-page error, and retries the correct direction', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([delta(2)])))
      .mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'slow history')))
      .mockResolvedValueOnce(ok(page([start], { throughSeq: 2 })))
    state().retainHistory(id, 'live')
    await flush()
    await state().loadOlder(id)
    expect(view()).toMatchObject({ loadingOlder: false, error: 'slow history' })
    state().applyAgentEvent(delta(3))
    await state().retryHistory(id)
    expect(call).toHaveBeenLastCalledWith('agent.history', { sessionId: id, throughSeq: 2, beforeSeq: 2, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(view().error).toBeNull()
    expect(model().lastSeq).toBe(3)
    expect(model().turns[0]?.messages[0]?.text).toBe('23')
  })

  it('separates current approvals from old requests and strips authority on disconnect or release', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([start, approval(2, 'stale'), approval(3, 'active')], {
      pendingApprovals: [approval(3, 'active')]
    })))
    const close = state().retainHistory(id, 'live')
    const inspect = state().retainHistory(id, 'readonly')
    await flush()
    expect(view().approvals.map(item => item.requestId)).toEqual(['stale', 'active'])
    expect(model().approvals.map(item => item.requestId)).toEqual(['active'])
    state().applyAgentEvent(event(4, {
      type: 'approval.resolved', requestId: 'active', decision: 'deny', resolvedBy: 'user'
    }))
    expect(model().approvals).toEqual([])
    state().applyAgentEvent(approval(5, 'live'))
    expect(model().approvals.map(item => item.requestId)).toEqual(['live'])
    state().setHistoryConnected(false)
    // Transient disconnect keeps approval cards rendered to avoid UI flicker,
    // while still blocking approve() until reconnect confirms authority.
    expect(model().approvals.map(item => item.requestId)).toEqual(['live'])
    expect(await state().approve(id, 'live', 'allow')).toBe(false)
    expect(call.mock.calls.filter(([method]) => method === 'agent.approve')).toHaveLength(0)
    call.mockResolvedValue(ok(page([], { throughSeq: 5, pendingApprovals: [approval(5, 'live')] })))
    state().setHistoryConnected(true)
    await flush()
    expect(model().approvals.map(item => item.requestId)).toEqual(['live'])
    close()
    await flush()
    expect(call.mock.calls.filter(([method]) => method === 'agent.unsubscribe')).toHaveLength(1)
    expect(model().approvals).toEqual([])
    expect(view().approvals.map(item => item.status)).toEqual(['pending', 'denied', 'pending'])
    inspect()
  })

  it('never reopens a historical pending card when a missing approval is already resolved', async () => {
    const call = rpc().mockResolvedValueOnce(ok(page([start])))
      .mockResolvedValueOnce(ok(page([approval(2)])))
      .mockResolvedValueOnce(ok(page([], { throughSeq: 2, pendingApprovals: [] })))
    state().retainHistory(id, 'live')
    await flush()
    const active: string[] = []
    const stop = useAgentsStore.subscribe(() => {
      for (const item of model().approvals) active.push(item.requestId)
    })
    state().notifyHistoryGap(id, 2)
    await flush()
    stop()
    expect(call).toHaveBeenLastCalledWith('agent.subscribe', { sessionId: id, paged: true, afterSeq: 2, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(active).toEqual([])
    expect(view().approvals).toHaveLength(1)
  })

  it('discards older and catch-up replies after disconnect, then restores from the correct cursor', async () => {
    const old = deferred()
    const lost = deferred()
    const call = rpc().mockResolvedValueOnce(ok(page([delta(10)])))
      .mockResolvedValueOnce(ok(page([delta(9)], { throughSeq: 10, partialStart: true })))
      .mockReturnValueOnce(old.result)
      .mockReturnValueOnce(lost.result)
      .mockResolvedValueOnce(ok(page([delta(11)])))
    state().retainHistory(id, 'live')
    await flush()
    const older = state().loadOlder(id)
    await flush()
    state().setHistoryConnected(false)
    state().setHistoryConnected(true)
    await flush()
    state().setHistoryConnected(false)
    state().setHistoryConnected(true)
    await flush()
    old.send(page([delta(8)], { throughSeq: 10 }))
    lost.send(page([delta(11, 'old')]))
    await older
    await flush()
    expect(call).toHaveBeenLastCalledWith('agent.subscribe', { sessionId: id, paged: true, afterSeq: 10, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(model().turns[0]?.messages[0]?.text).toBe('1011')
    expect(view()).toMatchObject({ loading: false, loadingOlder: false, error: null })
  })

  it('keeps loading false during silent incremental reconnect for both populated and empty sessions', async () => {
    const emptyId = 'empty-session'
    state().seedFromSession({ ...SESSION, sessionId: emptyId })
    const initial = deferred()
    const initialEmpty = deferred()
    const call = rpc()
      .mockReturnValueOnce(initial.result)
      .mockReturnValueOnce(initialEmpty.result)
    state().retainHistory(id, 'live')
    state().retainHistory(emptyId, 'live')
    await flush()
    expect(view().loading).toBe(true)
    expect(state().historyBySession[emptyId]?.loading).toBe(true)

    initial.send(page([start]))
    initialEmpty.send(page([], { sessionId: emptyId, fromSeq: 0, toSeq: 0, throughSeq: 0 }))
    await flush()
    expect(view().loading).toBe(false)
    expect(state().historyBySession[emptyId]?.loading).toBe(false)

    // Reconnect: incremental catch-up must NOT flip loading back to true
    const loadingDuringReconnect: boolean[] = []
    const stop = useAgentsStore.subscribe((s) => {
      loadingDuringReconnect.push(Boolean(s.historyBySession[id]?.loading))
      loadingDuringReconnect.push(Boolean(s.historyBySession[emptyId]?.loading))
    })
    const reconnectPopulated = deferred()
    const reconnectEmpty = deferred()
    call
      .mockReturnValueOnce(reconnectPopulated.result)
      .mockReturnValueOnce(reconnectEmpty.result)
    state().setHistoryConnected(false)
    state().setHistoryConnected(true)
    await flush()
    expect(view().loading).toBe(false)
    expect(state().historyBySession[emptyId]?.loading).toBe(false)

    reconnectPopulated.send(page([delta(2)], { throughSeq: 2 }))
    reconnectEmpty.send(page([], { sessionId: emptyId, fromSeq: 0, toSeq: 0, throughSeq: 0 }))
    await flush()
    stop()
    expect(loadingDuringReconnect.every((flag) => flag === false)).toBe(true)
    expect(model().lastSeq).toBe(2)
  })
})

describe('approval dispatch', () => {
  it('rechecks server authority after an uncertain write and never resends the decision', async () => {
    const trace = createTrace()
    const fresh = deferred()
    const call = rpc().mockResolvedValueOnce(ok(page([start])))
      .mockResolvedValueOnce(err(createHarborError('OUTCOME_UNKNOWN', 'Check the latest state')))
      .mockResolvedValueOnce(ok({ unsubscribed: true }))
      .mockReturnValueOnce(fresh.result)
    state().retainHistory(id, 'live')
    await flush()
    state().applyAgentEvent(approval(2, 'private-request'), trace)
    expect(model().approvals).toHaveLength(1)
    expect(await state().approve(id, 'private-request', 'allow', 'private-reason')).toBe(false)
    await flush()
    expect(model().approvals).toEqual([])
    expect(state().errorBySession[id]).toBe('Check the latest state')
    expect(state().outcomeUnknownBySession[id]).toBe(true)
    expect(await state().approve(id, 'private-request', 'deny')).toBe(false)
    expect(call.mock.calls[1]?.[3]?.parent).toMatchObject({ traceId: trace.traceId, parentSpanId: trace.spanId })
    expect(call).toHaveBeenLastCalledWith('agent.subscribe', { sessionId: id, paged: true, afterSeq: 2, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    fresh.send(page([], { throughSeq: 2, pendingApprovals: [] }))
    await flush()
    expect(await state().approve(id, 'private-request', 'allow')).toBe(false)
    expect(call.mock.calls.filter(([method]) => method === 'agent.approve')).toHaveLength(1)
    const records = clientDiagnostics.read({ limit: 500 }).records.filter(row => row.trace.traceId === trace.traceId)
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'approval.requested', phase: 'applied' }),
      expect.objectContaining({ name: 'agent.approve', phase: 'failed', outcome: 'unknown' })
    ]))
    expect(JSON.stringify(records)).not.toMatch(/private-request|private-reason/)
  })

  it('releases a server subscription even when the last view closes during an approval recheck', async () => {
    const current = approval(2)
    const call = rpc().mockResolvedValueOnce(ok(page([start, current], { pendingApprovals: [current] })))
      .mockResolvedValueOnce(err(createHarborError('OUTCOME_UNKNOWN', 'Check state')))
    const close = state().retainHistory(id, 'live')
    await flush()
    const stop = useAgentsStore.subscribe(state => {
      if (!state.bySession[id]?.approvals.length) close()
    })
    try {
      await state().approve(id, 'a', 'allow')
      await flush()
      expect(call.mock.calls.map(([method]) => method)).toEqual(['agent.subscribe', 'agent.approve', 'agent.unsubscribe'])
    } finally { stop() }
  })

  it('blocks history cards, duplicate clicks and stale actions while surfacing a live rejection', async () => {
    const current = approval(3, 'current')
    const call = rpc().mockResolvedValueOnce(ok(page([start, approval(2, 'stale'), current], {
      pendingApprovals: [current]
    }))).mockResolvedValueOnce(err(createHarborError('NOT_FOUND', 'Approval request expired')))
    const close = state().retainHistory(id, 'live')
    await flush()
    expect(await state().approve(id, 'stale', 'allow')).toBe(false)
    expect(call).toHaveBeenCalledOnce()
    const accepted = state().approve(id, 'current', 'allow')
    const duplicate = state().approve(id, 'current', 'deny')
    expect(await accepted).toBe(false)
    expect(await duplicate).toBe(false)
    expect(state().busyBySession[id]).toBe(false)
    expect(state().errorBySession[id]).toBe('Approval request expired')
    close()
    expect(await state().approve(id, 'current', 'allow')).toBe(false)
    expect(call.mock.calls.filter(([method]) => method === 'agent.approve')).toHaveLength(1)
  })

  it('drops active approval authority when a project is archived during a live subscription', async () => {
    const current = approval(2)
    const call = rpc().mockResolvedValueOnce(ok(page([start, current], { pendingApprovals: [current] })))
    state().retainHistory(id, 'live')
    await flush()
    expect(model().approvals).toHaveLength(1)
    state().seedFromSession({ ...SESSION, management: 'archived', status: 'dormant' })
    expect(model().approvals).toHaveLength(0)
    expect(call).toHaveBeenLastCalledWith('agent.unsubscribe', { sessionId: id })
    state().applyAgentEvent(approval(3))
    expect(model().approvals).toHaveLength(0)
    expect(model().status).toBe('dormant')
  })
})

describe('stalled history requests', () => {
  it('bounds buffered frames while stalled and fetches the overflow once from the committed log', async () => {
    const pending = deferred()
    const events = Array.from({ length: 600 }, (_, index) => delta(index + 2, 'x'))
    const call = rpc().mockReturnValueOnce(pending.result)
      .mockResolvedValueOnce(ok(page(events.slice(512))))
    state().retainHistory(id, 'live')
    await flush()
    for (const item of events) state().applyAgentEvent(item)
    expect(model().lastSeq).toBe(0)
    pending.send(page([start]))
    await flush()
    expect(call).toHaveBeenCalledTimes(2)
    expect(call).toHaveBeenLastCalledWith('agent.history', { sessionId: id, afterSeq: 513, throughSeq: 601, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES }, undefined, readOptions)
    expect(model().lastSeq).toBe(601)
    expect(model().turns[0]?.messages[0]?.text).toBe('x'.repeat(600))
  })

  it('rejects a validated response when deletion runs before the continuation microtask', async () => {
    const pending = deferred()
    rpc().mockReturnValueOnce(pending.result)
    state().retainHistory(id, 'live')
    await flush()
    pending.send(page([start]))
    await Promise.resolve()
    state().removeAgentSession(id)
    await flush()
    expect(state().bySession[id]).toBeUndefined()
    expect(state().historyBySession[id]).toBeUndefined()
  })

  it('never publishes a stale pending snapshot resolved by an already buffered live event', async () => {
    const pending = deferred()
    rpc().mockReturnValueOnce(pending.result)
    state().retainHistory(id, 'live')
    await flush()
    const active: string[] = []
    const stop = useAgentsStore.subscribe(() => {
      for (const item of model().approvals) active.push(item.requestId)
    })
    state().applyAgentEvent(event(3, {
      type: 'approval.resolved', requestId: 'a', decision: 'allow', resolvedBy: 'user'
    }))
    pending.send(page([start, approval(2)], { pendingApprovals: [approval(2)] }))
    await flush()
    stop()
    expect(active).toEqual([])
    expect(view().approvals[0]?.status).toBe('allowed')
  })
})

it('restores attachments when the start arrives on an older page and keeps legacy turns empty', async () => {
  const attachments = [{ id: 'a', kind: 'image' as const, name: 'x.png', size: 12, mimeType: 'image/png' }]
  rpc().mockResolvedValueOnce(ok(page([delta(2)], { partialStart: true })))
    .mockResolvedValueOnce(ok(page([event(1, { type: 'turn.started', turnId: 't', attachments })],
      { throughSeq: 2, hasNewer: true })))
  state().retainHistory(id, 'live')
  await flush()
  await state().loadOlder(id)
  expect(model().turns[0]?.attachments).toEqual(attachments)
  state().applyAgentEvent(event(3, { type: 'turn.started', turnId: 'legacy' }))
  expect(model().turns[1]!.attachments).toBeUndefined()
})

it('rejects a missing session and inconsistent history boundaries', () => {
  expect(sessionFromReply({ session: null })).toBeNull()
  expect(sessionFromReply(null)).toBeNull()
  expect(sessionFromReply({ ...SESSION, agentMode: "unknown" })).toBeNull()
  expect(() => pageEvents(page([start]), 'other')).toThrow('Invalid agent history page')
  expect(() => pageEvents(page([start], { fromSeq: 0 }), id)).toThrow('Invalid empty')
  expect(() => pageEvents(page([start], { toSeq: 2, throughSeq: 2 }), id)).toThrow('gap')
})

it('replays ordinary dormancy but keeps a single Agent switch in order across older pages', () => {
  const projection = new HistoryProjection()
  const agentSwitch = { from: 'codex', to: 'claude' }
  projection.apply([
    event(3, { type: 'session.status', status: 'dormant', reason: 'Daemon restarted' }),
    event(4, { type: 'session.status', status: 'dormant', agentSwitch }),
    event(5, { type: 'turn.started', turnId: 'next', userPrompt: 'Continue' })
  ], false, true)

  // The interrupted reply straddles two older pages. Only the status needs replay.
  projection.apply([delta(2, 'partial')], true, true)
  expect(projection.turns.filter(turn => turn.agentSwitch)).toHaveLength(1)
  projection.apply([start], true, false)
  expect(projection.turns).toMatchObject([
    { turnId: 't', userPrompt: 'Keep this prompt', messages: [{ text: 'partial' }],
      status: 'interrupted', interruptedByRestart: true },
    { agentSwitch, startedAtMs: 40 },
    { turnId: 'next', userPrompt: 'Continue', status: 'running' }
  ])
})

it('prepends a previously unseen turn before non-turn events', () => {
  const projection = new HistoryProjection()
  projection.apply([event(2, {
    type: 'agent.detected', agentKind: 'codex', mode: 'structured', confidence: 1, detectedBy: 'adapter'
  })], false, true)
  projection.apply([start], true, false)
  expect(projection.turns.map(turn => turn.turnId)).toEqual(['t'])
})

it('keeps the last confirmed cursor on unknown live and history events, then recovers commands', async () => {
  const future = event(2, { type: 'future.event' } as unknown as AgentEvent)
  const commands = [{ name: 'review', trigger: '/', kind: 'command' }] as const
  const call = rpc().mockResolvedValueOnce(ok(page([start])))
    .mockResolvedValueOnce(ok(page([future])))
    .mockResolvedValueOnce(ok(page([event(2, { type: 'commands.updated', commands })])))
  state().retainHistory(id, 'live')
  await flush()
  state().applyAgentEvent(future)
  await flush()
  expect(model().lastSeq).toBe(1)
  expect(view().error).toBeTruthy()
  await state().retryHistory(id)
  expect(call.mock.calls[2]?.[1]).toMatchObject({ afterSeq: 1 })
  expect(model().lastSeq).toBe(2)
  expect(model().availableCommands).toEqual(commands)
})

it('adapts history page maxBytes safely down on constrained E2EE maxFrameBytes and defaults to 2 MiB otherwise', async () => {
  expect(resolveHistoryPageMaxBytes(null)).toBe(2 * 1024 * 1024)
  expect(resolveHistoryPageMaxBytes({ maxFrameBytes: 4 * 1024 * 1024 })).toBe(2 * 1024 * 1024)
  expect(resolveHistoryPageMaxBytes({ maxFrameBytes: 1024 * 1024 })).toBe(
    Math.floor(1024 * 1024 * 0.6) - 64 * 1024
  )
  expect(resolveHistoryPageMaxBytes({ maxFrameBytes: 128 * 1024 })).toBe(64 * 1024)

  const baseSnap = sharedProtocolClient.getConnectionSnapshot()
  const constrainedSnap = { ...baseSnap, serverInfo: { maxFrameBytes: 1024 * 1024 } }
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue(constrainedSnap)
  state().setHistoryConnected(false)
  state().setHistoryConnected(true)
  const call = rpc().mockResolvedValueOnce(ok(page([start])))
  const release = state().retainHistory(id, 'live')
  await flush()
  expect(call).toHaveBeenCalledWith(
    'agent.subscribe',
    {
      sessionId: id,
      paged: true,
      maxBytes: Math.floor(1024 * 1024 * 0.6) - 64 * 1024
    },
    undefined,
    readOptions
  )
  release()
})

it('auto-heals an active && !ready channel via exponential backoff and cancels pending timers on release', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const call = rpc()
      .mockResolvedValueOnce(ok(page([start])))
      .mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'Relay hiccup')))
      .mockResolvedValueOnce(ok(page([delta(2, 'healed'), delta(3, '!')])))
    const release = state().retainHistory(id, 'live')
    await flush()
    expect(model().lastSeq).toBe(1)

    // Gap triggers repair -> fails -> channel enters active && !ready with olderFailed: false
    state().applyAgentEvent(delta(3, '!'))
    await flush()
    expect(view().error).toBe('Relay hiccup')
    expect(view().olderFailed).toBe(false)
    expect(call).toHaveBeenCalledTimes(2)

    // Advance backoff timer (1500ms) -> auto-heals and drains buffered live frame!
    await vi.advanceTimersByTimeAsync(1500)
    await flush()
    expect(call).toHaveBeenCalledTimes(3)
    expect(view().error).toBeNull()
    expect(model().lastSeq).toBe(3)
    expect(model().turns[0]?.messages[0]?.text).toBe('healed!')

    // If another failure happens and the consumer unmounts before backoff fires, timer is cancelled cleanly
    call.mockResolvedValueOnce(err(createHarborError('TIMEOUT', 'Second hiccup')))
    state().notifyHistoryGap(id, 5)
    await flush()
    expect(view().error).toBe('Second hiccup')
    const callsBeforeRelease = call.mock.calls.length
    release()
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()
    // Only agent.unsubscribe was called on release; no stray agent.subscribe timer fired!
    expect(call.mock.calls.slice(callsBeforeRelease)).toEqual([
      ['agent.unsubscribe', { sessionId: id }]
    ])
  } finally {
    vi.useRealTimers()
  }
})

it.each(['TIMEOUT', 'UNAUTHORIZED', 'NOT_FOUND'] as const)('bounds gap repair for %s for forty minutes', async code => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    const call = rpc().mockResolvedValueOnce(ok(page([start]))).mockResolvedValue(err(createHarborError(code, 'fixture')))
    const release = state().retainHistory(id, 'live')
    await flush()
    call.mockClear()
    state().applyAgentEvent(delta(3))
    await flush()
    await vi.advanceTimersByTimeAsync(600000)
    const count = code === 'TIMEOUT' ? 6 : 1
    expect(call).toHaveBeenCalledTimes(count)
    state().applyAgentEvent(delta(4))
    await vi.advanceTimersByTimeAsync(1800000)
    expect(call).toHaveBeenCalledTimes(count)
    await state().retryHistory(id)
    expect(call).toHaveBeenCalledTimes(count + 1)
    release()
  } finally { vi.useRealTimers() }
})

it('defers a hidden gap and isolates a rejected session from healthy live delivery', async () => {
  const second = 'second'
  state().seedFromSession({ ...SESSION, sessionId: second })
  const call = rpc().mockResolvedValueOnce(ok(page([start])))
    .mockResolvedValueOnce(ok(page([{ ...start, sessionId: second }], { sessionId: second })))
    .mockResolvedValue(err(createHarborError('UNAUTHORIZED', 'denied')))
  const release = state().retainHistory(id, 'live')
  const releaseOther = state().retainHistory(second, 'live')
  await flush()
  const doc = Object.assign(new EventTarget(), { hidden: true })
  const win = new EventTarget()
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  try {
    state().applyAgentEvent(delta(3))
    await flush()
    expect(call).toHaveBeenCalledTimes(2)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    win.dispatchEvent(new Event('online'))
    await flush()
    expect(view().error).toBe('denied')
    state().applyAgentEvent({ ...delta(2, 'live'), sessionId: second })
    state().applyAgentEvent(delta(4))
    await flush()
    expect(call).toHaveBeenCalledTimes(3)
    expect(state().bySession[second]?.lastSeq).toBe(2)
  } finally {
    vi.unstubAllGlobals()
    release()
    releaseOther()
  }
})

it('opens a long backlog in two reads and publishes only the frozen tail with queued live events', async () => {
  const call = rpc().mockResolvedValueOnce(ok(page([start])))
  const release = state().retainHistory(id, 'live')
  await flush()
  release()
  const tail = deferred()
  call.mockClear().mockResolvedValueOnce(ok(page(Array.from({ length: 160 }, (_, i) => delta(i + 2)), {
    throughSeq: 10001, hasNewer: true, pendingApprovals: [approval(500)]
  }))).mockReturnValueOnce(tail.result)
  state().retainHistory(id, 'live')
  await flush()
  expect(model().lastSeq).toBe(1)
  expect(call).toHaveBeenCalledTimes(2)
  expect(call.mock.calls[1]?.[1]).toEqual({ sessionId: id, throughSeq: 10001, maxBytes: DEFAULT_HISTORY_PAGE_MAX_BYTES })
  state().applyAgentEvent(delta(10002, 'live'))
  state().applyAgentEvent(delta(10001, 'duplicate'))
  tail.send(page([delta(10001, 'tail')], { partialStart: true }))
  await flush()
  expect(model().lastSeq).toBe(10002)
  expect(model().turns[0]?.messages[0]?.text).toBe('taillive')
  expect(model().approvals[0]?.requestId).toBe('a')
  expect(view()).toMatchObject({ configReady: true, hasOlder: true, partialStart: true, incomplete: false })
  call.mockResolvedValueOnce(ok(page([delta(10000, 'older')], { throughSeq: 10001 })))
  await state().loadOlder(id)
  expect(call.mock.calls[2]?.[1]).toMatchObject({ beforeSeq: 10001, throughSeq: 10001 })
  expect(model().turns[0]?.messages[0]?.text).toBe('oldertaillive')
  expect(model().lastSeq).toBe(10002)
})

it('keeps the cached transcript if the reader scrolls up while the tail is in flight', async () => {
  const call = rpc().mockResolvedValueOnce(ok(page([start])))
  let pinned = true
  state().retainHistory(id, 'live', () => pinned)
  await flush()
  state().setHistoryConnected(false)
  const tail = deferred()
  call.mockResolvedValueOnce(ok(page([delta(2)], { throughSeq: 162, hasNewer: true })))
    .mockReturnValueOnce(tail.result)
    .mockResolvedValueOnce(ok(page(Array.from({ length: 160 }, (_, i) => delta(i + 3)))))
  state().setHistoryConnected(true)
  await flush()
  pinned = false
  tail.send(page([delta(162)]))
  await flush()
  expect(call.mock.calls[3]?.[1]).toMatchObject({ afterSeq: 2, throughSeq: 162 })
  expect(model().turns[0]?.userPrompt).toBe('Keep this prompt')
  expect(model().lastSeq).toBe(162)
})
