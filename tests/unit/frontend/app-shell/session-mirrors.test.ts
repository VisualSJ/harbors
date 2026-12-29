// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { createMirrorSelector } from '../../../../frontend/app-shell/internal/session-mirrors.js'
import { createEmptyAgentSession, useAgentsStore, type AgentSessionModel } from '../../../../frontend/state-agents/index.js'

it('keeps mirror identity past the preview limit and publishes status and transcript replacements', () => {
  const select = createMirrorSelector()
  const state = useAgentsStore.getState()
  const read = (text: string, status: AgentSessionModel['status'] = 'running') => select({
    ...state, bySession: { s: { ...createEmptyAgentSession('s', 'w'), status,
      turns: [{ turnId: 't', tools: [], status: 'running', startedAtMs: 0, messages: [
        { role: 'thinking', messageId: 'a', text: 'hidden', updatedAtMs: 0 },
        { role: 'assistant', messageId: 'b', text: ' one\n', updatedAtMs: 1 },
        { role: 'assistant', messageId: 'c', text, updatedAtMs: 2 }
      ] }] } }
  }).get('s')
  const prefix = 'x'.repeat(140)
  const initial = read(prefix)
  expect(initial?.preview).toBe('one ' + 'x'.repeat(135) + '…')
  expect(read(prefix + 'more')).toBe(initial)
  expect(read(prefix, 'idle')?.status).toBe('idle')
  expect(read('   two')?.preview).toBe('one two')
  expect(select({ ...state, bySession: {} }).size).toBe(0)
})
