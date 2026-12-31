// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TerminalSnapshot } from '@harbor/contracts'
import { TerminalPane, type TerminalPaneProps } from '../../../../frontend/feature-terminal/index.js'
import { dispatchPtyData, useTerminalsStore } from '../../../../frontend/state-terminals/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

class MockTerminal {
  cols = 80
  rows = 24
  options: Record<string, unknown> = {}
  element: HTMLDivElement | null = null
  textarea: HTMLTextAreaElement | null = null
  writes: (string | Uint8Array)[] = []
  resets = 0
  disposed = false
  loadAddon() {}
  open(container: HTMLDivElement) {
    this.element = container
    this.textarea = document.createElement('textarea')
  }
  write(data: string | Uint8Array) {
    this.writes.push(data)
  }
  reset() {
    this.resets += 1
  }
  resize(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
  }
  focus() {}
  blur() {}
  onData() {
    return { dispose: () => {} }
  }
  dispose() {
    this.disposed = true
  }
}

class MockFitAddon {
  proposeDimensions() {
    return { cols: 80, rows: 24 }
  }
  fit() {}
}

function makeSnapshot(overrides: Partial<TerminalSnapshot> = {}): TerminalSnapshot {
  return {
    sessionId: 'term-1',
    mode: 'snapshot',
    snapshotAnsi: 'INITIAL',
    seq: 1,
    cols: 80,
    rows: 24,
    fgPgid: 100,
    title: 'Shell',
    cwd: '/repo',
    control: { sessionId: 'term-1', writable: true, remoteControlled: false, revision: 1 },
    ...overrides
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  useTerminalsStore.getState().reset()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('TerminalPane seamless reconnect with afterSeq', () => {
  it('retains the live xterm instance across same-daemon reconnects, applies delta without reset, and resets only on snapshot fallback or daemon switch', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    Object.defineProperty(HTMLDivElement.prototype, 'clientWidth', { configurable: true, get: () => 800 })
    Object.defineProperty(HTMLDivElement.prototype, 'clientHeight', { configurable: true, get: () => 400 })

    const instances: MockTerminal[] = []
    const createTerminal: TerminalPaneProps['createTerminal'] = () => {
      const terminal = new MockTerminal()
      instances.push(terminal)
      return {
        terminal: terminal as unknown as ReturnType<NonNullable<TerminalPaneProps['createTerminal']>>['terminal'],
        fitAddon: new MockFitAddon() as unknown as ReturnType<NonNullable<TerminalPaneProps['createTerminal']>>['fitAddon']
      }
    }

    const attachSession = vi.fn<
      (sessionId: string, cols: number, rows: number, owner?: symbol, afterSeq?: number) => Promise<TerminalSnapshot | null>
    >()
    const detachSession = vi.fn().mockResolvedValue(undefined)

    attachSession.mockResolvedValueOnce(makeSnapshot({ mode: 'snapshot', snapshotAnsi: 'BOOT', seq: 2 }))

    useTerminalsStore.setState({
      sessions: [
        {
          sessionId: 'term-1',
          workspaceId: 'ws-1',
          cwd: '/repo',
          title: 'Shell',
          agentKind: null,
          agentMode: 'none',
          runtimeKind: 'pty',
          status: 'idle',
          cols: 80,
          rows: 24,
          capabilities: ['attach'],
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ],
      attachSession,
      detachSession
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => {
        root.render(
          <TerminalPane
            sessionId="term-1"
            visible={true}
            focused={true}
            connectionKey="daemon-1"
            reconnectEpoch={1}
            createTerminal={createTerminal}
          />
        )
        await Promise.resolve()
      })

      expect(instances).toHaveLength(1)
      const term = instances[0]!
      expect(attachSession).toHaveBeenLastCalledWith('term-1', 80, 24, expect.any(Symbol), undefined)
      expect(term.writes).toEqual(['BOOT'])
      expect(term.resets).toBe(0)

      // Live PTY chunk advances lastAppliedSeq to 3
      act(() => {
        dispatchPtyData({ sessionId: 'term-1', seq: 3, fgPgid: 100, data: enc.encode('LIVE') })
      })
      expect(term.writes).toHaveLength(2)

      // 1. Same-daemon reconnect with empty delta (no missed output)
      attachSession.mockResolvedValueOnce(
        makeSnapshot({ mode: 'delta', snapshotAnsi: '', deltaBase64: '', seq: 3 })
      )
      await act(async () => {
        root.render(
          <TerminalPane
            sessionId="term-1"
            visible={true}
            focused={true}
            connectionKey="daemon-1"
            reconnectEpoch={2}
            createTerminal={createTerminal}
          />
        )
        await Promise.resolve()
      })
      expect(instances).toHaveLength(1)
      expect(term.disposed).toBe(false)
      expect(attachSession).toHaveBeenLastCalledWith('term-1', 80, 24, expect.any(Symbol), 3)
      expect(term.resets).toBe(0)
      expect(term.writes).toHaveLength(2)

      // 2. Same-daemon reconnect with buffered delta (missed output seq 4..5)
      const deltaText = 'MISSED_DELTA'
      attachSession.mockResolvedValueOnce(
        makeSnapshot({
          mode: 'delta',
          snapshotAnsi: '',
          deltaBase64: Buffer.from(deltaText, 'utf8').toString('base64'),
          seq: 5
        })
      )
      await act(async () => {
        root.render(
          <TerminalPane
            sessionId="term-1"
            visible={true}
            focused={true}
            connectionKey="daemon-1"
            reconnectEpoch={3}
            createTerminal={createTerminal}
          />
        )
        await Promise.resolve()
      })
      expect(instances).toHaveLength(1)
      expect(term.disposed).toBe(false)
      expect(attachSession).toHaveBeenLastCalledWith('term-1', 80, 24, expect.any(Symbol), 3)
      expect(term.resets).toBe(0)
      expect(dec.decode(term.writes[2] as Uint8Array)).toBe(deltaText)

      // 3. Same-daemon reconnect with overflow fallback -> snapshot triggers reset() + write(snapshotAnsi)
      attachSession.mockResolvedValueOnce(
        makeSnapshot({ mode: 'snapshot', snapshotAnsi: 'OVERFLOW_FULL', seq: 500 })
      )
      await act(async () => {
        root.render(
          <TerminalPane
            sessionId="term-1"
            visible={true}
            focused={true}
            connectionKey="daemon-1"
            reconnectEpoch={4}
            createTerminal={createTerminal}
          />
        )
        await Promise.resolve()
      })
      expect(instances).toHaveLength(1)
      expect(term.disposed).toBe(false)
      expect(attachSession).toHaveBeenLastCalledWith('term-1', 80, 24, expect.any(Symbol), 5)
      expect(term.resets).toBe(1)
      expect(term.writes[3]).toBe('OVERFLOW_FULL')

      // 4. Switching daemon (new connectionKey) disposes old xterm and mounts a fresh one
      attachSession.mockResolvedValueOnce(makeSnapshot({ mode: 'snapshot', snapshotAnsi: 'NEW_DAEMON', seq: 1 }))
      await act(async () => {
        root.render(
          <TerminalPane
            sessionId="term-1"
            visible={true}
            focused={true}
            connectionKey="daemon-2"
            reconnectEpoch={5}
            createTerminal={createTerminal}
          />
        )
        await Promise.resolve()
      })
      expect(term.disposed).toBe(true)
      expect(instances).toHaveLength(2)
      expect(attachSession).toHaveBeenLastCalledWith('term-1', 80, 24, expect.any(Symbol), undefined)
    } finally {
      act(() => root.unmount())
    }
  })
})
