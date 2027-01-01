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

describe('Workblock summary & live elapsed timer', () => {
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

  it('omits redundant generic counts but keeps failure and interruption notices', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const generic = { toolName: 'custom_action', input: {} }
    const turn: AgentTurnModel = {
      turnId: 'generic', startedAtMs: 1000, status: 'completed', messages: [],
      tools: [makeTool(1, generic), makeTool(2, generic)]
    }
    try {
      act(() => root.render(<TurnView active={false} turn={turn} />))
      expect(host.querySelector('.hb-chat-workblock__summary')).not.toBeNull()
      expect(host.querySelector('.hb-chat-workblock__counts')).toBeNull()
      act(() => root.render(<TurnView active={false} turn={{ ...turn, tools: [
        makeTool(1, { ...generic, status: 'interrupted' }),
        makeTool(2, { ...generic, status: 'failed' })
      ] }} />))
      expect(host.querySelector('.hb-chat-workblock__counts')?.textContent).toMatch(/^已?中断 · 失败 × 1$/)
    } finally {
      act(() => root.unmount())
    }
  })

  it('summarizes the plan and tool attempts, exposes failures and folds details on completion', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const turn: AgentTurnModel = {
      turnId: 'summary',
      startedAtMs: 1000,
      status: 'running',
      messages: [],
      tools: [
        makeTool(1, {
          toolName: 'update_plan',
          input: { plan: [{ status: 'in_progress', step: '检查接口' }] }
        }),
        makeTool(2),
        makeTool(3),
        makeTool(4, { toolName: 'bash', input: { cmd: 'pnpm test' }, status: 'failed' }),
        makeTool(5, { status: 'running', finishedAtMs: undefined })
      ]
    }
    try {
      act(() => root.render(<TurnView active turn={turn} />))
      const head = host.querySelector<HTMLButtonElement>('.hb-chat-workblock__head')!
      expect(head.textContent).toContain('检查接口')
      expect(head.textContent).toContain('3 次读取')
      expect(head.textContent).toContain('失败 × 1')
      expect(host.querySelector('.hb-chat__working')?.textContent).toContain('正在读取文件')
      expect(host.textContent).not.toContain('pnpm test')
      act(() => head.click())
      const rows = host.querySelectorAll<HTMLButtonElement>('.hb-chat-tool__trigger')
      expect(rows).toHaveLength(5)
      act(() => rows[3]!.click())
      expect(host.textContent).toContain('output-for-step-4')
      act(() => head.click())
      expect(host.querySelector('.hb-chat-workblock__viewport')).toBeNull()
      act(() => head.click())
      act(() => root.render(<TurnView active={false} turn={{
        ...turn, status: 'completed', tools: [...turn.tools.slice(0, 4), makeTool(5)]
      }} />))
      expect(head.getAttribute('aria-expanded')).toBe('false')
      expect(head.textContent).toContain('检查接口')
      expect(host.querySelector('.hb-chat__working')).toBeNull()
      act(() => head.click())
      expect(host.querySelector('.hb-chat-tool__trigger--failed')).not.toBeNull()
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
      act(() => host.querySelector<HTMLButtonElement>('.hb-chat-workblock__head')!.click())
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
