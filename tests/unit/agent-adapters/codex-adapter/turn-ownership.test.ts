import { expect, it } from 'vitest'
import {
  createCodexAppServerProtocolState, parseCodexAppServerMessage, resetCodexTurnStreamState
} from '../../../../agent-adapters/codex-adapter/internal/drivers/app-server/protocol.js'

it('isolates concurrent threads and consumes each active native completion once', () => {
  const state = createCodexAppServerProtocolState('36', 'parent')
  const emit = (method: string, id: string, threadId = 'parent') =>
    parseCodexAppServerMessage({ method, params: { threadId, turn: { id } } }, state)
  emit('turn/started', 'old')
  expect(emit('turn/completed', 'old')).toHaveLength(2)
  expect(emit('turn/completed', 'old')).toEqual([])
  resetCodexTurnStreamState(state, '37')
  emit('turn/started', 'old')
  emit('turn/started', 'current')
  state.lastTurnError = 'current error'
  state.lastTurnUsage = { inputTokens: 100, outputTokens: 10 }
  expect(emit('thread/started', 'other', 'worker1')).toEqual([])
  expect(emit('turn/completed', 'current', 'worker2')).toEqual([])
  expect(emit('turn/completed', 'unknown')).toEqual([])
  expect(emit('turn/completed', 'old')).toEqual([])
  expect(emit('turn/completed', 'old')).toEqual([])
  parseCodexAppServerMessage({ method: 'error', params: { turnId: 'old', message: 'stale error' } }, state)
  parseCodexAppServerMessage({ method: 'thread/tokenUsage/updated', params: {
    turnId: 'old', tokenUsage: { last: { inputTokens: 1, outputTokens: 2 } }
  } }, state)
  expect(state.activeCodexTurnId).toBe('current')
  expect(state.lastTurnError).toBe('current error')
  expect(emit('turn/completed', 'current')).toEqual([
    { type: 'turn.finished', turnId: '37', outcome: 'completed', usage: { inputTokens: 100, outputTokens: 10 } },
    { type: 'session.status', status: 'idle' }
  ])
  expect(emit('turn/completed', 'current')).toEqual([])
})

it('projects only known children and distinguishes a spawn acknowledgement from task completion', () => {
  const state = createCodexAppServerProtocolState('turn', 'parent')
  const complete = (item: Record<string, unknown>) =>
    parseCodexAppServerMessage({ method: 'item/completed', params: { threadId: 'parent', item } }, state)
  const waiting = (threadId: string) => parseCodexAppServerMessage({
    method: 'thread/status/changed',
    params: { threadId, status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }
  }, state)
  const spawn = complete({
    type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'spawn', status: 'completed',
    receiverThreadIds: ['a'], agentsStates: {}, prompt: 'review'
  })
  expect(spawn.at(-1)).toEqual(expect.objectContaining({
    type: 'tool.finished', ok: true, subagents: [{ id: 'a', task: 'review', status: 'unknown' }]
  }))
  expect(waiting('other')).toEqual([])
  expect(waiting('a').at(-1)).toMatchObject({ subagents: [{ id: 'a', status: 'waiting_input' }] })
  expect(complete({
    type: 'subAgentActivity', id: 'act', kind: 'started', agentThreadId: 'b', agentPath: '/tests'
  }).at(-1)).toMatchObject({ subagents: [{ id: 'b', name: '/tests', status: 'running' }] })
  expect(complete({
    type: 'collabAgentToolCall', tool: 'wait', id: 'wait1', status: 'completed',
    agentsStates: { a: { status: 'completed', message: 'ok' }, b: { status: 'errored', message: 'failed' } }
  }).at(-1)).toMatchObject({ subagents: [
    { id: 'a', status: 'completed', message: 'ok' }, { id: 'b', status: 'failed', message: 'failed' }
  ] })
  expect(waiting('a')).toEqual([])
  resetCodexTurnStreamState(state, 'next')
  expect(waiting('a')).toEqual([])
  expect(state.threadId).toBe('parent')
})
