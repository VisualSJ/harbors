// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { QuestionCard } from '../../../../frontend/feature-agent-chat/internal/QuestionCard.js'
import { useAgentsStore, reduceAgentEvent } from '../../../../frontend/state-agents/index.js'
import type { AgentQuestionCard, AgentEvent } from '@harbor/contracts'

const card: AgentQuestionCard = { requestId: 'ask', delivery: 'async', questions: [
  { id: 'workbench', question: '还能看到工作台吗？', options: [{ label: '是' }, { label: '否' }] },
  { id: 'where', question: '跳到了哪里？', multiSelect: true, options: [{ label: '项目' }, { label: '首页' }] }
] }

it('collects single, multiple and custom answers, keeps drafts on error and folds on success', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const el = document.createElement('div')
  document.body.append(el)
  const root = createRoot(el)
  const sendTurn = vi.spyOn(useAgentsStore.getState(), 'sendTurn').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  try {
    await act(async () => root.render(<QuestionCard sessionId="s" turnId="t" card={card} enabled />))
    const submit = el.querySelector<HTMLElement>('v-button')!
    await act(async () => submit.click())
    expect(sendTurn).not.toHaveBeenCalled()
    for (const input of el.querySelectorAll('input')) await act(async () => input.click())
    await act(async () => {
      el.querySelectorAll('v-input')[1]!.dispatchEvent(new CustomEvent('input', { detail: { value: '1,2' } }))
    })
    await act(async () => submit.click())
    expect(sendTurn).toHaveBeenCalledWith('s', expect.stringContaining('首页'), {
      questionReply: { requestId: 'ask', turnId: 't', delivery: 'async', answers: [['否'], ['项目','首页','1,2']] }
    })
    expect(el.querySelector('[role=alert]')).toBeTruthy()
    await act(async () => submit.click())
    expect(el.querySelector('details')?.textContent).toContain('1,2')
    expect(el.querySelector('v-button')).toBeNull()
  } finally {
    sendTurn.mockRestore()
    await act(async () => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  }
})

it('replays metadata and the answer without repeating the streamed message', () => {
  const msg = { type: 'message.delta', turnId: 't', role: 'assistant', messageId: 'ask', delta: '' } as const
  const events: AgentEvent[] = [{ ...msg, delta: '重连' }, { ...msg, card },
    { type: 'tool.started', turnId: 't', toolCallId: 'tool', toolName: 'read', input: {} },
    { ...msg, answered: '首页' }]
  let state
  for (const [i, event] of events.entries()) {
    state = reduceAgentEvent(state, { sessionId: 's', workspaceId: 'w', seq: i+1, timestampMs: i, event })
  }
  expect(state?.turns[0]?.messages).toEqual([expect.objectContaining({ text: '重连', card, answered: '首页' })])
})
