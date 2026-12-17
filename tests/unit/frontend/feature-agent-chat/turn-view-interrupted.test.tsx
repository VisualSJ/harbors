import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'

describe('TurnView interrupted turn UX', () => {
  it('renders interrupted-by-restart badge, stops tool spinner, and shows Continue when onContinue is provided', () => {
    const onContinue = vi.fn()
    const html = renderToStaticMarkup(
      <TurnView
        active={false}
        onContinue={onContinue}
        turn={{
          turnId: 'turn-int-1',
          userPrompt: 'Run tests',
          messages: [
            { messageId: 'm1', role: 'assistant', text: 'Starting tests...', updatedAtMs: 1200 }
          ],
          tools: [
            {
              toolCallId: 't1',
              toolName: 'bash',
              input: { command: 'pnpm test' },
              status: 'failed',
              startedAtMs: 1100,
              finishedAtMs: 2000
            }
          ],
          status: 'interrupted',
          interruptedByRestart: true,
          startedAtMs: 1000,
          finishedAtMs: 2000
        }}
      />
    )

    expect(html).toContain('Interrupted by restart')
    expect(html).toContain('Continue')
    expect(html).not.toContain('hb-chat-tool__spinner')
    expect(html).not.toContain('Running…')
  })

  it('renders plain Interrupted without Continue when onContinue is omitted', () => {
    const html = renderToStaticMarkup(
      <TurnView
        active={false}
        turn={{
          turnId: 'turn-int-2',
          userPrompt: 'Run',
          messages: [],
          tools: [],
          status: 'interrupted',
          startedAtMs: 1000,
          finishedAtMs: 1500
        }}
      />
    )

    expect(html).toContain('Interrupted')
    expect(html).not.toContain('Interrupted by restart')
    expect(html).not.toContain('>Continue<')
  })
})
