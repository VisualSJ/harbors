// @vitest-environment happy-dom
import type { AgentConfigOption } from '@harbor/contracts'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ComposerDock, type ComposerDockProps } from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'

const MODE_OPTIONS: readonly AgentConfigOption[] = [
  {
    id: 'mode',
    type: 'select',
    name: 'Mode',
    category: 'mode',
    currentValue: 'auto',
    options: [
      { value: 'plan', name: 'Plan' },
      { value: 'auto', name: 'Auto' }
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
    configOptions: MODE_OPTIONS,
    agentModeLabel: 'structured',
    inlineConfig: true,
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

let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  root = createRoot(document.body.appendChild(document.createElement('div')))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('preserves the same ordered toolbar controls across focus, typing and clearing', () => {
  const props = makeProps()
  act(() => root.render(<ComposerDock {...props} />))
  const controls = () => Array.from(document.querySelectorAll('.hb-chat__composer-footer v-select, .hb-chat__composer-footer .hb-chat__primary-btn'))
  const initial = controls()
  expect(initial).toHaveLength(2)
  act(() => document.querySelector('textarea')!.focus())
  for (const draft of ['', 'hello', '']) {
    act(() => root.render(<ComposerDock {...props} draft={draft} />))
    expect(controls()).toHaveLength(initial.length)
    initial.forEach((node, index) => expect(controls()[index]).toBe(node))
  }
})

it('expands compact composer on focus, keeps open while Select menu is open on blur, and collapses on Escape or close', async () => {
  act(() =>
    root.render(
      <>
        <ComposerDock {...makeProps()} />
      </>
    )
  )

  const card = document.querySelector('.hb-chat__composer-card')!
  const footer = document.querySelector('.hb-chat__composer-footer')!
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea.hb-chat__textarea')!

  expect(card.className).toContain('hb-chat__composer-card--compact')
  expect(footer.getAttribute('aria-hidden')).toBeNull()

  // Focus expands to two rows
  act(() => {
    textarea.focus()
    textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }))
  })
  expect(card.className).toContain('hb-chat__composer-card--expanded')
  expect(document.querySelector('.hb-chat__composer-footer')).toBe(footer)

  // First Escape dismisses ghost suggestion (if visible); next Escape collapses empty non-running composer
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  if (document.querySelector('.hb-chat__ghost-layer')) {
    throw new Error('Expected ghost suggestion layer to dismiss on first Escape')
  }
  if (card.className.includes('hb-chat__composer-card--expanded')) {
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
  }
  expect(card.className).toContain('hb-chat__composer-card--compact')

  // Click empty card expands & open Select locks expansion across blur
  act(() => {
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  expect(card.className).toContain('hb-chat__composer-card--expanded')

  const modeTrigger = document.querySelector<HTMLButtonElement>('.hb-select')!
  const trigger = modeTrigger.shadowRoot!.querySelector<HTMLElement>('[part=trigger]')!
  act(() => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    trigger.click()
  })
  expect(modeTrigger.hasAttribute('open')).toBe(true)

  act(() => {
    textarea.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: document.body }))
  })
  expect(card.className).toContain('hb-chat__composer-card--expanded')

  // Close Select via Escape: v-select returns focus to trigger inside card (stays expanded),
  // then moving focus outside the card collapses composer back to compact.
  const outsideBtn = document.body.appendChild(document.createElement('button'))
  act(() => {
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }))
  })
  await act(async () => {
    await Promise.resolve()
  })
  expect(modeTrigger.hasAttribute('open')).toBe(false)
  act(() => {
    outsideBtn.focus()
    modeTrigger.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: outsideBtn }))
  })
  expect(card.className).toContain('hb-chat__composer-card--compact')
  outsideBtn.remove()
})

it('stays expanded when quotes are attached even without focus', () => {
  act(() =>
    root.render(
      <>
        <ComposerDock
          {...makeProps({
            quotes: [{ id: 'q_1', text: 'Quoted snippet', source: 'assistant' }]
          })}
        />
      </>
    )
  )
  expect(document.querySelector('.hb-chat__composer-card')?.className).toContain(
    'hb-chat__composer-card--expanded'
  )
})

