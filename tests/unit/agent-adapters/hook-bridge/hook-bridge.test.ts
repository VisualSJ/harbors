import { describe, expect, it } from 'vitest'
import { createHookBridge } from '../../../../agent-adapters/hook-bridge/index.js'

describe('hook-bridge', () => {
  const bridge = createHookBridge()

  it('maps PreToolUse and PostToolUse into running status and tool lifecycle events', () => {
    const preEvents = bridge.parseHook({
      sessionId: 'sess-1',
      agentKind: 'claude',
      hookName: 'PreToolUse',
      payload: {
        turn_id: 'turn-42',
        tool_use_id: 'toolu_1',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' }
      }
    })

    expect(preEvents).toEqual([
      { type: 'session.status', status: 'running', reason: 'Running tool Bash' },
      {
        type: 'tool.started',
        turnId: 'turn-42',
        toolCallId: 'toolu_1',
        toolName: 'Bash',
        input: { command: 'pnpm test' }
      }
    ])

    const postEvents = bridge.parseHook({
      sessionId: 'sess-1',
      agentKind: 'claude',
      hookName: 'PostToolUse',
      payload: {
        turn_id: 'turn-42',
        tool_use_id: 'toolu_1',
        tool_response: 'All tests passed',
        duration_ms: 120
      }
    })

    expect(postEvents).toEqual([
      {
        type: 'tool.finished',
        turnId: 'turn-42',
        toolCallId: 'toolu_1',
        ok: true,
        outputSummary: 'All tests passed',
        durationMs: 120
      }
    ])
  })

  it('maps PermissionRequest into waiting_approval status and approval.requested', () => {
    const events = bridge.parseHook({
      sessionId: 'sess-2',
      agentKind: 'claude',
      hookName: 'PermissionRequest',
      payload: {
        request_id: 'req-99',
        turn_id: 'turn-7',
        tool_name: 'Edit',
        title: 'Allow editing package.json?',
        tool_input: { path: 'package.json' }
      }
    })

    expect(events).toEqual([
      { type: 'session.status', status: 'waiting_approval', reason: 'Allow editing package.json?' },
      {
        type: 'approval.requested',
        requestId: 'req-99',
        turnId: 'turn-7',
        action: 'Edit',
        title: 'Allow editing package.json?',
        detail: { path: 'package.json' }
      }
    ])
  })

  it('maps Stop and Notification hooks and ignores unknown hook names', () => {
    const stopEvents = bridge.parseHook({
      sessionId: 'sess-3',
      agentKind: 'codex',
      hookName: 'Stop',
      payload: { turn_id: 'turn-9', stop_reason: 'end_turn' }
    })
    expect(stopEvents).toEqual([
      { type: 'turn.finished', turnId: 'turn-9', outcome: 'completed' },
      { type: 'session.status', status: 'idle' }
    ])

    const idleNotif = bridge.parseHook({
      sessionId: 'sess-3',
      agentKind: 'claude',
      hookName: 'Notification',
      payload: { notification_type: 'idle_prompt', message: 'Waiting for user input' }
    })
    expect(idleNotif).toEqual([
      { type: 'session.status', status: 'waiting_input', reason: 'Waiting for user input' }
    ])

    const unknown = bridge.parseHook({
      sessionId: 'sess-3',
      agentKind: 'generic',
      hookName: 'UnknownCustomHook',
      payload: {}
    })
    expect(unknown).toEqual([])
  })
})
