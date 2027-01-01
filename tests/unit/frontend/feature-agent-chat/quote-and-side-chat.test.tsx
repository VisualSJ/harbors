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
  formatQuoteChipPreview,
  parseSideChatCommand,
  parseUserPromptDisplay
} from '../../../../frontend/feature-agent-chat/internal/quote-helpers.js'
import { sessionsForPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { workbenchPlugin } from '../../../../frontend/app-shell/internal/workbench-plugin.js'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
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

  expect(formatQuoteChipPreview({ text: '**可以支持。 ** Agent Plan `CLI` 说明' })).toBe(
    '可以支持。 Agent Plan CLI 说明'
  )
  expect(formatQuoteChipPreview({ text: 'const **raw** = `ok`', lang: 'ts' })).toBe(
    'const **raw** = `ok`'
  )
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
      <>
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
      </>
    )
  )

  expect(document.querySelector('.hb-chat__side-context-badge')).not.toBeNull()
  expect(document.body.textContent).not.toContain('[Harbors Side Chat Context]')
  const codeCard = document.querySelector('.hb-chat__quote-card-code code')
  expect(codeCard?.className).toContain('language-ts')
  expect(codeCard?.textContent).toBe('function run() { return 1 }')
  expect(document.querySelector('.hb-chat__user-body')?.textContent).toBe('Can we simplify this?')

  const sideBtn = document.querySelector<HTMLButtonElement>('.hb-chat__reply-meta :is(button, v-button)[aria-label*="Side Q&A"], .hb-chat__reply-meta :is(button, v-button)[aria-label*="旁路问"]')!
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
        <>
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
        </>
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
  const pickedBefore = sessionsForPicker([mainSession, sideSession], workbenchPlugin.feature, 'ws-1')
  expect(pickedBefore.chats.map((s) => s.sessionId)).toEqual(['sess-main'])
  expect(pickedBefore.workers).toHaveLength(0)

  // Once promoted (sideOfSessionId cleared), it appears normally in 2nd column
  const pickedAfter = sessionsForPicker(
    [mainSession, { ...sideSession, sideOfSessionId: null }],
    workbenchPlugin.feature, 'ws-1'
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
  const onDeleteSideChat = vi.fn(async () => {})

  // Main header has NO permanent side-chat icon button when there is no active side Q&A
  act(() =>
    root.render(
      <>
        <AgentChatPane
          sessionId="sess-main"
          record={mainSession}
          sessionTitle="Main Feature Work"
          sideSessions={[]}
          onCreateSideChat={onCreateSideChat}
          onPromoteSideChat={onPromoteSideChat}
          onDeleteSideChat={onDeleteSideChat}
        />
      </>
    )
  )
  expect(document.querySelector('.hb-chat__side-toggle')).toBeNull()

  // Once an active side Q&A exists, the text capsule appears in the header
  act(() =>
    root.render(
      <>
        <AgentChatPane
          sessionId="sess-main"
          record={mainSession}
          sessionTitle="Main Feature Work"
          sideSessions={[sideSession]}
          onCreateSideChat={onCreateSideChat}
          onPromoteSideChat={onPromoteSideChat}
          onDeleteSideChat={onDeleteSideChat}
        />
      </>
    )
  )

  const toggleBtn = document.querySelector<HTMLButtonElement>('.hb-chat__side-toggle')!
  expect(toggleBtn).not.toBeNull()
  expect(toggleBtn.textContent).toMatch(/Side Q&A|旁路问答/)
  act(() => toggleBtn.click())

  const sessions = useAgentsStore.getState().bySession
  act(() => useAgentsStore.setState({ bySession: {
    ...sessions, 'sess-side-1': { ...sessions['sess-side-1']!, status: 'running' }
  } }))
  for (const selector of ['.hb-side-drawer textarea', '.hb-chat > .hb-chat__dock textarea']) {
    const input = document.querySelector<HTMLTextAreaElement>(selector)!
    await act(async () => {
      input.focus()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(sendTurnSpy).not.toHaveBeenCalled()
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false')
    act(() => toggleBtn.click())
  }
  act(() => useAgentsStore.setState({ bySession: sessions }))

  const drawer = document.querySelector('.hb-side-drawer')!
  expect(drawer).not.toBeNull()
  expect(drawer.textContent).toContain('WAL lets concurrent readers avoid writer locks.')
  // Minimalist single-stream: no multi-session switcher dropdown, no config dropdown, no ghost suggestions
  expect(drawer.querySelector('.hb-side-drawer__switcher')).toBeNull()
  expect(drawer.querySelector('.hb-chat__config-bar')).toBeNull()
  expect(drawer.querySelector('.hb-chat__ghost-layer')).toBeNull()

  // Click "Quote back to main chat" inside side drawer -> adds quote chip to main composer
  const quoteToMainBtn = drawer.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label*="Quote back to main chat"], :is(button, v-button)[aria-label*="引用回主对话"]'
  )!
  expect(quoteToMainBtn).not.toBeNull()
  act(() => quoteToMainBtn.click())
  const mainChips = document.querySelectorAll('.hb-chat > .hb-chat__dock .hb-chat__quote-chip')
  expect(mainChips.length).toBe(1)
  expect(mainChips[0]?.textContent).toContain('WAL lets concurrent readers')

  // Click "Clear" -> invokes onDeleteSideChat directly (zero orphan archive)
  const clearBtn = drawer.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[aria-label="Clear"], :is(button, v-button)[aria-label="清空"]'
  )!
  expect(clearBtn).not.toBeNull()
  await act(async () => {
    clearBtn.click()
  })
  expect(onDeleteSideChat).toHaveBeenCalledWith('sess-side-1')

  // Click "Promote to session" -> invokes onPromoteSideChat and closes drawer (remains mounted with data-state="closed" for smooth exit transition)
  const promoteBtn = drawer.querySelector<HTMLButtonElement>(
    ':is(button, v-button)[title*="Promote to session"], :is(button, v-button)[title*="转为独立会话"]'
  )!
  expect(promoteBtn).not.toBeNull()
  await act(async () => {
    promoteBtn.click()
  })
  expect(onPromoteSideChat).toHaveBeenCalledWith('sess-side-1')
  const closedDrawer = document.querySelector('.hb-side-drawer')
  expect(closedDrawer?.getAttribute('data-state')).toBe('closed')
  expect(closedDrawer?.getAttribute('aria-hidden')).toBe('true')
})

