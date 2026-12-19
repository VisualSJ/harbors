// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionRecord } from '@harbor/contracts'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { ComposerDock } from '../../../../frontend/feature-agent-chat/internal/ComposerDock.js'
import { TurnView } from '../../../../frontend/feature-agent-chat/internal/TurnView.js'
import {
  buildSideContextSummary,
  createQuoteItem,
  extractSelectionQuote,
  formatPromptWithQuotes,
  parseSideChatCommand,
  parseUserPromptDisplay
} from '../../../../frontend/feature-agent-chat/internal/quote-helpers.js'
import { sessionsForPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { TooltipProvider } from '../../../../frontend/design-system/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = mount()
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  localStorage.clear()
  useAgentsStore.getState().reset()
  vi.unstubAllGlobals()
})

it('formats and parses multi-excerpt quotes with code fence language preservation and side context', () => {
  const formatted = formatPromptWithQuotes(
    'Please explain both snippets.',
    [
      { text: 'First prose excerpt.' },
      { text: 'const x = `hello`\n```nested```', lang: 'ts' }
    ],
    'User: How does WAL work?\nAssistant: SQLite WAL keeps readers non-blocking.'
  )

  expect(formatted).toContain('[Harbors Side Chat Context]')
  expect(formatted).toContain('> ````ts')
  expect(formatted).toContain('> const x = `hello`')
  expect(formatted).toContain('Please explain both snippets.')

  const parsed = parseUserPromptDisplay(formatted)
  expect(parsed.hasSideContext).toBe(true)
  expect(parsed.sideContextText).toContain('SQLite WAL')
  expect(parsed.quotes).toHaveLength(2)
  expect(parsed.quotes[0]).toEqual({ text: 'First prose excerpt.' })
  expect(parsed.quotes[1]).toEqual({
    text: 'const x = `hello`\n```nested```',
    lang: 'ts'
  })
  expect(parsed.body).toBe('Please explain both snippets.')
})

it('extracts code block language from DOM selections and ignores selections inside buttons/inputs', () => {
  const host = document.createElement('div')
  host.innerHTML = `
    <div class="hb-chat__prose">
      <div class="hb-md__codeblock" data-code-lang="typescript">
        <div class="hb-md__codeblock-header"><span class="hb-md__codeblock-lang">typescript</span></div>
        <pre class="hb-md__pre"><code id="code-target">export const ok = true</code></pre>
      </div>
    </div>
    <textarea id="input-target">ignored text</textarea>
  `
  document.body.appendChild(host)

  const codeNode = host.querySelector('#code-target')!.firstChild!
  const range = document.createRange()
  range.setStart(codeNode, 0)
  range.setEnd(codeNode, 15)
  const fakeSel = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
    toString: () => 'export const ok'
  } as unknown as Selection

  const quote = extractSelectionQuote(host, fakeSel)
  expect(quote).not.toBeNull()
  expect(quote?.lang).toBe('typescript')
  expect(quote?.text).toBe('export const ok')
  expect(quote?.source).toBe('assistant')

  const inputNode = host.querySelector('#input-target')!.firstChild!
  const inputRange = document.createRange()
  inputRange.setStart(inputNode, 0)
  inputRange.setEnd(inputNode, 7)
  const inputSel = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => inputRange,
    toString: () => 'ignored'
  } as unknown as Selection
  expect(extractSelectionQuote(host, inputSel)).toBeNull()
})

it('renders embedded quote cards and collapses side context inside TurnView', () => {
  const prompt = formatPromptWithQuotes(
    'Can we simplify this?',
    [{ text: 'function run() { return 1 }', lang: 'ts' }],
    'User: Main Q\nAssistant: Main A'
  )
  const onQuote = vi.fn()
  const onAskInSide = vi.fn()

  act(() =>
    root.render(
      <TooltipProvider>
        <TurnView
          active={false}
          turn={{
            turnId: 't-1',
            userPrompt: prompt,
            status: 'completed',
            startedAtMs: 1000,
            messages: [
              { messageId: 'm-1', role: 'assistant', text: 'Yes, inline it.', updatedAtMs: 1200 }
            ],
            tools: []
          }}
          onQuote={onQuote}
          onAskInSide={onAskInSide}
        />
      </TooltipProvider>
    )
  )

  expect(document.querySelector('.hb-chat__side-context-badge')).not.toBeNull()
  expect(document.body.textContent).not.toContain('[Harbors Side Chat Context]')
  const codeCard = document.querySelector('.hb-chat__quote-card-code code')
  expect(codeCard?.className).toContain('language-ts')
  expect(codeCard?.textContent).toBe('function run() { return 1 }')
  expect(document.querySelector('.hb-chat__user-body')?.textContent).toBe('Can we simplify this?')

  const sideBtn = document.querySelector<HTMLButtonElement>('.hb-chat__reply-meta button[aria-label*="Ask in side chat"], .hb-chat__reply-meta button[aria-label*="侧边问"]')!
  expect(sideBtn).not.toBeNull()
  act(() => sideBtn.click())
  expect(onAskInSide).toHaveBeenCalledWith(
    expect.objectContaining({ text: 'Yes, inline it.', source: 'assistant' })
  )
})

