// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarborError,
  err,
  hostKey,
  ok,
  RPC_METHOD,
  type AgentEventEnvelope,
  type Result,
  type ServerEvent,
  type SessionQueueSnapshot,
  type SessionRecord
} from '@harbor/contracts'
import { SessionDetails, hasAgentSwitch } from '../../../../frontend/app-shell/internal/SessionDetails.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { createQuoteItem } from '../../../../frontend/feature-agent-chat/internal/quote-helpers.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import {
  createEmptyAgentSession,
  useAgentsStore,
  type ChatAttachmentMeta
} from '../../../../frontend/state-agents/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'

const makeRecord = (sessionId: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId,
  workspaceId: 'ws-1',
  cwd: '/tmp/repo',
  title: 'Instant Send Chat',
  agentMode: 'structured',
  runtimeKind: 'structured',
  agentKind: 'codex',
  status: 'dormant',
  capabilities: ['send', 'configure', 'archive', 'delete'],
  attachmentCapabilities: { images: true, files: true },
  cols: 100,
  rows: 30,
  createdAtMs: 1000,
  updatedAtMs: 1000,
  ...overrides
})

const imageMeta: ChatAttachmentMeta = {
  id: 'att-img-1',
  name: 'diagram.png',
  mimeType: 'image/png',
  kind: 'image',
  size: 128
}

describe('Instant 0ms optimistic send, flicker-free reconciliation, failure recovery & queue UX', () => {
  let root: Root
  let serverEventListeners: Set<(event: ServerEvent) => void>
  const originalRetainHistory = useAgentsStore.getState().retainHistory

  beforeEach(() => {
    useAgentsStore.setState({ retainHistory: originalRetainHistory })
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('IntersectionObserver', undefined)
    localStorage.clear()
    serverEventListeners = new Set()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const snap = sharedProtocolClient.getConnectionSnapshot()
    vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockReturnValue({
      ...snap,
      state: 'connected'
    })
    vi.spyOn(sharedProtocolClient, 'onConnectionState').mockReturnValue(() => {})
    vi.spyOn(sharedProtocolClient, 'onServerEvent').mockImplementation((listener) => {
      serverEventListeners.add(listener)
      return () => serverEventListeners.delete(listener)
    })
    root = createRoot(document.body.appendChild(document.createElement('div')))
    useAgentsStore.getState().reset()
    useAgentsStore.getState().setHistoryConnected(true)
    useTerminalsStore.getState().reset()
  })

  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    localStorage.clear()
    useAgentsStore.getState().reset()
    useTerminalsStore.getState().reset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const emitServerEvent = (event: ServerEvent) => {
    for (const listener of serverEventListeners) listener(event)
  }

  const textarea = (scope: ParentNode = document) =>
    scope.querySelector<HTMLTextAreaElement>('textarea')!
  const sendBtn = (scope: ParentNode = document) =>
    scope.querySelector<HTMLButtonElement>('.hb-chat__primary-btn--send')!
  const setTextarea = (value: string, scope: ParentNode = document) => {
    const el = textarea(scope)
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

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
      root.render(<><AgentChatPane sessionId={sid} record={session} />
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
      root.render(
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
      root.render(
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
      root.render(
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
      root.render(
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
    const toInputBtn = Array.from(secondRow.querySelectorAll<HTMLButtonElement>(':is(button, v-button)')).find(
      (b) => b.textContent?.includes('To input') || b.textContent?.includes('撤回')
    )!
    expect(toInputBtn).toBeTruthy()
    await act(async () => {
      toInputBtn.click()
    })
    expect(textarea().value).toBe('Draft in progress\n\nPushed from another client')
    expect(document.querySelectorAll('.hb-queue-text').length).toBe(1)
  })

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
      root.render(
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
      root.render(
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
      root.render(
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
      root.render(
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