it('closes the side bottom sheet automatically when quoting back to main on narrow viewports (<= 960px)', () => {
  const prevWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 900 })
  try {
    const mainSession: SessionRecord = {
      sessionId: 'sess-narrow-main',
      workspaceId: 'ws-1',
      title: 'Main',
      agentMode: 'structured',
      runtimeKind: 'structured',
      agentKind: 'codex',
      status: 'running',
      cwd: '/repo',
      cols: 80,
      rows: 24,
      createdAtMs: 1000,
      updatedAtMs: 2000
    }
    const sideSession: SessionRecord = {
      ...mainSession,
      sessionId: 'sess-narrow-side',
      sideOfSessionId: 'sess-narrow-main',
      status: 'idle'
    }
    useAgentsStore.setState({
      retainHistory: vi.fn(() => () => {}),
      bySession: {
        'sess-narrow-main': {
          sessionId: 'sess-narrow-main',
          workspaceId: 'ws-1',
          mode: 'structured',
          agentKind: 'codex',
          externalSessionId: null,
          resumable: true,
          status: 'running',
          lastSeq: 1,
          configOptions: [],
          availableCommands: [],
          turns: [],
          approvals: []
        },
        'sess-narrow-side': {
          sessionId: 'sess-narrow-side',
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
              turnId: 's-t1',
              userPrompt: 'Explain WAL',
              status: 'completed',
              startedAtMs: 1000,
              messages: [{ messageId: 's-m1', role: 'assistant', text: 'WAL allows concurrent readers.', updatedAtMs: 1050 }],
              tools: []
            }
          ],
          approvals: []
        }
      }
    })
    act(() =>
      root.render(
        <>
          <AgentChatPane
            sessionId="sess-narrow-main"
            record={mainSession}
            sessionTitle="Main"
            sideSessions={[sideSession]}
            onCreateSideChat={vi.fn(async () => sideSession)}
          />
        </>
      )
    )
    const toggleBtn = document.querySelector<HTMLButtonElement>('.hb-chat__side-toggle')!
    act(() => toggleBtn.click())
    const drawer = document.querySelector('.hb-side-drawer')!
    expect(drawer.getAttribute('data-state')).toBe('open')
    const quoteToMainBtn = drawer.querySelector<HTMLButtonElement>(
      ':is(button, v-button)[aria-label*="Quote back to main chat"], :is(button, v-button)[aria-label*="引用回主对话"]'
    )!
    act(() => quoteToMainBtn.click())
    expect(drawer.getAttribute('data-state')).toBe('closed')
    expect(document.querySelectorAll('.hb-chat > .hb-chat__dock .hb-chat__quote-chip').length).toBe(1)
  } finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevWidth })
  }
})