it('keeps the model inline and moves other controls into settings as the footer narrows', () => {
  let measure = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: () => void) {}
    observe(target: HTMLElement) {
      if (target.classList.contains('hb-chat__composer-footer-left')) measure = this.callback
    }
    disconnect() {}
  })
  const props = makeProps({
    draft: 'draft',
    configOptions: [
      { id: 'model', type: 'select', category: 'model', name: 'Model', currentValue: 'm', options: [{ value: 'm', name: 'Model' }] },
      { ...MODE_OPTIONS[0]!, currentValue: 'bypass' }
    ]
  })
  act(() => root.render(<ComposerDock {...props} />))
  const footer = document.querySelector('.hb-chat__composer-footer-left')!
  const ruler = footer.querySelector('.hb-chat__config-measure')!
  Object.defineProperty(ruler, 'scrollWidth', { value: 330 })
  Object.defineProperty(ruler.firstElementChild!, 'getBoundingClientRect', { value: () => ({ width: 190 }) })
  let width = 200
  Object.defineProperty(footer, 'clientWidth', { get: () => width })
  act(() => measure())
  expect(footer.querySelector('.hb-chat__config-select--model')).not.toBeNull()
  expect(footer.querySelector('.hb-chat__config-select--compact')).toBeNull()
  expect(footer.querySelector('.hb-chat__config-trigger-wrap [data-warning]')).not.toBeNull()
  width = 290
  act(() => measure())
  expect(footer.querySelectorAll('[data-icons-only] v-select')).toHaveLength(2)
  expect(footer.querySelector('[data-tone="warning"]')).not.toBeNull()
  expect(footer.querySelector('.hb-chat__config-trigger-wrap')).toBeNull()
  width = 800
  act(() => measure())
  expect(footer.querySelector('[data-icons-only]')).toBeNull()
  expect(footer.querySelectorAll('v-select')).toHaveLength(2)
  expect(footer.querySelector('.hb-chat__config-trigger-wrap')).toBeNull()
})

it('keeps the queue still on the first press and offers one primary action per draft state', () => {
  const update = vi.fn()
  const props = makeProps({
    running: true, enqueue: true, canSend: false, canInterrupt: true,
    queue: {
      queue: { version: 1, turn: 1, items: [{ id: 'q', content: 'queued', attachments: [] }] },
      update, applySnapshot: vi.fn(), busy: false, error: '', dismiss: vi.fn()
    }
  })
  act(() => root.render(<ComposerDock {...props} />))
  act(() => document.querySelector('textarea')!.focus())
  const insert = document.querySelector<HTMLElement>('.hb-queue-line .hb-queue-text + v-button')!
  const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  act(() => { insert.dispatchEvent(press) })
  expect(press.defaultPrevented).toBe(true)
  expect(document.querySelector('.hb-chat__composer-card--expanded')).not.toBeNull()
  act(() => insert.click())
  expect(update).toHaveBeenCalledExactlyOnceWith('insert', { id: 'q' })
  expect(document.querySelector('.hb-chat__primary-btn--stop')).not.toBeNull()
  act(() => root.render(<ComposerDock {...props} draft="next" />))
  expect(document.querySelectorAll('.hb-chat__primary-btn')).toHaveLength(1)
  expect(document.querySelector('.hb-chat__composer-actions v-popup')).toBeNull()
  act(() => {
    document.querySelector('textarea')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })
    )
  })
  expect(props.onSubmit).toHaveBeenCalledExactlyOnceWith('next', [], false)
  act(() => document.querySelector<HTMLElement>('.hb-chat__primary-btn--send')!.click())
  expect(props.onSubmit).toHaveBeenNthCalledWith(2, 'next', [], false)
  expect(props.onStop).not.toHaveBeenCalled()
})

it('reveals a long paste at the end without pulling a mid-draft edit to the bottom', () => {
  function edit(value: string, caret: number) {
    const field = document.querySelector('textarea')!
    act(() => {
      field.focus()
      field.value = value
      field.setSelectionRange(caret, caret)
      root.render(<ComposerDock {...makeProps({ draft: value })} />)
    })
  }
  act(() => root.render(<ComposerDock {...makeProps()} />))
  const field = document.querySelector('textarea')!
  Object.defineProperty(field, 'scrollHeight', { value: 420 })
  const draft = 'line\n'.repeat(20)
  edit(draft, draft.length)
  expect(field.scrollTop).toBe(420)
  field.scrollTop = 30
  edit('a' + draft, 1)
  expect(field.scrollTop).toBe(30)
})

it('scrolls the completion list in both directions as keyboard selection moves', () => {
  act(() => root.render(<ComposerDock {...makeProps({
    draft: '/',
    availableCommands: ['compact', 'review'].map(name => ({ name, trigger: '/', kind: 'command', description: name }))
  })} />))
  const menu = document.querySelector<HTMLElement>('.hb-chat__autocomplete')!
  menu.getBoundingClientRect = () => new DOMRect(0, 0, 200, 32)
  Array.from(menu.children).forEach((row, i) => {
    row.getBoundingClientRect = () => new DOMRect(0, i * 32 - menu.scrollTop, 200, 32)
  })
  function press(key: string) {
    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
    })
  }
  press('ArrowDown')
  expect(menu.scrollTop).toBe(32)
  press('ArrowUp')
  expect(menu.scrollTop).toBe(0)
})
