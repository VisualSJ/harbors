// @vitest-environment happy-dom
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
    outputSummary: `ok-${index}`,
    startedAtMs: index * 1000,
    finishedAtMs: index * 1000 + 400,
    status: 'completed',
    startSeq: index,
    ...overrides
  }
}

describe('Running turn UI visibility, streaming cursor idle convergence & workblock failure semantics', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLocale('zh')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    setLocale('en')
  })

  it('moves the live status to the composer without duplicating it and clears it on completion', () => {
    const feed = document.createElement('div')
    const perch = document.createElement('div')
    const root = createRoot(feed)
    try {
      const turn: AgentTurnModel = {
        turnId: 'perch', status: 'running', messages: [], tools: [], startedAtMs: Date.now()
      }
      act(() => root.render(<TurnView active turn={turn} workingHost={perch} />))
      expect(feed.querySelector('.hb-chat__working')).toBeNull()
      expect(perch.querySelectorAll('.hb-chat__working')).toHaveLength(1)
      act(() => root.render(<TurnView active={false} turn={{ ...turn, status: 'completed' }} workingHost={perch} />))
      expect(perch.childElementCount).toBe(0)
    } finally {
      act(() => root.unmount())
    }
  })

  it('auto-retracts trailing streaming cursor after 1.5s of delta inactivity, reveals bottom working spinner + elapsed timer, and immediately restores cursor on new delta', () => {
    vi.useFakeTimers()
    const t0 = 10_000
    vi.setSystemTime(t0)

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      const renderTurn = (
        text: string,
        updatedAtMs: number,
        status: 'running' | 'completed' = 'running'
      ) => {
        act(() => {
          root.render(
            <TurnView
              active={status === 'running'}
              turn={{
                turnId: 'turn-stream-idle',
                startedAtMs: t0 - 2000,
                ...(status === 'completed' ? { finishedAtMs: Date.now() } : {}),
                status,
                messages: [
                  {
                    messageId: 'm1',
                    role: 'assistant',
                    text,
                    startedAtMs: t0,
                    updatedAtMs,
                    startSeq: 1
                  }
                ],
                tools: []
              }}
            />
          )
        })
      }

      // Actively streaming (< 1500ms since updatedAtMs): cursor visible, bottom working hidden
      renderTurn('阶段性说明。', t0)
      expect(host.querySelector('.hb-md__cursor')).not.toBeNull()
      expect(host.querySelector('.hb-chat__working')).toBeNull()

      // At 1499ms: still within 1.5s active window
      act(() => {
        vi.advanceTimersByTime(1499)
      })
      expect(host.querySelector('.hb-md__cursor')).not.toBeNull()
      expect(host.querySelector('.hb-chat__working')).toBeNull()

      // Cross 1500ms threshold: cursor auto-retracts, bottom working spinner appears without initial <2s flicker
      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(host.querySelector('.hb-md__cursor')).toBeNull()
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe('正在等待响应…')

      // Advance 1s (2.5s elapsed since last delta >= 2s): shows live elapsed seconds
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe('正在等待响应… · 2s')

      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe('正在等待响应… · 12s')

      // New message.delta arrives -> immediately restores streaming cursor and hides bottom working spinner
      const tResume = Date.now()
      renderTurn('阶段性说明。继续输出新段落…', tResume)
      expect(host.querySelector('.hb-md__cursor')).not.toBeNull()
      expect(host.querySelector('.hb-chat__working')).toBeNull()

      // Idle again for 1.5s -> retracts cursor again with fresh elapsed anchor
      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(host.querySelector('.hb-md__cursor')).toBeNull()
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe('正在等待响应…')

      // Completing the turn cleans up all timers and removes working indicator
      renderTurn('阶段性说明。继续输出新段落…完毕。', Date.now(), 'completed')
      expect(host.querySelector('.hb-md__cursor')).toBeNull()
      expect(host.querySelector('.hb-chat__working')).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      act(() => root.unmount())
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('surfaces active background subagent name and live elapsed time in the 12-step screenshot scenario (without tainting workblock header red for an earlier non-zero step)', () => {
    vi.useFakeTimers()
    const baseMs = 100_000
    vi.setSystemTime(baseMs + 190_000)

    const tools: AgentToolCallModel[] = [
      makeTool(1, { startedAtMs: baseMs + 1000, finishedAtMs: baseMs + 2000 }),
      makeTool(2, { startedAtMs: baseMs + 2000, finishedAtMs: baseMs + 5000 }),
      makeTool(3, {
        toolName: 'bash',
        input: { cmd: 'rg "legacy_flag" src/' },
        outputSummary: 'exit code 1',
        status: 'failed',
        startedAtMs: baseMs + 5000,
        finishedAtMs: baseMs + 7000,
        startSeq: 3
      }),
      makeTool(4, { startedAtMs: baseMs + 7000, finishedAtMs: baseMs + 20_000 }),
      makeTool(5, { startedAtMs: baseMs + 20_000, finishedAtMs: baseMs + 45_000 }),
      makeTool(6, { startedAtMs: baseMs + 45_000, finishedAtMs: baseMs + 70_000 }),
      makeTool(7, { startedAtMs: baseMs + 70_000, finishedAtMs: baseMs + 95_000 }),
      makeTool(8, { startedAtMs: baseMs + 95_000, finishedAtMs: baseMs + 120_000 }),
      makeTool(9, { startedAtMs: baseMs + 120_000, finishedAtMs: baseMs + 150_000 }),
      makeTool(10, { startedAtMs: baseMs + 150_000, finishedAtMs: baseMs + 188_000 }),
      makeTool(11, {
        toolName: 'Run update_steps',
        input: {
          steps: [
            { title: 'Inspect PR review comments', status: 'done' },
            { title: 'Fix review comments and CI', status: 'in_progress' }
          ]
        },
        startedAtMs: baseMs + 188_000,
        finishedAtMs: baseMs + 188_500,
        startSeq: 11
      }),
      makeTool(12, {
        toolName: 'Run invoke_subagent · PR #132 Review & CI Fixer',
        input: {
          TypeName: 'self',
          Role: 'PR #132 Review & CI Fixer',
          Prompt: 'Fix all review comments and run pnpm check'
        },
        durationMs: 49,
        startedAtMs: baseMs + 188_900,
        finishedAtMs: baseMs + 188_949,
        status: 'completed',
        startSeq: 12
      })
    ]

    const msgTimeMs = baseMs + 190_000
    const turn: AgentTurnModel = {
      turnId: 'turn-pr132',
      userPrompt: '排查并修复 PR #132 的 CI 和 review 问题',
      startedAtMs: baseMs,
      status: 'running',
      tools,
      messages: [
        {
          messageId: 'phase-msg',
          role: 'assistant',
          text: '已一并排查了 review 意见，改完跑通全量门禁后我立即同步推送到 PR #132。',
          startedAtMs: msgTimeMs - 400,
          updatedAtMs: msgTimeMs,
          startSeq: 13
        }
      ]
    }

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => {
        root.render(<TurnView active turn={turn} />)
      })

      // 1. Workblock summary header is completed (checkmark), NOT failed red cross, despite step 3 failing
      const workblock = host.querySelector('.hb-chat-workblock')!
      expect(workblock.classList.contains('hb-chat-workblock--failed')).toBe(false)
      expect(
        workblock.querySelector('.hb-chat-workblock__status .hb-chat-tool__glyph--ok')
      ).not.toBeNull()
      expect(
        workblock.querySelector('.hb-chat-workblock__status .hb-chat-tool__glyph--failed')
      ).toBeNull()
      expect(workblock.querySelector('.hb-chat-workblock__summary')?.textContent).toBe(
        '用时 3 分 8 秒 · 12 个步骤'
      )

      // Expanding the workblock confirms step 3 itself STILL preserves its red failed status row
      const wbTrigger = host.querySelector<HTMLButtonElement>('.hb-chat-workblock__trigger')!
      act(() => wbTrigger.click())
      const failedRows = host.querySelectorAll('.hb-chat-tool__trigger--failed')
      expect(failedRows).toHaveLength(1)
      expect(failedRows[0]?.textContent).toContain('rg "legacy_flag" src/')

      // 2. Initially streaming prose cursor is visible; after 1.5s silence it retracts and shows subagent status
      expect(host.querySelector('.hb-md__cursor')).not.toBeNull()
      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(host.querySelector('.hb-md__cursor')).toBeNull()
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在等待子代理：PR #132 Review & CI Fixer'
      )

      // 3. Advance to 45.5s and 2m 15.5s elapsed -> shows live waiting duration in zh and en
      act(() => {
        vi.advanceTimersByTime(44_000)
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在等待子代理：PR #132 Review & CI Fixer · 45s'
      )

      act(() => {
        vi.advanceTimersByTime(90_000)
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在等待子代理：PR #132 Review & CI Fixer · 2m 15s'
      )

      act(() => {
        setLocale('en')
        root.render(<TurnView active turn={turn} />)
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        'Waiting for subagent: PR #132 Review & CI Fixer · 2m 15s'
      )

      // 4. Unnamed invoke_subagent falls back cleanly to generic background subagent label
      act(() => {
        setLocale('zh')
        root.render(
          <TurnView
            active
            turn={{
              ...turn,
              tools: [
                makeTool(1, {
                  toolName: 'Run invoke_subagent',
                  input: { TypeName: 'self', Prompt: 'Check logs' },
                  startedAtMs: baseMs + 1000,
                  finishedAtMs: baseMs + 1050,
                  startSeq: 1
                })
              ]
            }}
          />
        )
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在等待后台子代理… · 2m 15s'
      )

      // 5. Once subagent returns and main agent runs post-subagent verification tools in a new workblock,
      // stale subagent waiting is cleared in favor of current step / response state
      const nowAfterWake = Date.now()
      act(() => {
        root.render(
          <TurnView
            active
            turn={{
              ...turn,
              tools: [
                ...turn.tools,
                makeTool(14, {
                  toolName: 'bash',
                  input: { cmd: 'git status' },
                  startedAtMs: nowAfterWake - 5000,
                  finishedAtMs: nowAfterWake - 4500,
                  startSeq: 14
                })
              ],
              messages: [
                ...turn.messages,
                {
                  messageId: 'post-wake-msg',
                  role: 'assistant',
                  text: '子代理已完成修复，正在核对工作区状态。',
                  startedAtMs: nowAfterWake - 4200,
                  updatedAtMs: nowAfterWake - 4000,
                  startSeq: 15
                }
              ]
            }}
          />
        )
      })
      // Falls through to the still-in_progress update_steps step title
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在执行：Fix review comments and CI · 4s'
      )
    } finally {
      act(() => root.unmount())
    }
  })

  it('surfaces active in_progress step title from update_steps and clears it once all steps settle', () => {
    vi.useFakeTimers()
    const t0 = 50_000
    vi.setSystemTime(t0 + 6000)

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      const makeStepTurn = (
        steps: ReadonlyArray<{ readonly title: string; readonly status: string }>
      ): AgentTurnModel => ({
        turnId: 'turn-steps',
        startedAtMs: t0,
        status: 'running',
        tools: [
          makeTool(1, {
            toolName: 'Run update_steps',
            input: JSON.stringify({ steps }),
            startedAtMs: t0 + 500,
            finishedAtMs: t0 + 550,
            startSeq: 1
          })
        ],
        messages: [
          {
            messageId: 'm-step',
            role: 'assistant',
            text: '正在推进当前步骤…',
            startedAtMs: t0 + 900,
            updatedAtMs: t0 + 1000,
            startSeq: 2
          }
        ]
      })

      act(() => {
        root.render(
          <TurnView
            active
            turn={makeStepTurn([
              { title: 'Inspect codebase', status: 'done' },
              { title: 'Run full check gates', status: 'in_progress' },
              { title: 'Merge branch into main', status: 'pending' }
            ])}
          />
        )
      })

      expect(host.querySelector('.hb-md__cursor')).toBeNull()
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        '正在执行：Run full check gates · 5s'
      )

      act(() => {
        setLocale('en')
        root.render(
          <TurnView
            active
            turn={makeStepTurn([
              { title: 'Inspect codebase', status: 'done' },
              { title: 'Run full check gates', status: 'in_progress' }
            ])}
          />
        )
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe(
        'Working on: Run full check gates · 5s'
      )

      // When all steps are marked done, falls back to generic waiting for response
      act(() => {
        setLocale('zh')
        root.render(
          <TurnView
            active
            turn={makeStepTurn([
              { title: 'Inspect codebase', status: 'done' },
              { title: 'Run full check gates', status: 'done' }
            ])}
          />
        )
      })
      expect(host.querySelector('.hb-chat__working')?.textContent).toBe('正在等待响应… · 5s')
    } finally {
      act(() => root.unmount())
    }
  })

  it('marks ActivityWorkBlock header as failed ONLY when the last tool step in the block failed', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      // Case 1: Intermediate tool failed, subsequent tool running -> running header spinner is NOT red failed
      act(() => {
        root.render(
          <TurnView
            active
            turn={{
              turnId: 'wb-mid-fail-running',
              startedAtMs: 1000,
              status: 'running',
              messages: [],
              tools: [
                makeTool(1, { status: 'failed' }),
                makeTool(2, { status: 'running', finishedAtMs: undefined })
              ]
            }}
          />
        )
      })
      let wb = host.querySelector('.hb-chat-workblock')!
      expect(wb.classList.contains('hb-chat-workblock--failed')).toBe(false)
      expect(wb.querySelector('.hb-chat-workblock__spinner--failed')).toBeNull()
      // The live phase remains visible below the summary
      expect(host.querySelector('.hb-chat__working')).not.toBeNull()

      // Case 2: Intermediate tool failed, subsequent tool completed -> settled header is green/ok checkmark
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              turnId: 'wb-mid-fail-done',
              startedAtMs: 1000,
              finishedAtMs: 3000,
              status: 'completed',
              messages: [
                { messageId: 'a1', role: 'assistant', text: '排查完成。', updatedAtMs: 3000, startSeq: 3 }
              ],
              tools: [
                makeTool(1, { status: 'failed', startSeq: 1 }),
                makeTool(2, { status: 'completed', startSeq: 2 })
              ]
            }}
          />
        )
      })
      wb = host.querySelector('.hb-chat-workblock')!
      expect(wb.classList.contains('hb-chat-workblock--failed')).toBe(false)
      expect(wb.querySelector('.hb-chat-workblock__status .hb-chat-tool__glyph--ok')).not.toBeNull()
      expect(wb.querySelector('.hb-chat-workblock__failures')).not.toBeNull()

      // Case 3: Last tool step failed (even if followed by a thinking step) -> header IS marked failed with red cross
      act(() => {
        root.render(
          <TurnView
            active={false}
            turn={{
              turnId: 'wb-last-fail',
              startedAtMs: 1000,
              finishedAtMs: 4000,
              status: 'failed',
              errorMessage: 'Build failed',
              messages: [
                {
                  messageId: 'th-after',
                  role: 'thinking',
                  text: '构建报错中断',
                  startedAtMs: 2500,
                  updatedAtMs: 2800,
                  startSeq: 3
                }
              ],
              tools: [
                makeTool(1, { status: 'completed', startSeq: 1 }),
                makeTool(2, { status: 'failed', startSeq: 2 })
              ]
            }}
          />
        )
      })
      wb = host.querySelector('.hb-chat-workblock')!
      expect(wb.classList.contains('hb-chat-workblock--failed')).toBe(true)
      expect(
        wb.querySelector('.hb-chat-workblock__status .hb-chat-tool__glyph--failed')
      ).not.toBeNull()
      expect(wb.querySelector('.hb-chat-workblock__failures')).not.toBeNull()
    } finally {
      act(() => root.unmount())
    }
  })
})

