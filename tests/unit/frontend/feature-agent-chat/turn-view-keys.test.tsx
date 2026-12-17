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
