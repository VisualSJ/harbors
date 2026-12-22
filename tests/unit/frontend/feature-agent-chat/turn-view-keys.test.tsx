import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'

describe('TurnView message role separation', () => {
  it('renders both thinking disclosure and assistant reply when messages share the same messageId', () => {
    const html = renderToStaticMarkup(
      <TurnView
        active={false}
        turn={{
          turnId: 'turn-1',
          userPrompt: 'Explain',
          messages: [
            { messageId: 'step-16', role: 'thinking', text: 'Thinking body', updatedAtMs: 1200 },
            { messageId: 'step-16', role: 'assistant', text: 'Assistant reply body', updatedAtMs: 1500 }
          ],
          tools: [],
          status: 'completed',
          startedAtMs: 1000,
          finishedAtMs: 1500,
          thinkingStartedAtMs: 1100,
          thinkingDurationMs: 400
        }}
      />
    )

    expect(html).toContain('hb-chat-reasoning')
    expect(html).toContain('Thought for 0.4s')
    expect(html).toContain('<div class="hb-md"><p class="hb-md__p">Assistant reply body</p></div>')
    expect(html).not.toContain('Thinking body')
  })
})

describe('turn activity timeline', () => {
  const turn = { turnId: 'turn', startedAtMs: 0, status: 'completed' as const, finishedAtMs: 2500 }
  const tool = {
    toolCallId: 'one', toolName: 'File ../../../repo/bench/edit/test.py',
    input: {}, startedAtMs: 500, finishedAtMs: 1500, status: 'completed' as const
  }
  const thought = {
    messageId: 'a', role: 'thinking' as const, text: 'abc', startedAtMs: 0, updatedAtMs: 0
  }

  it('orders by sequence even on timestamp ties and times adjacent thoughts as one phase', () => {
    const html = renderToStaticMarkup(<TurnView active={false} turn={{
      ...turn,
      messages: [
        { ...thought, startSeq: 1 },
        { ...thought, startSeq: 2, messageId: 'b' },
        { ...thought, startSeq: 4, role: 'assistant', text: 'progress', startedAtMs: 500 },
        { ...thought, startSeq: 6, startedAtMs: 1500 }
      ],
      tools: [
        { ...tool, startSeq: 3 },
        { ...tool, startSeq: 5, toolCallId: 'two', toolName: 'shell', input: { cmd: 'echo check' } }
      ]
    }} />)
    expect(html).toMatch(/Thought for 0.5s.*Used.*…\/edit\/test.py.*progress.*Ran.*echo check.*Thought for 1.0s/s)
    expect(html).not.toContain('Edited')
    expect(html).not.toContain('2 steps')
  })

  it('uses structured kinds, wall time and initially collapses completed groups', () => {
    const html = renderToStaticMarkup(<TurnView active={false} turn={{
      ...turn, messages: [], tools: [
        { ...tool, toolKind: 'read' },
        { ...tool, toolKind: 'execute', toolName: 'find .', toolCallId: 'two' }
      ]
    }} />)
    expect(html).toContain('2 steps · 1.0s')
    expect(html).toContain('1 read, 1 command')
    expect(html).not.toContain('hb-chat-activity__list')
  })

  it('reactivates thinking after tools and distinguishes interruption from failure', () => {
    const html = renderToStaticMarkup(<TurnView active turn={{
      ...turn, status: 'running', finishedAtMs: undefined,
      messages: [{ ...thought, startedAtMs: 1800 }],
      tools: [{ ...tool, status: 'interrupted' }]
    }} />)
    expect(html).toMatch(/Interrupted.*hb-chat-reasoning__label--active/s)
  })
})
