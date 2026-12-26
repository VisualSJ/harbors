// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentComposerCommand,
  AgentConfigOption,
  WorkspaceMentionEntry
} from '@harbor/contracts'
import type { AgentTurnModel } from '../../../../frontend/state-agents/index.js'
import {
  ComposerDock,
  type ComposerDockProps
} from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'
import {
  TOUCH_COMPOSER_MEDIA_QUERY,
  applyAutocompleteSelection,
  cycleNextPermissionMode,
  deriveGhostSuggestion,
  detectComposerTrigger,
  filterComposerCommands,
  isTouchComposerEnvironment,
  stepPromptHistory
} from '../../../../frontend/feature-agent-chat/internal/composer-ux.js'

const MODE_OPTIONS: readonly AgentConfigOption[] = [
  {
    id: 'mode',
    type: 'select',
    name: 'Mode',
    category: 'mode',
    currentValue: 'plan',
    options: [
      { value: 'plan', name: 'Plan' },
      { value: 'default', name: 'Request Review' },
      { value: 'accept-edits', name: 'Accept Edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'bypass', name: 'Turbo' }
    ]
  }
]

it('skips disabled modes and never guesses a new tier for an unknown current mode', () => {
  const mode = MODE_OPTIONS[0]!
  const options = mode.options.map(c => ({ ...c, disabled: c.value === 'default' }))
  expect(cycleNextPermissionMode([{ ...mode, options }])?.nextValue).toBe('accept-edits')
  expect(cycleNextPermissionMode([{ ...mode, options: options.slice(0, 2) }])).toBeNull()
  expect(cycleNextPermissionMode([{ ...mode, currentValue: 'unknown', options }])).toBeNull()
})

const SAMPLE_TURNS: readonly AgentTurnModel[] = [
  {
    turnId: 't-1',
    userPrompt: 'First question about architecture',
    messages: [{ messageId: 'm-1', role: 'assistant', text: 'Here is the overview.', updatedAtMs: 10 }],
    tools: [],
    status: 'completed',
    startedAtMs: 1,
    finishedAtMs: 10
  },
  {
    turnId: 't-2',
    userPrompt: 'Draft a step-by-step plan for T-012',
    messages: [{ messageId: 'm-2', role: 'assistant', text: '1. Add contracts\n2. Wire UI', updatedAtMs: 20 }],
    tools: [],
    status: 'completed',
    startedAtMs: 11,
    finishedAtMs: 20
  }
]

let root: Root
let hostEl: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  hostEl = document.body.appendChild(document.createElement('div'))
  root = createRoot(hostEl)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function keyDown(target: Element, init: KeyboardEventInit & { keyCode?: number }) {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  if (init.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
  }
  act(() => {
    target.dispatchEvent(ev)
  })
  return ev
}

function setInputValue(textarea: HTMLTextAreaElement, next: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  act(() => {
    setter?.call(textarea, next)
    textarea.selectionStart = next.length
    textarea.selectionEnd = next.length
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('T-012 Native Composer UX four-piece suite', () => {
  it('detects /, $, and @ triggers accurately without false-positives on paths or emails, and formats Codex $skills & prompt templates', () => {
    expect(detectComposerTrigger('/comp', 5, { allowDollar: false })).toEqual({
      mode: 'command',
      trigger: '/',
      query: 'comp',
      replaceStart: 0,
      replaceEnd: 5
    })
    // $ only triggers when allowDollar is enabled (Codex)
    expect(detectComposerTrigger('run $rust', 9, { allowDollar: false })).toBeNull()
    expect(detectComposerTrigger('run $rust', 9, { allowDollar: true })).toEqual({
      mode: 'command',
      trigger: '$',
      query: 'rust',
      replaceStart: 4,
      replaceEnd: 9
    })
    // Mid-word slashes and emails do not trigger
    expect(detectComposerTrigger('open src/index.ts', 17, { allowDollar: true })).toBeNull()
    expect(detectComposerTrigger('mail dev@example.com', 20, { allowDollar: true })).toBeNull()
    expect(detectComposerTrigger('inspect @frontend/Composer', 26, { allowDollar: false })).toEqual({
      mode: 'mention',
      trigger: '@',
      query: 'frontend/Composer',
      replaceStart: 8,
      replaceEnd: 26
    })

    const codexItems = filterComposerCommands(
      [
        { name: 'rust-check', trigger: '$', kind: 'skill', description: 'Run clippy' },
        {
          name: 'pr-summary',
          trigger: '/',
          kind: 'prompt',
          description: 'Summarize PR',
          template: 'Summarize changes and verification gates.'
        },
        { name: 'exit', trigger: '/', kind: 'command' }
      ],
      '',
      'codex'
    )
    expect(codexItems.map((i) => i.primaryLabel)).toEqual(['/pr-summary', '$rust-check'])

    // Typing /rust in Codex still inserts native $rust-check!
    const slashTrigger = detectComposerTrigger('/rust', 5, { allowDollar: true })!
    const skillItem = codexItems.find((i) => i.primaryLabel === '$rust-check')!
    expect(applyAutocompleteSelection('/rust', slashTrigger, skillItem, 'codex')).toEqual({
      nextDraft: '$rust-check ',
      nextCursor: 12
    })

    // Selecting a Codex prompt template expands the template body directly as editable draft
    const promptTrigger = detectComposerTrigger('/pr', 3, { allowDollar: true })!
    const promptItem = codexItems.find((i) => i.primaryLabel === '/pr-summary')!
    expect(applyAutocompleteSelection('/pr', promptTrigger, promptItem, 'codex')).toEqual({
      nextDraft: 'Summarize changes and verification gates.',
      nextCursor: 41
    })
  })

  it('derives zero-token ghost suggestions for plan completion, failed turns, blank chats, and native overrides', () => {
    const t = ((k: string) => k) as Parameters<typeof deriveGhostSuggestion>[1]
    const base = {
      canSend: true,
      running: false,
      isExited: false,
      draft: '',
      autocompleteOpen: false,
      isComposing: false,
      isPureBotChat: false,
      agentKind: 'claude',
      configOptions: MODE_OPTIONS,
      turns: SAMPLE_TURNS,
      dismissedStateKey: null
    }

    // Plan mode completed turn -> implement plan suggestion
    const planGhost = deriveGhostSuggestion(base, t)
    expect(planGhost?.text).toBe('chat.ghostImplementPlan')

    // Dismissed for current stateKey -> stays hidden until state changes
    expect(deriveGhostSuggestion({ ...base, dismissedStateKey: planGhost!.stateKey }, t)).toBeNull()

    // Failed turn -> diagnose & fix suggestion
    const failedTurn: AgentTurnModel = {
      ...SAMPLE_TURNS[1]!,
      turnId: 't-fail',
      status: 'failed',
      errorMessage: 'Build failed'
    }
    expect(deriveGhostSuggestion({ ...base, turns: [failedTurn] }, t)?.text).toBe('chat.ghostFixFailed')

    // Blank project vs pure Bot chat
    expect(deriveGhostSuggestion({ ...base, turns: [], isPureBotChat: false }, t)?.text).toBe(
      'chat.ghostStarterProject'
    )
    expect(deriveGhostSuggestion({ ...base, turns: [], isPureBotChat: true }, t)?.text).toBe(
      'chat.ghostStarterBot'
    )

    // Native protocol suggestedPrompt takes highest priority
    expect(
      deriveGhostSuggestion({ ...base, nativeSuggestedPrompt: 'Run e2e suite next' }, t)?.text
    ).toBe('Run e2e suite next')
  })

  it('supports interactive Tab / ArrowRight / touch ghost adoption, Shift+Tab mode cycling, ↑/↓ history with draft stash, Esc 3-layer priority, and IME guard', () => {
    const onSubmit = vi.fn()
    const onStop = vi.fn()
    const onConfigChange = vi.fn()
    const commands: readonly AgentComposerCommand[] = [
      { name: 'compact', trigger: '/', kind: 'command', description: 'Compact context' },
      { name: 'review', trigger: '/', kind: 'command', description: 'Review diff' }
    ]
    const files: readonly WorkspaceMentionEntry[] = [
      { path: 'frontend/ComposerDock.tsx', kind: 'file' }
    ]

    let externalSetRunning!: (v: boolean) => void
    let currentDraft = ''

    function Harness() {
      const [draft, setDraft] = useState('')
      const [running, setRunning] = useState(false)
      const [modeVal, setModeVal] = useState('plan')
      externalSetRunning = setRunning
      currentDraft = draft

      const props: ComposerDockProps = {
        visible: true,
        focused: true,
        draft,
        running,
        agentKind: 'claude',
        placeholder: 'Ask agent...',
        busy: false,
        canSend: !running,
        canInterrupt: running,
        canConfigure: true,
        canApprove: true,
        isExited: false,
        updatingConfig: false,
        configOptions: [
          {
            ...MODE_OPTIONS[0]!,
            currentValue: modeVal
          }
        ],
        turns: SAMPLE_TURNS,
        availableCommands: commands,
        fileMentions: files,
        agentModeLabel: 'claude',
        pendingApprovals: [],
        sessionError: null,
        outcomeUnknown: false,
        statusErrorReason: null,
        inlineConfig: true,
        onDraftChange: setDraft,
        onSubmit,
        onStop,
        onApprove: () => {},
        onConfigChange: (id, val) => {
          onConfigChange(id, val)
          if (id === 'mode') setModeVal(val)
        },
        onDismissError: () => {}
      }
      return <ComposerDock {...props} />
    }

    act(() => {
      root.render(<Harness />)
    })

    const textarea = hostEl.querySelector<HTMLTextAreaElement>('textarea.hb-chat__textarea')!
    expect(textarea).toBeTruthy()

    // 1. Ghost suggestion is rendered in idle Plan state; IME composing ignores Tab/Enter/Esc!
    expect(hostEl.querySelector('.hb-chat__ghost-text')?.textContent).toBe(
      'Proceed with implementing the plan above'
    )
    keyDown(textarea, { key: 'Tab', isComposing: true })
    keyDown(textarea, { key: 'Tab', keyCode: 229 })
    expect(currentDraft).toBe('')
    expect(onSubmit).not.toHaveBeenCalled()

    // 2. Tab adopts ghost text into editable draft WITHOUT auto-submitting!
    keyDown(textarea, { key: 'Tab' })
    expect(currentDraft).toBe('Proceed with implementing the plan above')
    expect(onSubmit).not.toHaveBeenCalled()

    // Clear draft, verify touch/click button on .hb-chat__ghost-accept also adopts into draft!
    setInputValue(textarea, '')
    const ghostBtn = hostEl.querySelector<HTMLElementTagNameMap['v-button']>('v-button.hb-chat__ghost-accept')!
    expect(ghostBtn).toBeTruthy()
    expect(ghostBtn.tabIndex).toBe(-1)
    act(() => {
      expect(ghostBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))).toBe(false)
    })
    expect(currentDraft).toBe('')
    act(() => {
      ghostBtn.click()
    })
    expect(currentDraft).toBe('Proceed with implementing the plan above')
    expect(onSubmit).not.toHaveBeenCalled()

    // 3. Shift + Tab cycles permission modes in order (plan -> default -> accept-edits -> auto -> bypass -> plan)
    expect(cycleNextPermissionMode(MODE_OPTIONS)).toEqual({
      configId: 'mode',
      nextValue: 'default'
    })
    keyDown(textarea, { key: 'Tab', shiftKey: true })
    expect(onConfigChange).toHaveBeenLastCalledWith('mode', 'default')
    keyDown(textarea, { key: 'Tab', shiftKey: true })
    expect(onConfigChange).toHaveBeenLastCalledWith('mode', 'accept-edits')

    // 4. ↑ / ↓ recalls sent prompt history while stashing unsent draft and restoring it at bottom
    setInputValue(textarea, 'my unsent WIP draft')
    textarea.selectionStart = 0
    textarea.selectionEnd = 0
    keyDown(textarea, { key: 'ArrowUp' })
    expect(currentDraft).toBe('Draft a step-by-step plan for T-012')
    keyDown(textarea, { key: 'ArrowUp' })
    expect(currentDraft).toBe('First question about architecture')
    keyDown(textarea, { key: 'ArrowDown' })
    expect(currentDraft).toBe('Draft a step-by-step plan for T-012')
    keyDown(textarea, { key: 'ArrowDown' })
    expect(currentDraft).toBe('my unsent WIP draft')

    // Multiline middle-line cursor movement is not hijacked by history
    const multi = stepPromptHistory({
      direction: 'up',
      history: ['old'],
      state: { index: null, stashedDraft: '' },
      draft: 'line 1\nline 2',
      selectionStart: 9,
      selectionEnd: 9
    })
    expect(multi.handled).toBe(false)

    // 5. / autocomplete opens, Enter confirms /compact without submitting turn, and @ inserts @file
    setInputValue(textarea, '/co')
    expect(hostEl.querySelector('.hb-chat__autocomplete')).toBeTruthy()
    keyDown(textarea, { key: 'Enter' })
    expect(currentDraft).toBe('/compact ')
    expect(onSubmit).not.toHaveBeenCalled()

    setInputValue(textarea, 'check @Comp')
    expect(hostEl.querySelector('.hb-chat__autocomplete-label')?.textContent).toBe(
      '@frontend/ComposerDock.tsx'
    )
    keyDown(textarea, { key: 'Tab' })
    expect(currentDraft).toBe('check @frontend/ComposerDock.tsx ')

    // 6. Esc 3-layer strict consumption:
    // Switch back to 'plan' mode so ghost text is eligible when draft is empty
    act(() => {
      onConfigChange('mode', 'plan')
    })
    // Put mode back to 'plan' via Shift+Tab cycle (plan -> default -> accept-edits -> auto -> plan; skips bypass)
    act(() => {
      onConfigChange('mode', 'accept-edits')
    })
    keyDown(textarea, { key: 'Tab', shiftKey: true }) // auto
    keyDown(textarea, { key: 'Tab', shiftKey: true }) // bypass
    keyDown(textarea, { key: 'Tab', shiftKey: true }) // plan

    setInputValue(textarea, '/rev')
    expect(hostEl.querySelector('.hb-chat__autocomplete')).toBeTruthy()
    // Layer 1: Esc closes ONLY autocomplete menu
    keyDown(textarea, { key: 'Escape' })
    expect(hostEl.querySelector('.hb-chat__autocomplete')).toBeNull()
    expect(onStop).not.toHaveBeenCalled()

    // Layer 2: Empty input shows ghost text -> Esc dismisses ONLY ghost text (and does not flicker back)
    setInputValue(textarea, '')
    expect(hostEl.querySelector('.hb-chat__ghost-text')).toBeTruthy()
    keyDown(textarea, { key: 'Escape' })
    expect(hostEl.querySelector('.hb-chat__ghost-text')).toBeNull()

    // Layer 3: When turn is running, Esc interrupts turn while preserving draft untouched!
    setInputValue(textarea, 'keep this draft safe')
    act(() => {
      externalSetRunning(true)
    })
    keyDown(textarea, { key: 'Escape' })
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(currentDraft).toBe('keep this draft safe')
  })

  it('switches enterKeyHint to "enter" and lets plain Enter insert newline in touch mode while preserving autocomplete Enter, Cmd/Ctrl+Enter, and send button', () => {
    expect(isTouchComposerEnvironment(null)).toBe(false)
    expect(isTouchComposerEnvironment({})).toBe(false)
    expect(
      isTouchComposerEnvironment({
        matchMedia: (q) => ({ matches: q === TOUCH_COMPOSER_MEDIA_QUERY })
      })
    ).toBe(true)

    let matches = false
    const listeners = new Set<() => void>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      media: query,
      get matches() {
        return query === TOUCH_COMPOSER_MEDIA_QUERY ? matches : false
      },
      addEventListener: (_type: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: () => void) => listeners.delete(fn)
    }))

    const onSubmit = vi.fn()
    const commands: readonly AgentComposerCommand[] = [
      { name: 'compact', trigger: '/', kind: 'command', description: 'Compact context' }
    ]

    function TouchHarness() {
      const [draft, setDraft] = useState('line 1')
      return (
        <ComposerDock
          visible
          focused
          draft={draft}
          placeholder="Ask..."
          busy={false}
          canSend
          canInterrupt={false}
          canConfigure
          canApprove
          isExited={false}
          updatingConfig={false}
          configOptions={MODE_OPTIONS}
          availableCommands={commands}
          agentModeLabel="claude"
          pendingApprovals={[]}
          sessionError={null}
          outcomeUnknown={false}
          statusErrorReason={null}
          onDraftChange={setDraft}
          onSubmit={onSubmit}
          onStop={() => {}}
          onApprove={() => {}}
          onConfigChange={() => {}}
          onDismissError={() => {}}
        />
      )
    }

    act(() => {
      root.render(<TouchHarness />)
    })

    const textarea = hostEl.querySelector<HTMLTextAreaElement>('textarea.hb-chat__textarea')!
    expect(textarea.getAttribute('enterkeyhint')).toBe('send')

    // Desktop mode: plain Enter submits
    const desktopEnter = keyDown(textarea, { key: 'Enter' })
    expect(desktopEnter.defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Dynamically switch media query to touch mode (mobile / coarse pointer)
    onSubmit.mockClear()
    act(() => {
      matches = true
      for (const fn of listeners) fn()
    })
    expect(textarea.getAttribute('enterkeyhint')).toBe('enter')

    // Touch mode: plain Enter does NOT preventDefault or submit (lets soft keyboard insert \n)
    const touchPlainEnter = keyDown(textarea, { key: 'Enter' })
    expect(touchPlainEnter.defaultPrevented).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()

    // Touch mode: / autocomplete menu Enter STILL completes command normally!
    setInputValue(textarea, '/co')
    expect(hostEl.querySelector('.hb-chat__autocomplete')).toBeTruthy()
    const autocompleteEnter = keyDown(textarea, { key: 'Enter' })
    expect(autocompleteEnter.defaultPrevented).toBe(true)
    expect(textarea.value).toBe('/compact ')
    expect(onSubmit).not.toHaveBeenCalled()

    // Touch mode: external physical keyboard Cmd+Enter / Ctrl+Enter submits!
    setInputValue(textarea, 'multi\nline message')
    const cmdEnter = keyDown(textarea, { key: 'Enter', metaKey: true })
    expect(cmdEnter.defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenLastCalledWith('multi\nline message', [], false)

    // Touch mode: clicking the right Send button submits normally
    const sendBtn = hostEl.querySelector<HTMLButtonElement>('.hb-chat__primary-btn--send')!
    act(() => {
      sendBtn.click()
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })
})