it('locks SelectionQuoteToolbar snapshot across pointerdown/selectionchange and drops SideChatIcon', async () => {
  const { SelectionQuoteToolbar } = await import(
    '../../../../frontend/feature-agent-chat/internal/SelectionQuoteToolbar.js'
  )
  const container = document.createElement('div')
  const prose = document.createElement('div')
  prose.className = 'hb-chat__prose'
  prose.setAttribute('data-message-id', 'msg-42')
  prose.textContent = 'Critical invariant sentence.'
  container.appendChild(prose)
  document.body.appendChild(container)
  const ref = { current: container }
  const onQuote = vi.fn()
  const onAskInSide = vi.fn()

  act(() =>
    root.render(
      <SelectionQuoteToolbar containerRef={ref} enabled onQuote={onQuote} onAskInSide={onAskInSide} />
    )
  )

  const range = document.createRange()
  range.selectNodeContents(prose.firstChild!)
  const origGetSelection = window.getSelection
  const mockSelection = {
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => range,
    toString: () => 'Critical invariant sentence.',
    removeAllRanges: vi.fn()
  } as unknown as Selection
  Object.defineProperty(window, 'getSelection', { configurable: true, value: () => mockSelection })
  try {
    act(() => {
      prose.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, detail: 1 }))
    })
    const toolbar = document.querySelector('.hb-chat__selection-bar')!
    expect(toolbar).not.toBeNull()
    const askBtn = toolbar.querySelectorAll<HTMLButtonElement>('.hb-chat__selection-btn')[1]!
    // P-009: no residual SideChatIcon svg inside [Ask in side]
    expect(askBtn.querySelector('svg')).toBeNull()
    const pd = new Event('pointerdown', { bubbles: true, cancelable: true })
    act(() => {
      askBtn.dispatchEvent(pd)
    })
    expect(pd.defaultPrevented).toBe(true)
    // Simulate selection clearing right before click fires
    Object.defineProperty(mockSelection, 'isCollapsed', { configurable: true, value: true })
    Object.defineProperty(mockSelection, 'rangeCount', { configurable: true, value: 0 })
    act(() => {
      document.dispatchEvent(new Event('selectionchange'))
    })
    expect(document.querySelector('.hb-chat__selection-bar')).not.toBeNull()
    act(() => {
      askBtn.click()
    })
    expect(onAskInSide).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'Critical invariant sentence.',
        messageId: 'msg-42',
        source: 'assistant'
      })
    )
  } finally {
    Object.defineProperty(window, 'getSelection', { configurable: true, value: origGetSelection })
    container.remove()
  }
})

