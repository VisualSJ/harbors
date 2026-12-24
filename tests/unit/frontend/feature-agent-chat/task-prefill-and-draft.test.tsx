// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarborError, err, ok, type SessionRecord } from '@harbor/contracts'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import {
  consumeSessionTaskPrefill,
  createEmptyAgentSession,
  removeTextDraft,
  setSessionTaskPrefill,
  useAgentsStore
} from '../../../../frontend/state-agents/index.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'

const makeRecord = (sessionId: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
  sessionId,
  workspaceId: 'ws-1',
  cwd: '/tmp/repo',
  title: 'Task Chat',
  agentMode: 'structured',
  runtimeKind: 'structured',
  agentKind: 'codex',
  status: 'dormant',
  capabilities: ['send', 'configure', 'archive', 'delete'],
  cols: 100,
  rows: 30,
  createdAtMs: 1000,
  updatedAtMs: 1000,
  ...overrides
})

describe('Task prefill empty-session gating & in-flight draft cleanup', () => {
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.clear()
    root = createRoot(document.body.appendChild(document.createElement('div')))
    useAgentsStore.getState().reset()
  })

  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    localStorage.clear()
    useAgentsStore.getState().reset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea')!
  const sendBtn = () => document.querySelector<HTMLButtonElement>('.hb-chat__primary-btn--send')!
  const draftKeyFor = (sid: string) => {
    let scope = 'local'
    try {
      scope = new URL(sharedProtocolClient.getConnectionSnapshot().wsUrl).origin
    } catch {}
    return `harbor.draft.${scope}.${sid}`
  }
  const setTextarea = (value: string) => {
    const el = textarea()
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  it('applies latest task prefill only on fresh 0-turn dormant sessions, handles late prefill arrival, and never overwrites manual drafts', async () => {
    const sid = 'sess_empty_1'
    const record = makeRecord(sid, { status: 'dormant' })
    useAgentsStore.getState().seedFromSession(record)

    // Mount BEFORE setSessionTaskPrefill arrives (simulates session.created WS arriving before create RPC returns)
    await act(async () => {
      root.render(<AgentChatPane sessionId={sid} record={record} />)
    })
    expect(textarea().value).toBe('')

    // Late task prefill arrives -> immediately populates empty session without writing harbor.draft.*
    await act(async () => {
      setSessionTaskPrefill(sid, '# Task v1\nInitial description')
    })
    expect(textarea().value).toBe('# Task v1\nInitial description')
    expect(Object.keys(localStorage).some((k) => k.startsWith('harbor.draft.'))).toBe(false)

    // Task description is edited in TaskCenter before user touches chat -> empty session updates to v2
    await act(async () => {
      setSessionTaskPrefill(sid, '# Task v2\nUpdated description before chat start')
    })
    expect(textarea().value).toBe('# Task v2\nUpdated description before chat start')

    // Once user manually types in composer, subsequent task prefill updates do NOT overwrite user's manual draft
    await act(async () => {
      setTextarea('My custom hand-written prompt')
    })
    await act(async () => {
      setSessionTaskPrefill(sid, '# Task v3\nShould not overwrite manual draft')
    })
    expect(textarea().value).toBe('My custom hand-written prompt')
  })

  it('never shows task prefill on non-empty sessions (turns > 0, externalSessionId, resumable, running) and scrubs residual legacy drafts', async () => {
    for (const [sid, overrides, withTurn] of [
      ['sess_ext', { status: 'dormant' as const, externalSessionId: 'ext_123' }, false],
      ['sess_resumable', { status: 'dormant' as const, resumable: true }, false],
      ['sess_running', { status: 'running' as const }, false],
      ['sess_turns', { status: 'dormant' as const }, true]
    ] as const) {
      setSessionTaskPrefill(sid, '# Task prompt that must not appear')
      // Simulate legacy residual harbor.draft.* matching the prefill
      localStorage.setItem(draftKeyFor(sid), '# Task prompt that must not appear')

      const record = makeRecord(sid, overrides)
      const session = createEmptyAgentSession(sid, 'ws-1', { mode: 'structured', status: record.status })
      const seeded = withTurn
        ? {
            ...session,
            turns: [
              {
                turnId: 't1',
                status: 'completed' as const,
                startedAtMs: 1,
                userPrompt: 'hi',
                messages: [{ messageId: 'm1', role: 'assistant' as const, text: 'hello', streaming: false, updatedAtMs: 1 }],
                tools: []
              }
            ]
          }
        : session
      useAgentsStore.setState((s) => ({ bySession: { ...s.bySession, [sid]: seeded } }))

      await act(async () => {
        root.render(<AgentChatPane sessionId={sid} record={record} />)
      })

      expect(textarea().value).toBe('')
      expect(localStorage.getItem(draftKeyFor(sid))).toBeNull()
      removeTextDraft(sid)
    }
  })

  it('invalidates prefill when Send Task to Session is triggered from TaskCenter, while preserving unrelated manual drafts', async () => {
    const sid = 'sess_sent_from_task'
    setSessionTaskPrefill(sid, '# Task direct send')
    localStorage.setItem(draftKeyFor(sid), '# Task direct send')

    // TaskCenter handleSendTaskToSession succeeds -> calls consumeSessionTaskPrefill
    consumeSessionTaskPrefill(sid, '# Task direct send')
    expect(localStorage.getItem(draftKeyFor(sid))).toBeNull()

    // Even if session record hasn't refreshed turns yet, prefill is permanently consumed
    const record = makeRecord(sid, { status: 'dormant' })
    useAgentsStore.getState().seedFromSession(record)
    await act(async () => {
      root.render(<AgentChatPane sessionId={sid} record={record} />)
    })
    expect(textarea().value).toBe('')

    // Subsequent setSessionTaskPrefill calls from re-selecting the task never revive consumed prefill
    await act(async () => {
      setSessionTaskPrefill(sid, '# Task direct send edited later')
    })
    expect(textarea().value).toBe('')
  })

  it('clears localStorage draft and consumes prefill when sendTurn resolves after AgentChatPane unmounts mid-flight, but retains draft on sendTurn failure', async () => {
    const sid = 'sess_inflight_unmount'
    const record = makeRecord(sid, { status: 'dormant' })
    useAgentsStore.getState().seedFromSession(record)
    setSessionTaskPrefill(sid, '# Initial task prompt')

    // 1. First attempt: sendTurn FAILS after pane unmounts -> draft must NOT be lost!
    let resolveFail!: (res: any) => void
    vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFail = resolve
        })
    )

    await act(async () => {
      root.render(<AgentChatPane sessionId={sid} record={record} />)
    })
    expect(textarea().value).toBe('# Initial task prompt')
    await act(async () => {
      setTextarea('Edited first-turn draft before switching tabs')
    })
    await act(async () => {
      sendBtn().click()
    })
    // User switches away to another session / TaskCenter while sendTurn is still in flight!
    await act(async () => {
      root.render(null)
    })
    // Unmount flushed the pending debounced draft into localStorage
    expect(localStorage.getItem(draftKeyFor(sid))).toBe('Edited first-turn draft before switching tabs')

    // Now in-flight sendTurn fails in background
    await act(async () => {
      resolveFail(err(createHarborError('UNAVAILABLE', 'Agent startup failed')))
    })
    // Draft is preserved because sendTurn failed!
    expect(localStorage.getItem(draftKeyFor(sid))).toBe('Edited first-turn draft before switching tabs')

    // 2. Second attempt: user returns, clicks Send, switches away mid-flight, and sendTurn SUCCEEDS in background!
    let resolveSuccess!: (res: any) => void
    vi.spyOn(sharedProtocolClient, 'sendAgentTurn').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSuccess = resolve
        })
    )

    useAgentsStore.getState().clearSessionError(sid)
    await act(async () => {
      root.render(<AgentChatPane sessionId={sid} record={record} />)
    })
    expect(textarea().value).toBe('Edited first-turn draft before switching tabs')

    await act(async () => {
      sendBtn().click()
    })
    // Immediately unmount before sendTurn resolves!
    await act(async () => {
      root.render(null)
    })

    // Background sendTurn resolves ok
    await act(async () => {
      resolveSuccess(ok({ accepted: true }))
    })

    // Draft in localStorage MUST be cleared even though AgentChatPane was unmounted!
    expect(localStorage.getItem(draftKeyFor(sid))).toBeNull()

    // Re-mounting session (even with fresh setSessionTaskPrefill) never resurrects draft or task prefill!
    setSessionTaskPrefill(sid, '# Updated task prompt after send')
    await act(async () => {
      root.render(
        <AgentChatPane sessionId={sid} record={makeRecord(sid, { status: 'idle', externalSessionId: 'ext_after_1' })} />
      )
    })
    expect(textarea().value).toBe('')
  })
})
