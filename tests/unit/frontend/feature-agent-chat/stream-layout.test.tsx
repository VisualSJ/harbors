// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionTurn, useChatHistory, useChatSession } from '../../../../frontend/feature-agent-chat/internal/SessionTurn.js'
import { useChatScroll } from '../../../../frontend/feature-agent-chat/internal/use-chat-scroll.js'
import { createEmptyAgentSession, useAgentsStore, type AgentTurnModel } from '../../../../frontend/state-agents/index.js'

const container = document.createElement('div')
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  useAgentsStore.getState().reset()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('follows content and viewport resizes, respects small upward drags and resumes at the end', () => {
  let resize!: () => void
  const observe = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe = observe
    disconnect() {}
  })
  function Feed() {
    const scroll = useChatScroll(true, 'session')
    return <div ref={scroll.feedRef} onScroll={scroll.handleFeedScroll}><div /></div>
  }
  act(() => root.render(<Feed />))
  const feed = container.firstElementChild as HTMLElement
  expect(observe).toHaveBeenCalledWith(feed)
  expect(observe).toHaveBeenCalledWith(feed.firstElementChild)
  let height = 400
  let content = 1200
  let top = 0
  Object.defineProperties(feed, {
    clientHeight: { get: () => height },
    scrollHeight: { get: () => content },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, content - height) } }
  })
  const scroll = () => act(() => { feed.dispatchEvent(new Event('scroll')) })
  act(resize)
  expect(top).toBe(800)
  height = 300
  act(resize)
  expect(top).toBe(900)
  content += 120
  scroll() // delayed event from the previous programmatic write
  act(resize)
  expect(top).toBe(1020)
  top -= 8
  act(resize) // scrollbar moved before the browser delivered scroll
  scroll()
  height = 260
  content += 100
  act(resize)
  expect(top).toBe(1012)
  top = content - height
  scroll()
  content += 100
  act(resize)
  expect(top).toBe(content - height)
})

it('coalesces reply text without rerendering the pane and commits completion before a pending frame', () => {
  vi.useFakeTimers()
  const model = createEmptyAgentSession('stream', 'ws')
  const history = { configReady: true, loading: false, loadingOlder: false, hasOlder: false,
    partialStart: false, incomplete: false, error: null, approvals: [] }
  const tools: AgentTurnModel['tools'] = []
  let seq = 0
  function publish(text: string, status: AgentTurnModel['status'] = 'running') {
    const turn: AgentTurnModel = { turnId: 't', status, tools, startedAtMs: 1,
      messages: [{ messageId: 'm', role: 'assistant', text, updatedAtMs: Date.now() }] }
    useAgentsStore.setState({
      bySession: { stream: { ...model, approvals: [], turns: [turn], lastSeq: ++seq } },
      historyBySession: { stream: { ...history } }
    })
  }
  let renders = 0
  function Pane() {
    const session = useChatSession('stream')!
    useChatHistory('stream')
    renders++
    return <SessionTurn sessionId="stream" active turn={session.turns[0]!} />
  }
  publish('first')
  act(() => root.render(<Pane />))
  act(() => publish('second'))
  act(() => publish('third'))
  expect(container.textContent).toContain('first')
  act(() => vi.advanceTimersByTime(20))
  expect(container.textContent).toContain('third')
  expect(renders).toBe(1)
  act(() => publish('fourth'))
  act(() => publish('final', 'completed'))
  expect(container.textContent).toContain('final')
  act(() => vi.advanceTimersByTime(20))
  expect(container.textContent).toContain('final')
  expect(renders).toBe(2)
})
