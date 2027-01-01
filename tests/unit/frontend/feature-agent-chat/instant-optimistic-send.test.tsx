// @vitest-environment happy-dom
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  createHarborError,
  err,
  hostKey,
  ok,
  RPC_METHOD,
  type AgentEventEnvelope,
  type Result,
  type SessionQueueSnapshot,
  type SessionRecord
} from '@harbor/contracts'
import { SessionDetails, hasAgentSwitch } from '../../../../frontend/app-shell/internal/SessionDetails.js'
import { t } from '../../../../frontend/design-system/index.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { createEmptyAgentSession, useAgentsStore } from '../../../../frontend/state-agents/index.js'

import { setupComposer, makeRecord, imageMeta } from './optimistic-send-fixture.js'

describe('Instant 0ms optimistic send, flicker-free reconciliation, failure recovery & queue UX', () => {
  const composer = setupComposer()
  const { emitServerEvent, textarea, sendBtn, setTextarea } = composer

  it('shows unavailable offline history and resumes live and read-only reads on reconnect', async () => {
    const retain = vi.spyOn(useAgentsStore.getState(), 'retainHistory').mockImplementation(() => () => {})
    const live = makeRecord('peer:live')
    const archived = makeRecord('peer:past', { management: 'archived', capabilities: [] })
    const render = (offline: boolean) => act(async () => {
      composer.root.render(<>
        <AgentChatPane sessionId={live.sessionId} record={live} hostOffline historyOffline={offline} />
        <SessionDetails workspace="Peer" session={archived} canMutate={false} historyOffline={offline} onClose={() => {}} />
      </>)
    })
    await render(true)
    expect(retain).not.toHaveBeenCalled()
    for (const selector of ['.hb-chat__feed', '.hb-session-history']) {
      const text = document.querySelector(selector)?.textContent
      expect(text).toContain(t('history.noCachedMessages'))
      expect(text).not.toContain(t('history.loading'))
    }
    act(() => useAgentsStore.setState({ bySession: {
      [archived.sessionId]: {
        ...createEmptyAgentSession(archived.sessionId, 'ws-1', { mode: 'structured', status: 'idle' }),
        turns: [{ turnId: 'past', userPrompt: 'Cached prompt', status: 'completed', startedAtMs: 1, messages: [], tools: [] }]
      }
    } }))
    const feed = document.querySelector('.hb-session-history')!
    expect(feed.textContent).toContain('Cached prompt')
    expect(feed.textContent).toContain(t('nodes.hostOfflineReadonly'))
    expect(feed.textContent).not.toContain(t('history.noCachedMessages'))
    await render(false)
    expect(retain).toHaveBeenCalledWith(live.sessionId, 'live', expect.any(Function))
    expect(retain).toHaveBeenCalledWith(archived.sessionId, 'readonly')
    expect(document.body.textContent).not.toContain(t('history.noCachedMessages'))
  })

  it('keeps the session action picker out of the composer after switching to an unused engine', async () => {
    const sid = 'switch-agent'
    const record = makeRecord(sid, { management: 'active', capabilities: ['send', 'rename', 'configure'],
      launch: { switchedAtSeq: 1, lastActiveSeq: 0 } })
    const catalog = ['codex', 'claude'].map(kind => ({
      kind, displayName: kind, description: '', defaultCommand: kind, source: 'builtin' as const,
      installed: true, supportsStructured: true, supportsPty: false, resolvedBinaryPath: null
    }))
    useAgentsStore.setState({ catalog, retainHistory: () => () => {} })
    useAgentsStore.getState().seedFromSession(record)
    vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({ version: 1, turn: 0, items: [] }))
    const render = (session: SessionRecord, canMutate = true) => act(async () => {
      composer.root.render(<><AgentChatPane sessionId={sid} record={session} />
        <SessionDetails workspace="Home" session={session} canMutate={canMutate} onClose={() => {}} />
      </>)
    })
    await render(record)
    expect(hasAgentSwitch(record)).toBeTruthy()
    expect(document.querySelector('#hb-session-title')).toBeTruthy()
    await render(record, false)
    expect(document.querySelector('#hb-session-title')).toBeNull()
    expect(document.querySelector('#hb-switch-agent')).toBeNull()
    await render(record)
    expect(document.querySelector('v-select#hb-switch-agent')?.hasAttribute('disabled')).toBe(false)
    expect(document.querySelector('.hb-chat__config-bar [aria-label="Agent"]')).toBeNull()
    await render({ ...record, status: 'waiting_input' })
    expect(document.querySelector('v-select#hb-switch-agent')?.hasAttribute('disabled')).toBe(true)
    await render({ ...record, launch: undefined })
    expect(document.querySelector('#hb-switch-agent')).toBeNull()
    expect(document.querySelector('.hb-chat__config-bar [aria-label="Agent"]')).toBeTruthy()
  })

  it('clears input, quotes, and ready attachments at 0ms without locking the composer or fabricating HistoryProjection seq, then atomically reconciles on turn.started (both exact clientMessageId and legacy Peer fallback)', async () => {
    const sid = 'sess-opt-1'
    const record = makeRecord(sid, { status: 'dormant' })
    useAgentsStore.setState({
      chatAttachmentsSupported: true,
      uploadAttachment: vi.fn(async () => ok(imageMeta)),
      loadAttachmentBlob: vi.fn(async () => ok({ blob: new Blob(['x']), contentType: 'image/png' }))
    })
    useAgentsStore.getState().seedFromSession(record)

    let resolveFirstSend!: (res: Result<unknown>) => void
    const sendSpy = vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstSend = resolve
        })
    )
    const callSpy = vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method, params) => {
      if (method === RPC_METHOD.AGENT_QUEUE) {
        const p = params as { action: string; content?: string; clientMessageId?: string }
        if (p.action === 'list') {
          return ok({ version: 1, turn: 0, items: [] } satisfies SessionQueueSnapshot)
        }
        return ok({
          version: 2,
          turn: 0,
          items: [
            {
              id: 'q-2',
              content: p.content ?? '',
              attachments: [],
              ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {})
            }
          ]
        } satisfies SessionQueueSnapshot)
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

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={record} />
        </>
      )
    })

    // Upload a ready attachment + add a quote + type prompt
    const fileInput = document.querySelector<HTMLInputElement>('input[type=file]')!
    const data = new DataTransfer()
    data.items.add(new File(['img'], 'diagram.png', { type: 'image/png' }))
    Object.defineProperty(fileInput, 'files', { value: data.files, configurable: true })
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(document.querySelectorAll('.hb-chat__dock .hb-chat__chip').length).toBe(1)

    await act(async () => {
      setTextarea('Wake up and analyze')
    })

    // Click Send: RPC does NOT resolve yet, verify 0ms synchronous UX!
    await act(async () => {
      sendBtn().click()
    })

    // 1. Composer text and attachment chip cleared immediately at 0ms
    expect(textarea().value).toBe('')
    expect(document.querySelectorAll('.hb-chat__dock .hb-chat__chip').length).toBe(0)
    // 2. Optimistic turn bubble is immediately visible in feed with waking indicator
    const optBubble = document.querySelector('.hb-chat__turn--optimistic')
    expect(optBubble).not.toBeNull()
    expect(optBubble?.textContent).toContain('Wake up and analyze')
    // 3. Strict architecture guard: NO fabricated seq in HistoryProjection / bySession.turns
    expect(useAgentsStore.getState().bySession[sid]?.turns ?? []).toHaveLength(0)
    expect(useAgentsStore.getState().bySession[sid]?.lastSeq ?? 0).toBe(0)

    const sentArgs = sendSpy.mock.calls[0]!
    expect(sentArgs[0]).toBe(sid)
    expect(sentArgs[1]).toBe('Wake up and analyze')
    const firstClientMsgId = (sentArgs[2] as { clientMessageId?: string; enqueue?: boolean }).clientMessageId!
    expect(firstClientMsgId).toBeTruthy()
    expect((sentArgs[2] as { enqueue?: boolean }).enqueue).toBe(true)

    // 4. Composer is NOT locked while first turn is waking: user types & sends 2nd message right away -> routes to QueueStrip!
    await act(async () => {
      setTextarea('Follow-up queued while waking')
    })
    expect(sendBtn().disabled).toBe(false)
    await act(async () => {
      sendBtn().click()
    })
    expect(textarea().value).toBe('')
    expect(callSpy).toHaveBeenCalledWith(
      RPC_METHOD.AGENT_QUEUE,
      expect.objectContaining({
        sessionId: sid,
        action: 'add',
        content: 'Follow-up queued while waking',
        clientMessageId: expect.any(String)
      }),
      undefined,
      expect.anything()
    )
    expect(document.querySelector('.hb-turn-queue')?.textContent).toContain(
      'Follow-up queued while waking'
    )

    // First send RPC resolves with queue snapshot containing firstClientMsgId (while CLI is still spawning)
    await act(async () => {
      resolveFirstSend(
        ok({
          accepted: true,
          queued: true,
          queue: {
            version: 3,
            turn: 0,
            sending: 'q-1',
            items: [
              {
                id: 'q-1',
                content: 'Wake up and analyze',
                clientMessageId: firstClientMsgId,
                attachments: [imageMeta]
              },
              {
                id: 'q-2',
                content: 'Follow-up queued while waking',
                attachments: []
              }
            ]
          } satisfies SessionQueueSnapshot
        })
      )
    })
    // First message stays in feed as optimistic turn and is NOT duplicated in QueueStrip!
    expect(document.querySelectorAll('.hb-chat__turn--optimistic').length).toBe(1)
    expect(document.querySelectorAll('.hb-queue-text').length).toBe(1)
    expect(document.querySelector('.hb-turn-queue')?.textContent).not.toContain('Wake up and analyze')

    // 5. Authoritative turn.started with matching clientMessageId arrives -> atomic flicker-free reconciliation (zero double bubble)
    const turnStartedEnvelope: AgentEventEnvelope = {
      sessionId: sid,
      workspaceId: 'ws-1',
      seq: 1,
      timestampMs: 1500,
      event: {
        type: 'turn.started',
        turnId: 'turn-1',
        userPrompt: 'Wake up and analyze',
        attachments: [imageMeta],
        clientMessageId: firstClientMsgId
      }
    }
    await act(async () => {
      useAgentsStore.getState().applyAgentEvent(turnStartedEnvelope)
    })
    expect(document.querySelectorAll('.hb-chat__turn--optimistic').length).toBe(0)
    const userBodies = Array.from(document.querySelectorAll('.hb-chat__user-body')).map(
      (el) => el.textContent
    )
    expect(userBodies).toEqual(['Wake up and analyze'])

    // 6. Legacy Peer node fallback reconciliation: turn.started WITHOUT clientMessageId
    const legacySid = hostKey('a'.repeat(64), 'sess-peer-legacy')
    const legacyRecord = makeRecord(legacySid, {
      status: 'idle',
      workspaceId: hostKey('a'.repeat(64), 'ws-1')
    })
    useAgentsStore.getState().seedFromSession(legacyRecord)
    sendSpy.mockResolvedValueOnce(ok({}))

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={legacySid} record={legacyRecord} />
        </>
      )
    })
    await act(async () => {
      setTextarea('Legacy peer prompt')
    })
    await act(async () => {
      sendBtn().click()
    })
    expect(useAgentsStore.getState().optimisticBySession[legacySid]).toHaveLength(1)

    await act(async () => {
      useAgentsStore.getState().applyAgentEvent({
        sessionId: legacySid,
        workspaceId: hostKey('a'.repeat(64), 'ws-1'),
        seq: 1,
        timestampMs: 2500,
        event: {
          type: 'turn.started',
          turnId: 'legacy-turn-1',
          userPrompt: 'Legacy peer prompt'
          // Intentionally omit clientMessageId to simulate older Peer daemon
        }
      })
    })
    expect(useAgentsStore.getState().optimisticBySession[legacySid]).toBeUndefined()
    expect(document.querySelectorAll('.hb-chat__turn--optimistic').length).toBe(0)
    expect(document.querySelectorAll('.hb-chat__user-body').length).toBe(1)
  })

  it('shows failed state with idempotent Retry (same clientMessageId) and safe newline-appending Return-to-input that never overwrites newly typed draft', async () => {
    const sid = 'sess-fail-recover'
    const record = makeRecord(sid, { status: 'idle' })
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

    const sendSpy = vi
      .spyOn(sharedProtocolClient, 'sendAgentTurn')
      .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'WebSocket disconnected')))
      .mockResolvedValueOnce(err(createHarborError('UNAVAILABLE', 'Still offline')))

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={record} />
        </>
      )
    })

    await act(async () => {
      setTextarea('Original important prompt')
    })
    await act(async () => {
      sendBtn().click()
    })
    expect(textarea().value).toBe('')
    const firstClientMessageId = (sendSpy.mock.calls[0]![2] as { clientMessageId?: string })
      .clientMessageId!
    expect(firstClientMessageId).toBeTruthy()

    // Failed card is displayed with error message + Retry + Return to input
    const failureAlert = document.querySelector('.hb-chat__optimistic-failure')!
    expect(failureAlert).not.toBeNull()
    expect(failureAlert.textContent).toContain('WebSocket disconnected')

    const buttons = Array.from(
      failureAlert.querySelectorAll<HTMLButtonElement>('.hb-chat__optimistic-actions :is(button, v-button)')
    )
    const retryBtn = buttons.find(
      (b) => b.textContent?.includes('Retry') || b.textContent?.includes('重试')
    )!
    expect(retryBtn).toBeTruthy()

    // Clicking Retry reuses the EXACT same clientMessageId for end-to-end idempotency
    await act(async () => {
      retryBtn.click()
    })
    expect(sendSpy).toHaveBeenCalledTimes(2)
    expect((sendSpy.mock.calls[1]![2] as { clientMessageId?: string }).clientMessageId).toBe(
      firstClientMessageId
    )

    // User starts typing a brand-new message in the composer BEFORE clicking "Return to input"
    await act(async () => {
      setTextarea('New draft already typed')
    })

    const withdrawBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.hb-chat__optimistic-actions :is(button, v-button)')
    ).find((b) => b.textContent?.includes('Return to input') || b.textContent?.includes('退回输入框'))!
    expect(withdrawBtn).toBeTruthy()

    await act(async () => {
      withdrawBtn.click()
    })

    // Must safely newline-append without overwriting the newly typed text!
    expect(textarea().value).toBe('New draft already typed\n\nOriginal important prompt')
    expect(document.querySelector('.hb-chat__turn--optimistic')).toBeNull()
  })

  it('allows enqueueing in waiting_approval and before initial queue.list resolves, updates QueueStrip on real-time queue events, withdraws queued item to input, and restores pre-edit pause state on inline Edit Save', async () => {
    const sid = 'sess-approval-queue'
    const record = makeRecord(sid, {
      status: 'waiting_approval',
      capabilities: ['approve', 'interrupt', 'configure', 'archive']
    })
    const seeded = createEmptyAgentSession(sid, 'ws-1', {
      mode: 'structured',
      status: 'waiting_approval'
    })
    useAgentsStore.setState({
      bySession: {
        [sid]: {
          ...seeded,
          approvals: [
            {
              requestId: 'req-1',
              action: 'Bash',
              title: 'Run tests',
              detail: {},
              status: 'pending',
              requestedAtMs: 1000
            }
          ]
        }
      }
    })

    let resolveInitialQueueList!: (res: Result<SessionQueueSnapshot>) => void
    let serverQueue: SessionQueueSnapshot = { version: 1, turn: 1, items: [] }
    const queueActions: string[] = []

    vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method, params) => {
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
      if (method === RPC_METHOD.AGENT_QUEUE) {
        const p = params as {
          action: string
          content?: string
          id?: string
          clientMessageId?: string
        }
        queueActions.push(p.action)
        if (p.action === 'list') {
          return new Promise<Result<SessionQueueSnapshot>>((resolve) => {
            resolveInitialQueueList = resolve
          })
        }
        if (p.action === 'add') {
          serverQueue = {
            ...serverQueue,
            version: serverQueue.version + 1,
            items: [
              ...serverQueue.items,
              {
                id: `qi-${serverQueue.version + 1}`,
                content: p.content ?? '',
                attachments: [],
                ...(p.clientMessageId ? { clientMessageId: p.clientMessageId } : {})
              }
            ]
          }
          return ok(serverQueue)
        }
        if (p.action === 'pause') {
          serverQueue = { ...serverQueue, version: serverQueue.version + 1, paused: 'stopped' }
          return ok(serverQueue)
        }
        if (p.action === 'resume') {
          const { paused: _p, ...rest } = serverQueue
          serverQueue = { ...rest, version: serverQueue.version + 1 }
          return ok(serverQueue)
        }
        if (p.action === 'edit') {
          serverQueue = {
            ...serverQueue,
            version: serverQueue.version + 1,
            items: serverQueue.items.map((it) =>
              it.id === p.id ? { ...it, content: p.content ?? it.content } : it
            )
          }
          return ok(serverQueue)
        }
        if (p.action === 'delete') {
          serverQueue = {
            ...serverQueue,
            version: serverQueue.version + 1,
            items: serverQueue.items.filter((it) => it.id !== p.id)
          }
          return ok(serverQueue)
        }
      }
      return ok({})
    })

    await act(async () => {
      composer.root.render(
        <>
          <AgentChatPane sessionId={sid} record={record} />
        </>
      )
    })

    // 1. Even in waiting_approval AND before initial queue.list resolves, textarea and Queue button are enabled!
    expect(textarea().disabled).toBe(false)
    await act(async () => {
      setTextarea('Queued while waiting approval')
    })
    expect(sendBtn().disabled).toBe(false)

    await act(async () => {
      sendBtn().click()
    })
    expect(textarea().value).toBe('')
    expect(queueActions).toContain('add')

    // Resolve initial queue.list with older v1 -> ignored because newer v2 snapshot already applied
    await act(async () => {
      resolveInitialQueueList(ok({ version: 1, turn: 1, items: [] }))
    })
    expect(document.querySelector('.hb-turn-queue')?.textContent).toContain(
      'Queued while waiting approval'
    )

    // 2. Real-time ServerEvent { kind: 'queue' } updates QueueStrip immediately without 2000ms polling
    serverQueue = {
      version: 5,
      turn: 1,
      items: [
        { id: 'qi-2', content: 'Queued while waiting approval', attachments: [] },
        { id: 'qi-push', content: 'Pushed from another client', attachments: [] }
      ]
    }
    await act(async () => {
      useAgentsStore.getState().applyQueueSnapshot(sid, serverQueue)
      emitServerEvent({
        kind: 'queue',
        payload: { type: 'queue.updated', sessionId: sid, queue: serverQueue }
      })
    })
    expect(document.querySelectorAll('.hb-queue-text').length).toBe(2)
    expect(document.querySelector('.hb-turn-queue')?.textContent).toContain('Pushed from another client')

    // 3. Inline Edit -> Save on an UNPAUSED queue pauses during edit and automatically resumes after Save!
    queueActions.length = 0
    const itemRows = () => Array.from(document.querySelectorAll('.hb-turn-queue .hb-queue-line')).slice(1)
    const firstRow = itemRows()[0]!
    await act(async () => firstRow.querySelector<HTMLElement>('.hb-queue-more v-button')!.click())
    const editBtn = Array.from(firstRow.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')).find(
      (b) => b.textContent?.includes('Edit') || b.textContent?.includes('编辑')
    )!
    await act(async () => {
      editBtn.click()
    })
    expect(queueActions).toEqual(['pause'])

    const editInput = document.querySelector<HTMLTextAreaElement>('.hb-turn-queue textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        editInput,
        'Edited queued item'
      )
      editInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const saveBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.hb-turn-queue :is(button, v-button)')
    ).find((b) => b.textContent?.includes('Save') || b.textContent?.includes('保存'))!
    await act(async () => {
      saveBtn.click()
    })
    expect(queueActions).toEqual(['pause', 'edit', 'resume'])
    expect(serverQueue.paused).toBeUndefined()

    // 4. QueueStrip "撤回 / To input" deletes item from server queue and safely appends text to composer
    await act(async () => {
      setTextarea('Draft in progress')
    })
    const secondRow = itemRows()[1]!
    await act(async () => secondRow.querySelector<HTMLElement>('.hb-queue-more v-button')!.click())
    const toInputBtn = Array.from(secondRow.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')).find(
      (b) => b.textContent?.includes('To input') || b.textContent?.includes('撤回')
    )!
    expect(toInputBtn).toBeTruthy()
    await act(async () => {
      toInputBtn.click()
    })
    expect(textarea().value).toBe('Draft in progress\n\nPushed from another client')
    expect(document.querySelectorAll('.hb-queue-text').length).toBe(1)

    queueActions.length = 0
    serverQueue = { ...serverQueue, version: serverQueue.version + 1, paused: 'unknown' }
    await act(async () => {
      emitServerEvent({ kind: 'queue', payload: { type: 'queue.updated', sessionId: sid, queue: serverQueue } })
    })
    const resume = () => document.querySelector<HTMLElement>('.hb-turn-queue .hb-queue-line v-button')!.click()
    await act(async () => resume())
    expect(document.body.textContent).toMatch(/may send twice|重复发送/)
    await act(async () => document.querySelector<HTMLElement>('[role="dialog"] .hb-btn--secondary')!.click())
    expect(queueActions).toEqual([])
    await act(async () => resume())
    await act(async () => document.querySelector<HTMLElement>('[role="dialog"] .hb-btn--primary')!.click())
    expect(queueActions).toEqual(['resume'])
  })

})
