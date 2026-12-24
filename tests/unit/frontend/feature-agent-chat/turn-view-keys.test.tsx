// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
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
    toolCallId: 'one',
    toolName: 'File ../../../repo/bench/edit/test.py',
    input: {},
    startedAtMs: 500,
    finishedAtMs: 1500,
    status: 'completed' as const
  }
  const thought = {
    messageId: 'a',
    role: 'thinking' as const,
    text: 'abc',
    startedAtMs: 0,
    updatedAtMs: 0
  }

  it('keeps multi-step workblocks in a zero-collapse preview window and expands full timeline on click', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              ...turn,
              messages: [
                { ...thought, startSeq: 1 },
                { ...thought, startSeq: 2, messageId: 'b' },
                { ...thought, startSeq: 4, role: 'assistant', text: 'progress', startedAtMs: 500 },
                { ...thought, startSeq: 6, startedAtMs: 1500 }
              ],
              tools: [
                { ...tool, startSeq: 3 },
                {
                  ...tool,
                  startSeq: 5,
                  toolCallId: 'two',
                  toolName: 'shell',
                  input: { cmd: 'echo check' }
                }
              ]
            }}
          />
        )
      })
      const triggers = host.querySelectorAll<HTMLButtonElement>('.hb-chat-workblock__trigger')
      expect(triggers).toHaveLength(2)
      expect(triggers[0]?.textContent).toMatch(/Worked for 1\.5s · 2 steps|用时 1\.5 秒 · 2 个步骤/)
      expect(triggers[1]?.textContent).toMatch(/Worked for 2\.0s · 2 steps|用时 2\.0 秒 · 2 个步骤/)

      const viewports = host.querySelectorAll('.hb-chat-workblock__viewport')
      expect(viewports).toHaveLength(2)
      expect(viewports[0]?.getAttribute('data-rows')).toBe('2')
      expect(viewports[1]?.getAttribute('data-rows')).toBe('2')

      // Verify exact sequence order, merged thinking duration, and path verb detection
      expect(host.innerHTML).toMatch(
        /Thought for 0\.5s.*Used.*…\/edit\/test\.py.*progress.*Ran.*echo check.*Thought for 1\.0s/s
      )
      expect(host.innerHTML).not.toContain('Edited')

      act(() => {
        triggers[0]!.click()
        triggers[1]!.click()
      })
      expect(triggers[0]?.getAttribute('aria-expanded')).toBe('true')
      expect(triggers[1]?.getAttribute('aria-expanded')).toBe('true')
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('caps running >3-step workblocks to the latest 3 rows with top fade mask, keeps 3 rows on completion, and replaces unknown tool names', () => {
    const runningHtml = renderToStaticMarkup(
      <TurnView
        active
        turn={{
          turnId: 't-live',
          startedAtMs: 0,
          status: 'running',
          messages: [
            { messageId: 'th-1', role: 'thinking', text: 'plan 1', startedAtMs: 0, updatedAtMs: 400, startSeq: 1 },
            { messageId: 'th-2', role: 'thinking', text: 'plan 2', startedAtMs: 2000, updatedAtMs: 2500, startSeq: 4 }
          ],
          tools: [
            {
              toolCallId: 'u1',
              toolName: 'unknown',
              input: { description: 'Subagent check' },
              startedAtMs: 400,
              finishedAtMs: 1200,
              status: 'completed',
              startSeq: 2
            },
            {
              toolCallId: 'f1',
              toolName: 'bash',
              input: { cmd: 'python3 broken.py' },
              startedAtMs: 1200,
              finishedAtMs: 1800,
              status: 'failed',
              startSeq: 3
            },
            {
              toolCallId: 'live-1',
              toolName: 'read_file',
              input: { path: '/repo/final.ts' },
              startedAtMs: 2500,
              status: 'running',
              startSeq: 5
            }
          ]
        }}
      />
    )
    expect(runningHtml).toMatch(/Running · 5 steps|正在执行 · 5 个步骤/)
    expect(runningHtml).toContain('hb-chat-workblock__viewport--faded')
    expect(runningHtml).not.toContain('plan 1')
    expect(runningHtml).not.toContain('Subagent check')
    expect(runningHtml).toContain('python3 broken.py')
    expect(runningHtml).toContain('plan 2')
    expect(runningHtml).toContain('final.ts')

    // Once completed with an assistant reply, keeps 3-row preview without auto-expanding error stack and uses fallback for unknown tool
    const finishedHtml = renderToStaticMarkup(
      <TurnView
        active={false}
        turn={{
          turnId: 't-done',
          startedAtMs: 0,
          finishedAtMs: 22_000,
          status: 'completed',
          messages: [
            { messageId: 'th-1', role: 'thinking', text: 'plan', startedAtMs: 0, updatedAtMs: 1000, startSeq: 1 },
            { messageId: 'ans', role: 'assistant', text: 'Fixed it.', startedAtMs: 21_500, updatedAtMs: 22_000, startSeq: 4 }
          ],
          tools: [
            {
              toolCallId: 'u1',
              toolName: 'unknown',
              input: {},
              startedAtMs: 1000,
              finishedAtMs: 10_000,
              status: 'completed',
              startSeq: 2
            },
            {
              toolCallId: 'f1',
              toolName: 'bash',
              input: { cmd: 'exit 1' },
              outputSummary: 'Traceback: huge error stack',
              startedAtMs: 10_000,
              finishedAtMs: 21_000,
              status: 'failed',
              startSeq: 3
            }
          ]
        }}
      />
    )
    expect(finishedHtml).toMatch(/Worked for 21s · 3 steps|用时 21 秒 · 3 个步骤/)
    expect(finishedHtml).toContain('hb-chat-tool__trigger--failed')
    expect(finishedHtml).not.toContain('Traceback: huge error stack')
    expect(finishedHtml).not.toContain('unknown')
  })

  it('flattens consecutive tools into a single borderless workblock without nested ToolActivityRun summary', () => {
    const html = renderToStaticMarkup(
      <TurnView
        active={false}
        turn={{
          ...turn,
          messages: [],
          tools: [
            { ...tool, toolKind: 'read' },
            { ...tool, toolKind: 'execute', toolName: 'find .', toolCallId: 'two' }
          ]
        }}
      />
    )
    expect(html).toMatch(/Worked for 1\.0s · 2 steps|用时 1\.0 秒 · 2 个步骤/)
    expect(html).toContain('Read')
    expect(html).toContain('find .')
    expect(html).not.toContain('hb-chat-activity__summary')
    expect(html).not.toContain('hb-chat-activity__list')
  })

  it('reactivates thinking after tools and distinguishes interruption from failure', () => {
    const html = renderToStaticMarkup(
      <TurnView
        active
        turn={{
          ...turn,
          status: 'running',
          finishedAtMs: undefined,
          messages: [{ ...thought, startedAtMs: 1800 }],
          tools: [{ ...tool, status: 'interrupted' }]
        }}
      />
    )
    expect(html).toMatch(/Interrupted.*hb-chat-reasoning__label--active/s)
  })
})
