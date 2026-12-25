// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../../../frontend/design-system/index.js'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'
import type { AgentToolCallModel, AgentTurnModel } from '../../../../frontend/state-agents/index.js'

function makeTool(
  index: number,
  overrides: Partial<AgentToolCallModel> = {}
): AgentToolCallModel {
  return {
    toolCallId: `tool-${index}`,
    toolName: 'read_file',
    input: { cwd: '/repo', path: `/repo/src/step-${index}.ts` },
    outputSummary: `output-for-step-${index}`,
    startedAtMs: index * 1000,
    finishedAtMs: index * 1000 + 600,
    status: 'completed',
    startSeq: index,
    ...overrides
  }
}

describe('Borderless 3-row workblock window & live elapsed timer', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLocale('zh')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    setLocale('en')
  })

  it('renders a 1-step turn directly as a single row without outer workblock header and toggles details in place', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              turnId: 'single-tool',
              startedAtMs: 1000,
              finishedAtMs: 1600,
              status: 'completed',
              messages: [{ messageId: 'a1', role: 'assistant', text: '完成', updatedAtMs: 1600 }],
              tools: [makeTool(1)]
            }}
          />
        )
      })

      expect(host.querySelector('.hb-chat-workblock')).toBeNull()
      expect(host.querySelector('.hb-chat-workblock__head')).toBeNull()
      const trigger = host.querySelector<HTMLButtonElement>('.hb-chat-tool__trigger')
      expect(trigger).not.toBeNull()
      expect(host.querySelector('.hb-chat-tool__details')).toBeNull()

      act(() => trigger!.click())
      expect(host.querySelector('.hb-chat-tool__details')?.textContent).toContain(
        'output-for-step-1'
      )

      act(() => trigger!.click())
      expect(host.querySelector('.hb-chat-tool__details')).toBeNull()
    } finally {
      act(() => root.unmount())
    }
  })

  it('locks preview viewport height to 2 rows for 2 steps and 3 rows (with top fade only >3) for 3..N steps, and never collapses when completed', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      // 2 steps: data-rows="2", no fade mask
      act(() => {
        root.render(
          <TurnView
            active
            turn={{
              turnId: 'two-steps',
              startedAtMs: 1000,
              status: 'running',
              messages: [],
              tools: [makeTool(1), makeTool(2, { status: 'running', finishedAtMs: undefined })]
            }}
          />
        )
      })
      let viewport = host.querySelector('.hb-chat-workblock__viewport')!
      expect(viewport.getAttribute('data-rows')).toBe('2')
      expect(viewport.classList.contains('hb-chat-workblock__viewport--faded')).toBe(false)
      expect(viewport.children).toHaveLength(2)

      // 3 steps: data-rows="3", still no fade mask because all 3 fit
      act(() => {
        root.render(
          <TurnView
            active
            turn={{
              turnId: 'three-steps',
              startedAtMs: 1000,
              status: 'running',
              messages: [],
              tools: [
                makeTool(1),
                makeTool(2),
                makeTool(3, { status: 'running', finishedAtMs: undefined })
              ]
            }}
          />
        )
      })
      viewport = host.querySelector('.hb-chat-workblock__viewport')!
      expect(viewport.getAttribute('data-rows')).toBe('3')
      expect(viewport.classList.contains('hb-chat-workblock__viewport--faded')).toBe(false)
      expect(viewport.children).toHaveLength(3)

      // 6 steps while running (including multi-line thinking & a failed tool): strictly capped at latest 3 rows + fade mask
      const sixStepsBase: AgentTurnModel = {
        turnId: 'six-steps',
        startedAtMs: 1000,
        status: 'running',
        messages: [
          {
            messageId: 'th-4',
            role: 'thinking',
            text: '第一行旧思考\n### 阶段二\n- 定位 **ComposerDock** 软键盘回车拦截逻辑\n```',
            startedAtMs: 4000,
            updatedAtMs: 5800,
            startSeq: 4
          }
        ],
        tools: [
          makeTool(1),
          makeTool(2),
          makeTool(3),
          makeTool(5, {
            toolName: 'bash',
            input: { cmd: 'pnpm test:broken' },
            outputSummary: 'Error: huge stack trace should stay folded',
            status: 'failed',
            startedAtMs: 5800,
            finishedAtMs: 8000,
            startSeq: 5
          }),
          makeTool(6, {
            toolName: 'edit_file',
            input: { cwd: '/repo', path: '/repo/src/ComposerDock.tsx' },
            status: 'running',
            startedAtMs: 8000,
            finishedAtMs: undefined,
            startSeq: 6
          })
        ]
      }

      act(() => {
        root.render(<TurnView active turn={sixStepsBase} />)
      })

      viewport = host.querySelector('.hb-chat-workblock__viewport')!
      const head = host.querySelector<HTMLButtonElement>('.hb-chat-workblock__head')!
      expect(head.textContent).toContain('正在执行 · 6 个步骤')
      expect(head.textContent).toContain('展开全部')
      expect(viewport.getAttribute('data-rows')).toBe('3')
      expect(viewport.classList.contains('hb-chat-workblock__viewport--faded')).toBe(true)
      expect(viewport.children).toHaveLength(3)
      // Earlier steps 1..3 are hidden above the 3-row window
      expect(viewport.textContent).not.toContain('step-1.ts')
      expect(viewport.textContent).not.toContain('step-3.ts')
      // Latest 3 steps (thinking #4, failed tool #5, running tool #6) are visible
      expect(host.querySelector('.hb-chat-reasoning__excerpt')?.textContent).toBe(
        '定位 ComposerDock 软键盘回车拦截逻辑'
      )
      expect(viewport.querySelector('.hb-chat-tool__trigger--failed')).not.toBeNull()
      expect(viewport.textContent).not.toContain('huge stack trace should stay folded')
      expect(viewport.textContent).toContain('src/ComposerDock.tsx')

      // Transition to completed + assistant prose: MUST NOT collapse back to 1 row!
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              ...sixStepsBase,
              status: 'completed',
              finishedAtMs: 14_000,
              messages: [
                ...sixStepsBase.messages,
                {
                  messageId: 'reply-1',
                  role: 'assistant',
                  text: '已完成全部修复。',
                  startedAtMs: 13_000,
                  updatedAtMs: 14_000,
                  startSeq: 7
                }
              ],
              tools: sixStepsBase.tools.map((tool) =>
                tool.toolCallId === 'tool-6'
                  ? { ...tool, status: 'completed', finishedAtMs: 13_000 }
                  : tool
              )
            }}
          />
        )
      })

      const settledHead = host.querySelector<HTMLButtonElement>('.hb-chat-workblock__head')!
      const settledViewport = host.querySelector('.hb-chat-workblock__viewport')!
      expect(settledHead.textContent).toContain('用时 12 秒 · 6 个步骤')
      expect(settledViewport.getAttribute('data-rows')).toBe('3')
      expect(settledViewport.classList.contains('hb-chat-workblock__viewport--faded')).toBe(true)
      expect(settledViewport.children).toHaveLength(3)
      expect(host.querySelector('.hb-chat__prose')?.textContent).toContain('已完成全部修复。')
    } finally {
      act(() => root.unmount())
    }
  })

  it('supports top-bar expand/collapse AND one-click row drill-down from the collapsed 3-row preview', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              turnId: 'drill-down',
              startedAtMs: 1000,
              finishedAtMs: 6000,
              status: 'completed',
              messages: [
                {
                  messageId: 'th-4',
                  role: 'thinking',
                  text: '第一段详细推理\n最终结论摘要',
                  startedAtMs: 4000,
                  updatedAtMs: 5000,
                  startSeq: 4
                }
              ],
              tools: [
                makeTool(1),
                makeTool(2),
                makeTool(3),
                makeTool(5, {
                  toolName: 'bash',
                  input: { cmd: 'pnpm check:arch' },
                  outputSummary: '726 modules checked, 0 violations',
                  startedAtMs: 5000,
                  finishedAtMs: 6000,
                  startSeq: 5
                })
              ]
            }}
          />
        )
      })

      const head = () => host.querySelector<HTMLButtonElement>('.hb-chat-workblock__head')!
      const viewport = () => host.querySelector('.hb-chat-workblock__viewport')!

      // Initially collapsed at 3 rows
      expect(head().getAttribute('aria-expanded')).toBe('false')
      expect(viewport().children).toHaveLength(3)
      expect(host.querySelector('.hb-chat-tool__details')).toBeNull()

      // Click directly on the bash row inside the collapsed 3-row preview -> expands workblock AND opens bash details!
      const previewToolTriggers = host.querySelectorAll<HTMLButtonElement>('.hb-chat-tool__trigger')
      const bashTriggerInPreview = previewToolTriggers[previewToolTriggers.length - 1]!
      act(() => bashTriggerInPreview.click())

      expect(head().getAttribute('aria-expanded')).toBe('true')
      expect(head().textContent).toContain('收起')
      expect(viewport().classList.contains('hb-chat-workblock__viewport--expanded')).toBe(true)
      expect(viewport().classList.contains('hb-chat-workblock__viewport--faded')).toBe(false)
      expect(viewport().children).toHaveLength(5)
      const openDetails = host.querySelectorAll('.hb-chat-tool__details')
      expect(openDetails).toHaveLength(1)
      expect(openDetails[0]?.textContent).toContain('726 modules checked, 0 violations')

      // Collapse via top bar -> returns to clean 3-row single-line preview (details hidden in preview)
      act(() => head().click())
      expect(head().getAttribute('aria-expanded')).toBe('false')
      expect(viewport().getAttribute('data-rows')).toBe('3')
      expect(viewport().children).toHaveLength(3)
      expect(host.querySelector('.hb-chat-tool__details')).toBeNull()

      // One-click drill-down on the thinking preview row -> expands workblock AND opens full thinking text!
      const thinkingTriggerInPreview = host.querySelector<HTMLButtonElement>(
        '.hb-chat-reasoning__trigger'
      )!
      act(() => thinkingTriggerInPreview.click())
      expect(head().getAttribute('aria-expanded')).toBe('true')
      expect(host.querySelector('.hb-chat-reasoning__content')?.textContent).toContain(
        '第一段详细推理'
      )
    } finally {
      act(() => root.unmount())
    }
  })

  it('ticks live 1s elapsed timers for workblock header and running tool/thinking rows, guards clock skew, cleans up intervals, and falls back when end timestamps are missing', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      // Historical completed turn mounts ZERO timers
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              turnId: 'hist',
              startedAtMs: 1000,
              finishedAtMs: 5000,
              status: 'completed',
              messages: [],
              tools: [makeTool(1), makeTool(2)]
            }}
          />
        )
      })
      expect(vi.getTimerCount()).toBe(0)

      // Live running multi-step workblock started at t=1_000 (9s elapsed at t=10_000),
      // with last tool started at t=9_500 (<1s elapsed initially)
      const renderLive = (
        nowToolStartMs: number,
        status: 'running' | 'completed' = 'running',
        includeAssistant = false
      ) => {
        act(() => {
          root.render(
            <TurnView
              active={status === 'running'}
              turn={{
                turnId: 'live-timer',
                startedAtMs: 1000,
                status,
                messages: includeAssistant
                  ? [
                      {
                        messageId: 'ans',
                        role: 'assistant',
                        text: '流式正文中…',
                        updatedAtMs: Date.now(),
                        startSeq: 3
                      }
                    ]
                  : [],
                tools: [
                  {
                    toolCallId: 't1',
                    toolName: 'read_file',
                    input: { path: 'a.ts' },
                    startedAtMs: 1000,
                    status: 'completed',
                    startSeq: 1
                  },
                  {
                    toolCallId: 't2',
                    toolName: 'bash',
                    input: { cmd: 'pnpm build' },
                    startedAtMs: nowToolStartMs,
                    status: includeAssistant || status === 'completed' ? 'completed' : 'running',
                    startSeq: 2
                  }
                ]
              }}
            />
          )
        })
      }

      renderLive(9500, 'running', false)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      expect(host.querySelector('.hb-chat-workblock__summary')?.textContent).toBe(
        '正在执行 · 2 个步骤 · 9s'
      )
      expect(host.querySelector('.hb-chat-tool__running-text')?.textContent).toBe('运行中…')

      // Advance 1s -> t=11_000: header 10s, running tool 1s (>=1s shows live seconds!)
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(host.querySelector('.hb-chat-workblock__summary')?.textContent).toBe(
        '正在执行 · 2 个步骤 · 10s'
      )
      expect(host.querySelector('.hb-chat-tool__running-text')?.textContent).toBe('运行中 1s')

      // Advance 55s -> t=66_000: header 1m 5s (65s), running tool 56s
      act(() => {
        vi.advanceTimersByTime(55_000)
      })
      expect(host.querySelector('.hb-chat-workblock__summary')?.textContent).toBe(
        '正在执行 · 2 个步骤 · 1m 5s'
      )
      expect(host.querySelector('.hb-chat-tool__running-text')?.textContent).toBe('运行中 56s')

      // Transition to streaming assistant prose WITHOUT finishedAtMs/durationMs on tools:
      // workblock/tool intervals MUST stop immediately (only the 1.5s streaming cursor timeout remains),
      // settled summary smoothly falls back to 1m 5s, and completing the turn leaves 0 timers!
      renderLive(9500, 'running', true)
      expect(vi.getTimerCount()).toBe(1)
      expect(host.querySelector('.hb-chat-workblock__summary')?.textContent).toBe(
        '用时 1 分 5 秒 · 2 个步骤'
      )
      renderLive(9500, 'completed', true)
      expect(vi.getTimerCount()).toBe(0)

      // Single streaming thinking step with future remote clock skew (+5s ahead of Date.now()):
      // clamps to 0s (never negative) and ticks 6s after 6 seconds!
      vi.setSystemTime(100_000)
      act(() => {
        root.render(
          <TurnView
            active
            turn={{
              turnId: 'single-thinking-skew',
              startedAtMs: 105_000,
              status: 'running',
              messages: [
                {
                  messageId: 'th-skew',
                  role: 'thinking',
                  text: '正在规划…',
                  startedAtMs: 105_000,
                  updatedAtMs: 105_000
                }
              ],
              tools: []
            }}
          />
        )
      })
      expect(host.querySelector('.hb-chat-reasoning__label')?.textContent).toBe('思考中…')

      act(() => {
        vi.advanceTimersByTime(6000)
      })
      expect(host.querySelector('.hb-chat-reasoning__label')?.textContent).toBe('思考中 6s')
    } finally {
      act(() => root.unmount())
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('contains zero hardcoded color literals in modified feature-agent-chat files', () => {
    const rootDir = resolve(import.meta.dirname, '../../../../frontend/feature-agent-chat/internal')
    const files = [
      'TurnView.tsx',
      'ToolActivityRun.tsx',
      'ReasoningDisclosure.tsx',
      'live-elapsed.ts',
      'agent-chat.css'
    ]
    const colorLiteralPattern = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/
    for (const file of files) {
      const content = readFileSync(resolve(rootDir, file), 'utf8')
      expect(content, `${file} must not hardcode color literals`).not.toMatch(colorLiteralPattern)
    }
  })
})
