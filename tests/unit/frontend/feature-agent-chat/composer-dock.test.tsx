import type { AgentConfigOption } from '@harbor/contracts'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  ComposerDock,
  shouldSubmitComposerKey,
  type ComposerDockProps
} from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'

const SAMPLE_CONFIG_OPTIONS: readonly AgentConfigOption[] = [
  {
    id: 'model',
    type: 'select',
    name: 'Model',
    category: 'model',
    currentValue: 'claude-sonnet-4',
    options: [
      { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      { value: 'claude-opus-4', name: 'Claude Opus 4' }
    ]
  },
  {
    id: 'thought_level',
    type: 'select',
    name: 'Thinking',
    category: 'thought_level',
    currentValue: 'medium',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' }
    ]
  }
]

function makeProps(overrides: Partial<ComposerDockProps> = {}): ComposerDockProps {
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
    configOptions: SAMPLE_CONFIG_OPTIONS,
    agentModeLabel: 'structured',
    workspaceName: 'harbors',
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

describe('ComposerDock unified pill layout & keyboard handling', () => {
  it('renders unified pill composer with config popover trigger, single-row textarea, primary button, and no inline composer-meta', () => {
    const html = renderToStaticMarkup(<ComposerDock {...makeProps()} />)

    expect(html).toContain('hb-chat__composer-card')
    expect(html).toContain('hb-chat__config-btn')
    expect(html).toContain('<textarea rows="1"')
    expect(html).toContain('class="hb-chat__textarea"')
    expect(html).toContain('hb-chat__primary-btn hb-chat__primary-btn--send')

    // Redundant wide-screen inline meta toolbar & mobile-only wrapper must be gone
    expect(html).not.toContain('hb-chat__composer-meta')
    expect(html).not.toContain('hb-chat__mobile-config')
  })

  it('hides the config button when there are no options, reset handler, mode label, or workspace name', () => {
    const emptyHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          configOptions: [],
          agentModeLabel: '',
          workspaceName: undefined,
          onResetConfig: undefined
        })}
      />
    )
    expect(emptyHtml).not.toContain('hb-chat__config-btn')

    const infoOnlyHtml = renderToStaticMarkup(
      <ComposerDock
        {...makeProps({
          configOptions: [],
          agentModeLabel: 'pty',
          workspaceName: 'harbors'
        })}
      />
    )
    expect(infoOnlyHtml).toContain('hb-chat__config-btn')
  })

  it('renders stop button when interrupting an active non-sendable turn', () => {
    const html = renderToStaticMarkup(
      <ComposerDock {...makeProps({ canSend: false, canInterrupt: true })} />
    )
    expect(html).toContain('hb-chat__primary-btn--stop')
    expect(html).not.toContain('hb-chat__primary-btn--send')
  })

  it('submits on plain Enter, allows newline on Shift+Enter, and ignores IME composition Enter', () => {
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false } })
    ).toBe(true)
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: true, nativeEvent: { isComposing: false } })
    ).toBe(false)
    expect(
      shouldSubmitComposerKey({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: true } })
    ).toBe(false)
    expect(
      shouldSubmitComposerKey({ key: 'a', shiftKey: false, nativeEvent: { isComposing: false } })
    ).toBe(false)
  })
})
