// @vitest-environment happy-dom
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { createHarborError, err, hostKey, ok, RPC_METHOD, type Result, type SessionQueueSnapshot } from '@harbor/contracts'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { createQuoteItem } from '../../../../frontend/feature-agent-chat/internal/quote-helpers.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { createEmptyAgentSession, useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'

import { setupComposer, makeRecord } from './optimistic-send-fixture.js'

describe('Instant 0ms optimistic send, flicker-free reconciliation, failure recovery & queue UX', () => {
  const composer = setupComposer()
  const { textarea, sendBtn, setTextarea } = composer

  it('preserves SideChat draft and quotes when /btw or initial SideChatDrawer session creation fails', async () => {
    const sid = 'sess-side-preserve'
    const record = makeRecord(sid, { status: 'running', capabilities: ['interrupt', 'configure'] })
    const seeded = createEmptyAgentSession(sid, 'ws-1', { mode: 'structured', status: 'running' })
    useAgentsStore.setState({
      retainHistory: () => () => {},
      bySession: {
        [sid]: {
          ...seeded,
          turns: [
            {
              turnId: 't-1',
              userPrompt: 'Main question',
              status: 'completed',
              startedAtMs: 1000,
              messages: [
                {
                  messageId: 'm-1',
                  role: 'assistant',
                  text: 'Important excerpt to quote',
                  updatedAtMs: 1100
                }
              ],
              tools: []
            }
          ]
        }
      }
    })
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(
      ok({ version: 1, turn: 1, items: [] } satisfies SessionQueueSnapshot)
    )

    // Simulate failed side session creation returning null
    const onCreateSideChat = vi.fn(async () => null)

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane
            sessionId={sid}
            record={record}
            sideSessions={[]}
            onCreateSideChat={onCreateSideChat}
          />
        </>
      )
    })

    // Quote the assistant message into main composer, then run `/btw explain this`
    const quoteBtn = document.querySelector<HTMLButtonElement>(
      '.hb-chat__reply-meta :is(button, v-button)[aria-label*="Quote"], .hb-chat__reply-meta :is(button, v-button)[aria-label*="引用"]'
    )!
    expect(quoteBtn).toBeTruthy()
    await act(async () => {
      quoteBtn.click()
    })
    expect(document.querySelectorAll('.hb-chat > .hb-chat__dock .hb-chat__quote-chip').length).toBe(
      1
    )

    await act(async () => {
      setTextarea('/btw what does this mean?')
    })
    await act(async () => {
      sendBtn().click()
    })

    expect(onCreateSideChat).toHaveBeenCalledTimes(1)
    const drawer = document.querySelector('.hb-side-drawer')!
    expect(drawer.getAttribute('data-state')).toBe('open')
    // Draft and quote chip MUST be preserved inside SideChatDrawer on creation failure!
    expect(textarea(drawer).value).toBe('what does this mean?')
    expect(drawer.querySelectorAll('.hb-chat__quote-chip').length).toBe(1)
    const feed = drawer.querySelector<HTMLElement>('.hb-side-drawer__feed')!
    const jump = drawer.querySelector<HTMLElement>('.hb-chat__jump-btn')!
    Object.defineProperties(feed, {
      clientHeight: { value: 320 },
      scrollHeight: { value: 920 }
    })
    feed.scrollTop = 600
    act(() => { feed.dispatchEvent(new Event('scroll')) })
    feed.scrollTop -= 8
    act(() => { feed.dispatchEvent(new Event('scroll')) })
    expect(jump.tabIndex).toBe(0)
    act(() => jump.click())
    expect(feed.scrollTop).toBe(920)
    expect(jump.tabIndex).toBe(-1)
    expect(textarea(drawer).value).toBe('what does this mean?')
    expect(drawer.querySelectorAll('.hb-chat__quote-chip').length).toBe(1)
    expect(createQuoteItem({ text: 'check' }).text).toBe('check')
  })

  it('updates cross-host remote session status and capabilities immediately in applyAgentSessionHint even when target.capabilities is populated', () => {
    const peerHost = 'f'.repeat(64)
    const remoteSid = hostKey(peerHost, 'sess-remote-1')
    const remoteRecord = makeRecord(remoteSid, {
      workspaceId: hostKey(peerHost, 'ws-1'),
      status: 'idle',
      capabilities: ['rename', 'send', 'configure', 'archive']
    })

    const store = useTerminalsStore.getState()
    store.applySessionEvent({ type: 'session.created', session: remoteRecord })

    // 1. turn.started -> running, switches send -> interrupt
    store.applyAgentSessionHint({
      sessionId: remoteSid,
      workspaceId: remoteRecord.workspaceId,
      seq: 1,
      timestampMs: 2000,
      event: { type: 'turn.started', turnId: 't-1', userPrompt: 'hi' }
    })
    let cur = useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSid)!
    expect(cur.status).toBe('running')
    expect(cur.capabilities).toContain('interrupt')
    expect(cur.capabilities).not.toContain('send')

    // 2. approval.requested -> waiting_approval, adds approve
    store.applyAgentSessionHint({
      sessionId: remoteSid,
      workspaceId: remoteRecord.workspaceId,
      seq: 2,
      timestampMs: 2100,
      event: {
        type: 'approval.requested',
        turnId: 't-1',
        requestId: 'req-1',
        action: 'Bash',
        title: 'Run cmd',
        detail: {}
      }
    })
    cur = useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSid)!
    expect(cur.status).toBe('waiting_approval')
    expect(cur.capabilities).toContain('approve')
    expect(cur.pendingApprovalCount).toBe(1)

    // 3. approval.resolved -> returns to running immediately
    store.applyAgentSessionHint({
      sessionId: remoteSid,
      workspaceId: remoteRecord.workspaceId,
      seq: 3,
      timestampMs: 2200,
      event: {
        type: 'approval.resolved',
        requestId: 'req-1',
        decision: 'allow',
        resolvedBy: 'user'
      }
    })
    cur = useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSid)!
    expect(cur.status).toBe('running')
    expect(cur.pendingApprovalCount).toBe(0)

    // 4. turn.finished -> idle, restores send capability
    store.applyAgentSessionHint({
      sessionId: remoteSid,
      workspaceId: remoteRecord.workspaceId,
      seq: 4,
      timestampMs: 2300,
      event: { type: 'turn.finished', turnId: 't-1', outcome: 'completed' }
    })
    cur = useTerminalsStore.getState().sessions.find((s) => s.sessionId === remoteSid)!
    expect(cur.status).toBe('idle')
    expect(cur.capabilities).toContain('send')
    expect(cur.capabilities).not.toContain('interrupt')
  })

  it('retains placement="turn" optimistic bubble across pre-drain (sending: undefined) and post-drain (items: []) queue snapshots until turn.started arrives, and cleans up ghost bubbles on interrupt or settled idle', async () => {
    const sid = 'sess-handover-smooth'
    const record = makeRecord(sid, { status: 'idle', capabilities: ['send', 'configure'] })
    useAgentsStore.getState().seedFromSession(record)

    vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method, params) => {
      if (method === RPC_METHOD.AGENT_QUEUE) {
        return ok({ version: 1, turn: 0, items: [] } satisfies SessionQueueSnapshot)
      }
      if (method === RPC_METHOD.AGENT_SUBSCRIBE || method === RPC_METHOD.AGENT_HISTORY) {
        const targetSid = (params as { sessionId?: string })?.sessionId ?? sid
        return ok({
          sessionId: targetSid,
          throughSeq: 0,
          fromSeq: 0,
          toSeq: 0,
          events: [],
          gaps: [],
          hasOlder: false,
          hasNewer: false,
          partialStart: false,
          partialEnd: false,
          pendingApprovals: [],
          configOptions: []
        })
      }
      return ok({})
    })

    let resolveSendRpc!: (res: Result<unknown>) => void
    const sendSpy = vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSendRpc = resolve
        })
    )

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={record} />
        </>
      )
    })

    await act(async () => {
      setTextarea('Never flicker on pre-drain queue snapshot')
    })
    await act(async () => {
      sendBtn().click()
    })

    const cid = (sendSpy.mock.calls[0]![2] as { clientMessageId?: string }).clientMessageId!
    expect(document.querySelectorAll('.hb-chat__turn--optimistic')).toHaveLength(1)

    // Frame 1: Server enqueueMessage broadcasts queue.updated BEFORE scheduleDrain sets sending = head.id!
    const preDrainQueue: SessionQueueSnapshot = {
      version: 2,
      turn: 0,
      sending: undefined,
      items: [{ id: 'q-head-1', content: 'Never flicker on pre-drain queue snapshot', clientMessageId: cid, attachments: [] }]
    }
    await act(async () => {
      useAgentsStore.getState().applyQueueSnapshot(sid, preDrainQueue)
      resolveSendRpc(ok({ accepted: true, queued: true, queue: preDrainQueue }))
    })
    // Optimistic bubble MUST stay visible in feed and hidden in QueueStrip!
    expect(document.querySelectorAll('.hb-chat__turn--optimistic')).toHaveLength(1)
    expect(document.querySelectorAll('.hb-queue-text')).toHaveLength(0)

    // Frame 2: Queue drains head out (items: []) slightly BEFORE turn.started event arrives
    await act(async () => {
      useAgentsStore.getState().applyQueueSnapshot(sid, { version: 3, turn: 0, items: [] })
    })
    expect(document.querySelectorAll('.hb-chat__turn--optimistic')).toHaveLength(1)

    // Frame 3: Authoritative turn.started arrives -> atomic handover!
    await act(async () => {
      useAgentsStore.getState().applyAgentEvent({
        sessionId: sid,
        workspaceId: 'ws-1',
        seq: 1,
        timestampMs: 2000,
        event: {
          type: 'turn.started',
          turnId: 't-smooth-1',
          userPrompt: 'Never flicker on pre-drain queue snapshot',
          clientMessageId: cid
        }
      })
    })
    expect(document.querySelectorAll('.hb-chat__turn--optimistic')).toHaveLength(0)
    expect(document.querySelector('.hb-chat__user-body')?.textContent).toBe(
      'Never flicker on pre-drain queue snapshot'
    )

    // Anti-ghost check: if another turn is sent & acked, queue drains, and user clicks Stop (interrupt: true) before turn.started arrives -> cleaned up!
    sendSpy.mockResolvedValueOnce(ok({ accepted: true, queued: true }))
    await act(async () => {
      await useAgentsStore.getState().submitOptimisticMessage({
        sessionId: sid,
        rawText: 'Interrupted before start',
        content: 'Interrupted before start',
        placement: 'turn',
        clientMessageId: 'cm-ghost-stop'
      })
    })
    expect(useAgentsStore.getState().optimisticBySession[sid]).toHaveLength(1)

    sendSpy.mockResolvedValueOnce(ok({}))
    await act(async () => {
      await useAgentsStore.getState().sendTurn(sid, '', { interrupt: true })
    })
    expect(useAgentsStore.getState().optimisticBySession[sid]).toBeUndefined()
  })

  it('renders live history sync errors in bottom ComposerDock banner (not duplicated in top HistoryPager), keeps olderFailed in top HistoryPager, and triggers retryHistory on send', async () => {
    const sid = 'sess-history-banner'
    const record = makeRecord(sid, { status: 'idle', capabilities: ['send', 'configure'] })
    useAgentsStore.getState().seedFromSession(record)

    let failSubscribe = true
    const callSpy = vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method, params) => {
      if (method === RPC_METHOD.AGENT_QUEUE) {
        return ok({ version: 1, turn: 0, items: [] } satisfies SessionQueueSnapshot)
      }
      if (method === RPC_METHOD.AGENT_SUBSCRIBE || method === RPC_METHOD.AGENT_HISTORY) {
        if (failSubscribe) {
          return err(createHarborError('TIMEOUT', 'Live sync disconnected'))
        }
        const targetSid = (params as { sessionId?: string })?.sessionId ?? sid
        return ok({
          sessionId: targetSid,
          throughSeq: 2,
          fromSeq: 2,
          toSeq: 2,
          events: [
            {
              sessionId: targetSid,
              workspaceId: 'ws-1',
              seq: 2,
              timestampMs: 1200,
              event: { type: 'turn.started', turnId: 't-2', userPrompt: 'Recovered turn' }
            }
          ],
          gaps: [],
          hasOlder: true,
          hasNewer: false,
          partialStart: false,
          partialEnd: false,
          pendingApprovals: [],
          configOptions: []
        })
      }
      return ok({})
    })
    vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockResolvedValue(ok({ accepted: true }))

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={record} />
        </>
      )
    })

    // 1. Live sync error renders inside bottom .hb-chat__dock, NOT inside top .hb-chat__feed-inner!
    const feedInner = document.querySelector('.hb-chat__feed-inner')!
    const dock = document.querySelector('.hb-chat__dock')!
    expect(feedInner.textContent).not.toContain('Live sync disconnected')
    expect(dock.textContent).toContain('Live sync disconnected')

    // 2. Sending a new message immediately triggers retryHistory to heal the stalled channel!
    failSubscribe = false
    const subCallsBefore = callSpy.mock.calls.filter(([m]) => m === RPC_METHOD.AGENT_SUBSCRIBE).length
    await act(async () => {
      setTextarea('Heal on send')
    })
    await act(async () => {
      sendBtn().click()
    })
    const subCallsAfter = callSpy.mock.calls.filter(([m]) => m === RPC_METHOD.AGENT_SUBSCRIBE).length
    expect(subCallsAfter).toBeGreaterThan(subCallsBefore)
    expect(dock.textContent).not.toContain('Live sync disconnected')

    // 3. When loading older pages fails (olderFailed: true), error banner stays in top HistoryPager, NOT bottom dock!
    callSpy.mockImplementationOnce(async () =>
      err(createHarborError('TIMEOUT', 'Older page timeout'))
    )
    await act(async () => {
      await useAgentsStore.getState().loadOlder(sid)
    })
    expect(feedInner.textContent).toContain('Older page timeout')
    expect(dock.textContent).not.toContain('Older page timeout')
  })

  it('scrolls chat feed to bottom immediately when user sends a turn or queued message even if scrolled up and lastSeq has not incremented', async () => {
    const sid = 'sess-scroll-pin'
    const idleRecord = makeRecord(sid, { status: 'idle', capabilities: ['send', 'configure'] })
    useAgentsStore.getState().seedFromSession(idleRecord)

    vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method, params) => {
      if (method === RPC_METHOD.AGENT_QUEUE) {
        const p = params as { action: string; content?: string; clientMessageId?: string }
        if (p.action === 'list') return ok({ version: 1, turn: 1, items: [] })
        return ok({
          version: 2,
          turn: 1,
          items: [{ id: 'q-1', content: p.content ?? '', attachments: [], clientMessageId: p.clientMessageId }]
        })
      }
      const targetSid = (params as { sessionId?: string })?.sessionId ?? sid
      return ok({
        sessionId: targetSid,
        throughSeq: 1,
        fromSeq: 1,
        toSeq: 1,
        events: [
          {
            sessionId: targetSid,
            workspaceId: 'ws-1',
            seq: 1,
            timestampMs: 1000,
            event: { type: 'turn.started', turnId: 't-1', userPrompt: 'Earlier turn' }
          }
        ],
        gaps: [],
        hasOlder: false,
        hasNewer: false,
        partialStart: false,
        partialEnd: false,
        pendingApprovals: [],
        configOptions: []
      })
    })
    // Hold sendAgentTurn pending so lastSeq does NOT change
    vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockImplementation(() => new Promise(() => {}))

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={idleRecord} />
        </>
      )
    })

    const feed = document.querySelector<HTMLDivElement>('.hb-chat__feed')!
    Object.defineProperty(feed, 'scrollHeight', { value: 2400, configurable: true })
    Object.defineProperty(feed, 'clientHeight', { value: 400, configurable: true })
    feed.scrollTop = 100
    await act(async () => {
      feed.dispatchEvent(new Event('scroll'))
    })
    expect(feed.scrollTop).toBe(100)

    // 1. Send normal turn while scrolled up -> immediately scrolls to scrollHeight (2400) before any server event!
    await act(async () => {
      setTextarea('Scroll down on turn send')
    })
    await act(async () => {
      sendBtn().click()
    })
    expect(feed.scrollTop).toBe(2400)

    // 2. Scroll up again during running/queued state and submit a queued follow-up -> also pins & scrolls to bottom!
    feed.scrollTop = 150
    await act(async () => {
      feed.dispatchEvent(new Event('scroll'))
    })
    expect(feed.scrollTop).toBe(150)

    await act(async () => {
      setTextarea('Scroll down on queue send')
    })
    await act(async () => {
      sendBtn().click()
    })
    expect(feed.scrollTop).toBe(2400)
  })
})
