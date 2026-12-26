// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TERMINAL_AUX_KEYS, TerminalPane } from '../../../../frontend/feature-terminal/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { t } from '../../../../frontend/design-system/index.js'

afterEach(() => {
  vi.restoreAllMocks()
  useTerminalsStore.getState().reset()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('TerminalPane mobile parity & auxiliary key bar', () => {
  it('exposes the 7 standard mobile auxiliary keys with exact ANSI sequences', () => {
    expect(TERMINAL_AUX_KEYS).toEqual([
      ['Esc', '\x1b'],
      ['Tab', '\t'],
      ['Ctrl+C', '\x03'],
      ['↑', '\x1b[A'],
      ['↓', '\x1b[B'],
      ['←', '\x1b[D'],
      ['→', '\x1b[C']
    ])
  })

  it('defaults to scroll-safe read-only on a 390px mobile viewport and reveals the auxiliary key bar upon taking control', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    const sendInput = vi.fn()
    useTerminalsStore.setState({
      sessions: [
        {
          sessionId: 'term-mobile',
          workspaceId: 'ws-1',
          cwd: '/repo',
          title: 'Mobile Shell',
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
      controlBySession: {
        'term-mobile': { sessionId: 'term-mobile', writable: true, remoteControlled: false, revision: 1 }
      },
      sendInput
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      act(() => {
        root.render(<TerminalPane sessionId="term-mobile" visible={true} focused={true} />)
      })
      const controlBar = document.querySelector('.hb-terminal__control')
      expect(controlBar?.textContent).toContain(t('terminal.viewOnly'))
      expect(controlBar?.textContent).toContain(t('terminal.takeControl'))
      expect(document.querySelector('.hb-terminal__canvas')?.getAttribute('data-readonly')).toBe('true')
      expect(document.querySelector('.hb-terminal__keys')).toBeNull()

      const takeBtn = controlBar?.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')
      act(() => {
        takeBtn?.click()
      })
      expect(document.querySelector('.hb-terminal__canvas')?.getAttribute('data-readonly')).toBe('false')
      expect(document.querySelector('.hb-terminal__control')?.textContent).toContain(t('terminal.releaseControl'))
      const keyButtons = [...document.querySelectorAll<HTMLButtonElement>('.hb-terminal__keys :is(button, v-button)')]
      expect(keyButtons.map(b => b.textContent)).toEqual(['Esc', 'Tab', 'Ctrl+C', '↑', '↓', '←', '→'])
    } finally {
      act(() => root.unmount())
    }
  })

  it('renders an in-panel offline read-only banner without attaching when the target host is offline', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const attachSpy = vi.fn()
    useTerminalsStore.setState({
      sessions: [
        {
          sessionId: 'node-b:term-1',
          workspaceId: 'node-b:ws-1',
          cwd: '/srv/repo',
          title: 'Remote Shell',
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
      attachSession: attachSpy
    })

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      act(() => {
        root.render(<TerminalPane sessionId="node-b:term-1" hostOffline={true} visible={true} focused={true} />)
      })
      expect(document.body.textContent).toContain(t('nodes.hostOfflineReadonly'))
      expect(attachSpy).not.toHaveBeenCalled()
    } finally {
      act(() => root.unmount())
    }
  })
})