it('offers AGY model, effort, permissions and attachments before the first Bot turn', async () => {
  const session: SessionRecord = {
    title: 'AGY', cwd: '/repo', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1, agentMode: 'structured',
    sessionId: 'agy-first', workspaceId: 'w', agentKind: 'antigravity', botId: 'bot',
    runtimeKind: 'structured', status: 'dormant', capabilities: ['send', 'configure'],
    attachmentCapabilities: { images: true, files: true },
    launch: { model: 'gemini-4-neon', effort: 'high', safetyMode: 'bypass' }
  }
  useAgentsStore.setState({ retainHistory: () => () => {}, chatAttachmentsSupported: true })
  await act(async () => root.render(<>
    <AgentChatPane sessionId={session.sessionId} record={session}
      modelOptions={[{ kind: 'antigravity', input: 'catalog', models: [{ name: 'gemini-4-neon', levels: ['low', 'high'] }] }]} />
  </>))
  act(() => document.querySelector('textarea')?.focus())
  const labels = [...document.querySelectorAll('v-select')].map(node => node.shadowRoot!.querySelector('[part=value]')?.textContent)
  expect(labels).toContain('gemini-4-neon')
  expect(labels).toContain('Turbo')
  expect(document.querySelectorAll('.hb-chat__config-select--model, .hb-chat__config-select--compact').length).toBe(3)
  expect(document.querySelector<HTMLInputElement>('input[type="file"]')?.accept).toContain('image/png')
})

it('keeps on-demand model loading pill inside .hb-chat__config-bar and failure banner inside .hb-chat__dock-inner (never naked under .hb-chat)', async () => {
  const session: SessionRecord = {
    title: 'AGY', cwd: '/repo', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1, agentMode: 'structured',
    sessionId: 'agy-ondemand', workspaceId: 'w', agentKind: 'antigravity', botId: 'bot',
    runtimeKind: 'structured', status: 'dormant', capabilities: ['send', 'configure'],
    attachmentCapabilities: { images: true, files: true },
    launch: { safetyMode: 'bypass' }
  }
  type DiscoveryReply = {
    ok: true
    value: {
      modelOptions: Array<{
        kind: string
        input: 'catalog'
        onDemand: true
        models: Array<{ name: string; levels: string[] }>
      }>
    }
  }
  let resolveDiscovery!: (value: DiscoveryReply) => void
  const callHostSpy = vi
    .spyOn(sharedProtocolClient, 'callHost')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDiscovery = resolve as (value: DiscoveryReply) => void
        })
    )
    .mockResolvedValueOnce({
      ok: true,
      value: {
        modelOptions: [
          {
            kind: 'antigravity',
            input: 'catalog',
            onDemand: true,
            models: [{ name: 'gemini-4-neon', levels: ['low', 'high'] }]
          }
        ]
      }
    } as never)

  try {
    useAgentsStore.setState({ retainHistory: () => () => {}, chatAttachmentsSupported: true })
    await act(async () =>
      root.render(
        <>
          <AgentChatPane
            sessionId={session.sessionId}
            record={session}
            modelOptions={[{ kind: 'antigravity', input: 'catalog', onDemand: true, models: [] }]}
          />
        </>
      )
    )
    act(() => document.querySelector('textarea')?.focus())

    // No naked span[role="status"] directly under .hb-chat
    expect(document.querySelector('.hb-chat > span[role="status"]')).toBeNull()
    const loadingPill = document.querySelector('.hb-chat__config-bar .hb-chat__config-loading-pill')
    expect(loadingPill).not.toBeNull()
    expect(loadingPill?.getAttribute('role')).toBe('status')

    // Simulate failed discovery (empty models) -> danger banner lives inside .hb-chat__dock-inner
    await act(async () => {
      resolveDiscovery({
        ok: true,
        value: {
          modelOptions: [{ kind: 'antigravity', input: 'catalog', onDemand: true, models: [] }]
        }
      })
    })
    expect(document.querySelector('.hb-chat > .hb-banner')).toBeNull()
    const dockBanner = document.querySelector('.hb-chat__dock-inner .hb-banner--danger')
    expect(dockBanner).not.toBeNull()

    // Clicking retry inside the dock banner reloads and swaps seamlessly to model Select pill
    const retryBtn = dockBanner?.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')
    expect(retryBtn).not.toBeNull()
    await act(async () => {
      retryBtn?.click()
    })
    expect(document.querySelector('.hb-chat__dock-inner .hb-banner--danger')).toBeNull()
    expect(document.querySelector('.hb-chat__config-select--model')?.shadowRoot!.querySelector('[part=value]')?.textContent).toBeTruthy()
  } finally {
    callHostSpy.mockRestore()
  }
})
