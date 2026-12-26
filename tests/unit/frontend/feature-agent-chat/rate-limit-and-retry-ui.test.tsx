// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../../../frontend/design-system/index.js'
import { ComposerDock, type ComposerDockProps } from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'
import {
  hasTurnSubstantiveProgress,
  resolveFallbackStatusErrorReason
} from '../../../../frontend/feature-agent-chat/internal/chat-helpers.js'
import type { AgentTurnModel } from '../../../../frontend/state-agents/index.js'

function makeComposerProps(overrides: Partial<ComposerDockProps> = {}): ComposerDockProps {
  return {
    visible: true,
    focused: true,
    draft: '',
    placeholder: 'Ask agent...',
    busy: false,
    canSend: true,
    canInterrupt: false,
    canConfigure: true,
    canApprove: true,
    isExited: false,
    updatingConfig: false,
    configOptions: [],
    agentModeLabel: 'structured',
    pendingApprovals: [],
    sessionError: null,
    outcomeUnknown: false,
    statusErrorReason: null,
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    onApprove: vi.fn(),
    onConfigChange: vi.fn(),
    onDismissError: vi.fn(),
    ...overrides
  }
}

describe('Frontend 429 retry countdown, deduplicated error banner & failed turn quick actions', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    setLocale('en')
  })

  it('renders live per-second retry countdown in both Chinese and English and hides it once cleared', () => {
    vi.useFakeTimers()
    const baseNow = 1_700_000_000_000
    vi.setSystemTime(baseNow)

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      setLocale('zh')
      const retryingTurn: AgentTurnModel = {
        turnId: 'turn-429',
        userPrompt: '重构模块',
        messages: [],
        tools: [],
        status: 'running',
        retry: {
          turnId: 'turn-429',
          attempt: 1,
          maxAttempts: 4,
          delayMs: 5_000,
          retryAtMs: baseNow + 5_000,
          reason: '429 Too Many Requests'
        },
        startedAtMs: baseNow
      }

      act(() => {
        root.render(<TurnView active={true} turn={retryingTurn} />)
      })
      expect(host.textContent).toContain('遇到限流 (429)，5 秒后自动重试 (1/4)…')
      // Generic thinking spinner should not stack alongside retry banner
      expect(host.querySelector('.hb-chat__working')).toBeNull()

      act(() => {
        vi.advanceTimersByTime(2_000)
      })
      expect(host.textContent).toContain('遇到限流 (429)，3 秒后自动重试 (1/4)…')

      // Switch locale to English
      act(() => {
        setLocale('en')
        root.render(<TurnView active={true} turn={retryingTurn} />)
      })
      expect(host.textContent).toContain('Rate limited (429), retrying in 3s (1/4)…')

      // Countdown reaches 0 -> shows "retrying now"
      act(() => {
        vi.advanceTimersByTime(3_000)
      })
      expect(host.textContent).toContain('Rate limited (429), retrying now (1/4)…')

      // Once retry clears (next hop starts streaming), countdown disappears immediately
      act(() => {
        root.render(
          <TurnView
            active={true}
            turn={{
              ...retryingTurn,
              retry: undefined,
              messages: [{ messageId: 'm1', role: 'assistant', text: 'Resumed!', updatedAtMs: baseNow + 5500 }]
            }}
          />
        )
      })
      expect(host.querySelector('.hb-chat__retry-status')).toBeNull()
      expect(host.textContent).toContain('Resumed!')
    } finally {
      act(() => root.unmount())
    }
  })

  it('shows [Retry] when a failed turn had zero substantive progress and [Continue] when partial progress exists', () => {
    setLocale('zh')
    const onRetryZero = vi.fn()
    const onContinuePartial = vi.fn()

    const zeroProgressTurn: AgentTurnModel = {
      turnId: 'turn-fail-0',
      userPrompt: '分析代码',
      messages: [{ messageId: 'th', role: 'thinking', text: 'Thinking only', updatedAtMs: 1100 }],
      tools: [],
      status: 'failed',
      errorMessage: '429 Too Many Requests',
      startedAtMs: 1000,
      finishedAtMs: 1200
    }
    expect(hasTurnSubstantiveProgress(zeroProgressTurn)).toBe(false)

    const partialProgressTurn: AgentTurnModel = {
      turnId: 'turn-fail-1',
      userPrompt: '修改文件',
      messages: [],
      tools: [
        {
          toolCallId: 't1',
          toolName: 'read_file',
          input: {},
          status: 'completed',
          startedAtMs: 1050,
          finishedAtMs: 1100
        }
      ],
      status: 'failed',
      errorMessage: '529 Overloaded',
      startedAtMs: 1000,
      finishedAtMs: 1300
    }
    expect(hasTurnSubstantiveProgress(partialProgressTurn)).toBe(true)

    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      act(() => {
        root.render(<TurnView active={false} turn={zeroProgressTurn} onRetryFailed={onRetryZero} />)
      })
      const buttons0 = [...host.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')]
      const retryBtn = buttons0.find((b) => b.textContent?.trim() === '重试')
      expect(retryBtn).toBeDefined()
      act(() => {
        retryBtn!.click()
      })
      expect(onRetryZero).toHaveBeenCalledOnce()

      act(() => {
        root.render(
          <TurnView active={false} turn={partialProgressTurn} onRetryFailed={onContinuePartial} />
        )
      })
      const buttons1 = [...host.querySelectorAll<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')]
      const continueBtn = buttons1.find((b) => b.textContent?.trim() === '继续生成')
      expect(continueBtn).toBeDefined()
      act(() => {
        continueBtn!.click()
      })
      expect(onContinuePartial).toHaveBeenCalledOnce()
    } finally {
      act(() => root.unmount())
    }
  })

  it('deduplicates bottom ComposerDock statusErrorReason banner when latest failed TurnView already shows the same error', () => {
    const turns = [
      {
        status: 'failed',
        errorMessage: 'insufficient_quota: billing limit reached (quota resets at 2026-12-25T00:00:00.000Z)'
      }
    ]
    // Exact or substring match -> suppressed (null) so ComposerDock doesn't duplicate TurnView's red box
    expect(
      resolveFallbackStatusErrorReason(
        'error',
        'insufficient_quota: billing limit reached',
        turns
      )
    ).toBeNull()

    const dedupedComposerHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeComposerProps({
          statusErrorReason: resolveFallbackStatusErrorReason(
            'error',
            'insufficient_quota: billing limit reached',
            turns
          )
        })}
      />
    )
    expect(dedupedComposerHtml).not.toContain('insufficient_quota')

    // Session-level error with no failed turn displaying it -> preserved as fallback banner!
    const fallbackReason = resolveFallbackStatusErrorReason(
      'error',
      'Safety mode verification failed',
      []
    )
    expect(fallbackReason).toBe('Safety mode verification failed')
    const fallbackComposerHtml = renderToStaticMarkup(
      <ComposerDock {...makeComposerProps({ statusErrorReason: fallbackReason })} />
    )
    expect(fallbackComposerHtml).toContain('Safety mode verification failed')
  })
})
