// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ToolStepRow } from '../../../../frontend/feature-agent-chat/internal/ToolActivityRun.js'

it('keeps manually toggled tool details across state changes and preserves full paths in details', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const tool = {
    toolCallId: 'one', toolName: 'Read', status: 'completed' as const,
    startedAtMs: 1, input: { cwd: '/repo', path: '/repo/src/bench/edit/a.ts' }
  }
  const render = (status: 'running' | 'completed' | 'failed') => {
    act(() => root.render(<ToolStepRow tool={{ ...tool, status }} />))
  }
  const trigger = () => host.querySelector<HTMLButtonElement>('.hb-chat-tool__trigger')!
  try {
    render('running')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.hb-chat-tool__target')?.textContent).toBe('src/bench/edit/a.ts')
    act(() => trigger().click())
    expect(host.querySelector('.hb-chat-tool__details')?.textContent).toContain('/repo/src/bench/edit/a.ts')
    render('completed')
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    render('failed')
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    act(() => trigger().click())
    render('running')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
