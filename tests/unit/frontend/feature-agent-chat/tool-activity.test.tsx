// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ToolActivityRun } from '../../../../frontend/feature-agent-chat/internal/ToolActivityRun.js'

it('follows tool state until manually toggled and preserves full paths in details', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const tool = {
    toolCallId: 'one', toolName: 'Read', status: 'completed' as const,
    startedAtMs: 1, input: { cwd: '/repo', path: '/repo/src/bench/edit/a.ts' }
  }
  const render = (status: 'running' | 'completed' | 'failed') => {
    act(() => root.render(<ToolActivityRun tools={[tool, { ...tool, status, toolCallId: 'two' }]} />))
  }
  const summary = () => host.querySelector<HTMLButtonElement>('.hb-chat-activity__summary')!
  try {
    render('running')
    expect(summary().getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.hb-chat-tool__target')?.textContent).toBe('src/bench/edit/a.ts')
    act(() => host.querySelector<HTMLButtonElement>('.hb-chat-tool__trigger')!.click())
    expect(host.querySelector('.hb-chat-tool__details')?.textContent).toContain('/repo/src/bench/edit/a.ts')
    render('completed')
    expect(summary().getAttribute('aria-expanded')).toBe('false')
    render('failed')
    expect(summary().getAttribute('aria-expanded')).toBe('true')
    act(() => summary().click())
    render('running')
    expect(summary().getAttribute('aria-expanded')).toBe('false')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