it('exposes /btw and /side in slash menu, renders multi-excerpt quote chips, and intercepts /btw while main chat is running', () => {
  expect(parseSideChatCommand('/btw what is WAL?')).toEqual({
    command: 'btw',
    question: 'what is WAL?'
  })
  expect(parseSideChatCommand('/side')).toEqual({ command: 'side', question: '' })
  expect(parseSideChatCommand('hello world')).toBeNull()

  const onSubmit = vi.fn()
  const onSideChatCommand = vi.fn()
  const onRemoveQuote = vi.fn()
  const q1 = createQuoteItem({ text: 'Excerpt A' })
  const q2 = createQuoteItem({ text: 'const b = 2', lang: 'ts' })

  const renderDock = (draft: string) =>
    act(() =>
      root.render(
        <TooltipProvider>
          <ComposerDock
            visible
            focused
            running
            enqueue
            draft={draft}
            placeholder="Message"
            busy={false}
            canSend={false}
            canInterrupt
            canConfigure
            canApprove
            isExited={false}
            updatingConfig={false}
            configOptions={[]}
            agentModeLabel="codex · Chat"
            pendingApprovals={[]}
            sessionError={null}
            outcomeUnknown={false}
            statusErrorReason={null}
            onDraftChange={() => {}}
            onSubmit={onSubmit}
            onStop={() => {}}
            onApprove={() => {}}
            onConfigChange={() => {}}
            onDismissError={() => {}}
            quotes={[q1, q2]}
            onRemoveQuote={onRemoveQuote}
            sideChatEnabled
            onSideChatCommand={onSideChatCommand}
          />
        </TooltipProvider>
      )
    )

  renderDock('/')
  const options = Array.from(document.querySelectorAll('[role="option"]')).map(
    (el) => el.textContent ?? ''
  )
  expect(options[0]).toContain('/btw')
  expect(options[1]).toContain('/side')
  expect(document.querySelectorAll('.hb-chat__quote-chip')).toHaveLength(2)

  // Submitting /btw while main chat is running intercepts and routes to side chat without touching main onSubmit
  renderDock('/btw check error handling')
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!
  act(() => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(onSideChatCommand).toHaveBeenCalledWith('btw', 'check error handling')
  expect(onSubmit).not.toHaveBeenCalled()
})

it('runs full side chat flow while main chat is busy, supports quote-to-main and promote, and hides side chats from picker', async () => {
  const mainSession: SessionRecord = {
    sessionId: 'sess-main',
    workspaceId: 'ws-1',
    cwd: '/repo/alpha',
    title: 'Main Feature Work',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'running',
    cols: 80,
    rows: 24,
    createdAtMs: 1000,
    updatedAtMs: 2000
  }
  const sideSession: SessionRecord = {
    sessionId: 'sess-side-1',
    workspaceId: 'ws-1',
    cwd: '/repo/alpha',
    title: 'Why WAL?',
    agentMode: 'structured',
    agentKind: 'codex',
    runtimeKind: 'structured',
    status: 'idle',
    sideOfSessionId: 'sess-main',
    launch: { safetyMode: 'plan' },
    cols: 80,
    rows: 24,
    createdAtMs: 2100,
    updatedAtMs: 2200
  }

  // Side chat is completely hidden from 2nd column SessionPicker
  const pickedBefore = sessionsForPicker([mainSession, sideSession], { workspaceId: 'ws-1' })
  expect(pickedBefore.chats.map((s) => s.sessionId)).toEqual(['sess-main'])
  expect(pickedBefore.workers).toHaveLength(0)

  // Once promoted (sideOfSessionId cleared), it appears normally in 2nd column
  const pickedAfter = sessionsForPicker(
    [mainSession, { ...sideSession, sideOfSessionId: null }],
    { workspaceId: 'ws-1' }
  )
  expect(pickedAfter.chats.map((s) => s.sessionId)).toContain('sess-side-1')

  const sendTurnSpy = vi.fn(async () => true)
  const retainHistorySpy = vi.fn(() => () => {})
  useAgentsStore.setState({
    sendTurn: sendTurnSpy,
    retainHistory: retainHistorySpy,
    bySession: {
      'sess-main': {
        sessionId: 'sess-main',
        workspaceId: 'ws-1',
        mode: 'structured',
        agentKind: 'codex',
        externalSessionId: null,
        resumable: true,
        status: 'running',
        lastSeq: 2,
        configOptions: [],
        availableCommands: [],
        turns: [
          {
            turnId: 'main-t1',
            userPrompt: 'Refactor storage layer',
            status: 'completed',
            startedAtMs: 1000,
            messages: [
              {
                messageId: 'main-m1',
                role: 'assistant',
                text: 'We use SQLite WAL for non-blocking reads.',
                updatedAtMs: 1500
              }
            ],
            tools: []
          }
        ],
        approvals: []
      },
      'sess-side-1': {
        sessionId: 'sess-side-1',
        workspaceId: 'ws-1',
        mode: 'structured',
        agentKind: 'codex',
        externalSessionId: null,
        resumable: true,
        status: 'idle',
        lastSeq: 1,
        configOptions: [],
        availableCommands: [],
        turns: [
          {
            turnId: 'side-t1',
            userPrompt: 'Why WAL?',
            status: 'completed',
            startedAtMs: 2100,
            messages: [
              {
                messageId: 'side-m1',
                role: 'assistant',
                text: 'WAL lets concurrent readers avoid writer locks.',
                updatedAtMs: 2150
              }
            ],
            tools: []
          }
        ],
        approvals: []
      }
    }
  })

  expect(buildSideContextSummary(useAgentsStore.getState().bySession['sess-main']!.turns)).toContain(
    'SQLite WAL'
  )

  const onCreateSideChat = vi.fn(async () => sideSession)
  const onPromoteSideChat = vi.fn(async () => {})

  act(() =>
    root.render(
      <TooltipProvider>
        <AgentChatPane
          sessionId="sess-main"
          record={mainSession}
          sessionTitle="Main Feature Work"
          sideSessions={[sideSession]}
          onCreateSideChat={onCreateSideChat}
          onPromoteSideChat={onPromoteSideChat}
        />
      </TooltipProvider>
    )
  )

  // Open side drawer from header button (badge shows count 1)
  const toggleBtn = document.querySelector<HTMLButtonElement>('.hb-chat__side-toggle')!
  expect(toggleBtn.textContent).toContain('1')
  act(() => toggleBtn.click())

  const drawer = document.querySelector('.hb-side-drawer')!
  expect(drawer).not.toBeNull()
  expect(drawer.textContent).toContain('WAL lets concurrent readers avoid writer locks.')

  // Click "Quote to main chat" inside side drawer -> adds quote chip to main composer
  const quoteToMainBtn = drawer.querySelector<HTMLButtonElement>(
    'button[aria-label*="Quote to main chat"], button[aria-label*="引用到主对话"]'
  )!
  expect(quoteToMainBtn).not.toBeNull()
  act(() => quoteToMainBtn.click())
  const mainChips = document.querySelectorAll('.hb-chat > .hb-chat__dock .hb-chat__quote-chip')
  expect(mainChips.length).toBe(1)
  expect(mainChips[0]?.textContent).toContain('WAL lets concurrent readers')

  // Click "Promote to session" -> invokes onPromoteSideChat and closes drawer
  const promoteBtn = drawer.querySelector<HTMLButtonElement>(
    'button[title*="Promote to session"], button[title*="转为独立会话"]'
  )!
  expect(promoteBtn).not.toBeNull()
  await act(async () => {
    promoteBtn.click()
  })
  expect(onPromoteSideChat).toHaveBeenCalledWith('sess-side-1')
  expect(document.querySelector('.hb-side-drawer')).toBeNull()
})