it('keeps concurrent child status visible during prose and retires unconfirmed live timers', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  vi.setSystemTime(10_000)
  setLocale('zh')
  const host = document.createElement('div')
  const root = createRoot(host)
  const turn: AgentTurnModel = {
    turnId: 't', startedAtMs: 1000, status: 'running', tools: [],
    messages: [{ messageId: 'm', role: 'assistant', text: '正文', startedAtMs: 9000, updatedAtMs: 9000 }],
    subagents: [
      { id: 'a', name: '审查', status: 'running', startedAtMs: 2000 },
      { id: 'b', status: 'failed', message: '构建失败', startedAtMs: 3000, finishedAtMs: 5000 }
    ]
  }
  try {
    act(() => root.render(<TurnView active turn={turn} />))
    const panel = host.querySelector('.hb-subagents')!
    expect(panel.querySelectorAll('.hb-subagents__row')).toHaveLength(2)
    expect(panel.textContent).toContain('构建失败')
    expect(panel.textContent).toContain('8s')
    act(() => vi.advanceTimersByTime(1000))
    expect(panel.textContent).toContain('9s')
    act(() => root.render(<TurnView active={false} turn={{ ...turn, status: 'completed' }} />))
    expect(panel.textContent).toContain('未知')
    expect(panel.textContent).not.toContain('运行中')
    expect(panel.textContent).toContain('2s')
  } finally {
    act(() => root.unmount())
    setLocale('en')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
