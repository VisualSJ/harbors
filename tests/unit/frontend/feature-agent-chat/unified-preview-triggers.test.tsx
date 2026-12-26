// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { createEmptyAgentSession, useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { AgentChatPane } from '../../../../frontend/feature-agent-chat/internal/AgentChatPane.js'
import { resetOverlayHistoryForTest } from '../../../../frontend/design-system/index.js'

let host: HTMLDivElement
let root: Root
const revokeSpy = vi.fn()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  resetOverlayHistoryForTest()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:http://127.0.0.1:4310/chat-trigger-blob')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeSpy)
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  document.body.replaceChildren()
  useAgentsStore.getState().reset()
  resetOverlayHistoryForTest()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('AgentChatPane unified preview triggers and session deactivation lifecycle', () => {
  it('opens unified lightbox from user message @file mentions and file tool cards without toggling tool details, and auto-closes when session becomes hidden', async () => {
    const callHostSpy = vi.spyOn(sharedProtocolClient, 'callHost').mockImplementation(
      async (_host, method, params) => {
        if (method === 'resource.read') {
          const req = params as { path: string; metaOnly?: boolean }
          const text = 'line1\nline2\nline3\nline4'
          return {
            ok: true,
            value: {
              data: req.metaOnly ? '' : btoa(text),
              size: text.length,
              revision: 'rev-1',
              mime: 'text/plain',
              name: req.path.split('/').pop() ?? 'file.ts',
              kind: 'text'
            }
          }
        }
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'unused' } }
      }
    )

    const session = createEmptyAgentSession('sess-1', 'ws-1', { mode: 'structured' })
    useAgentsStore.setState({
      bySession: {
        'sess-1': {
          ...session,
          turns: [
            {
              turnId: 'turn-1',
              status: 'completed',
              startedAtMs: 1000,
              finishedAtMs: 2000,
              userPrompt: 'Please check @frontend/main.tsx:2 and `./notes.md`',
              messages: [
                {
                  messageId: 'm-1',
                  role: 'assistant',
                  text: 'Checked `frontend/main.tsx:2`.',
                  updatedAtMs: 1500
                }
              ],
              tools: [
                {
                  toolCallId: 'tool-1',
                  toolName: 'read_file',
                  status: 'completed',
                  startedAtMs: 1100,
                  finishedAtMs: 1200,
                  input: {
                    Path: '/repo/src/service.ts',
                    StartLine: 2,
                    EndLine: 3,
                    cwd: '/repo'
                  },
                  outputSummary: 'read 2 lines'
                }
              ]
            }
          ]
        }
      }
    })

    await act(async () => {
      root.render(<AgentChatPane sessionId="sess-1" visible={true} focused={true} />)
    })

    // 1. User message bubble renders clickable links for @frontend/main.tsx:2 and `./notes.md`
    const userLinks = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.hb-chat__user-body .hb-md__file-link')
    )
    expect(userLinks.map((b) => b.textContent)).toEqual(['@frontend/main.tsx:2', './notes.md'])

    await act(async () => {
      userLinks[0]!.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(callHostSpy).toHaveBeenCalledWith(
      '',
      'resource.read',
      expect.objectContaining({
        sessionId: 'sess-1',
        turnId: 'turn-1',
        path: 'frontend/main.tsx',
        metaOnly: true
      }),
      undefined,
      expect.anything()
    )
    expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('L2')
    expect(
      document.querySelector('.hb-preview__code-row[data-line="2"]')?.getAttribute('data-highlighted')
    ).toBe('true')

    // Close modal
    await act(async () => {
      document.querySelector('dialog[open]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(document.querySelector('.hb-modal--xl')).toBeNull()

    // 2. Clicking file path inside ToolStepRow opens preview WITHOUT expanding tool JSON details
    const toolTrigger = host.querySelector<HTMLButtonElement>('.hb-chat-tool__trigger')!
    const toolFileLink = host.querySelector<HTMLElement>('.hb-chat-tool__target-link')!
    expect(toolFileLink.textContent).toBe('src/service.ts')
    expect(toolTrigger.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      toolFileLink.click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(toolTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.hb-chat-tool__details')).toBeNull()
    expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('service.ts')
    expect(document.querySelector('.hb-modal--xl')?.textContent).toContain('L2–L3')

    // 3. Switching away from session (`visible={false}`) immediately auto-closes lightbox & revokes blob URL!
    await act(async () => {
      root.render(<AgentChatPane sessionId="sess-1" visible={false} focused={false} />)
    })
    expect(document.querySelector('.hb-modal--xl')).toBeNull()
    expect(revokeSpy).toHaveBeenCalledWith('blob:http://127.0.0.1:4310/chat-trigger-blob')

    // Clicking the outer tool card body (outside the file link) still expands tool JSON details normally
    await act(async () => {
      root.render(<AgentChatPane sessionId="sess-1" visible={true} focused={true} />)
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.hb-chat-tool__trigger')!.click()
    })
    expect(host.querySelector('.hb-chat-tool__details')?.textContent).toContain('/repo/src/service.ts')
    expect(document.querySelector('.hb-modal--xl')).toBeNull()
  })
})
