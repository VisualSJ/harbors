// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LayoutSurface } from '../../../../frontend/workbench/internal/LayoutSurface.js'
import { emptyLayout, place } from '../../../../frontend/workbench/internal/layout.js'

it('shows two live views only within the same scope and returns to one on narrow screens', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let resize: (width: number) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: (entries: unknown[]) => void) {
      resize = width => callback([{contentRect: {width}}])
    }
    observe() {}
    disconnect() {}
  })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  const layout = place(place(emptyLayout(), 'origin'), 'current')
  const render = (same: boolean) => act(() => root.render(
    <LayoutSurface layout={layout} onChange={() => {}} onClose={() => {}}
      title={id => id} scope={id => same ? 'bot' : id} beside="origin"
      renderPanel={(id,visible,focused) => <div data-visible={visible} data-focused={focused}>{id}</div>} />
  ))
  const count = () => document.querySelectorAll('[data-visible=true]').length
  try {
    render(true)
    act(() => resize(950))
    expect(count()).toBe(2)
    expect(document.querySelectorAll('[data-visible=true][data-focused=true]')).toHaveLength(1)
    render(false)
    expect(count()).toBe(1)
    render(true)
    act(() => resize(380))
    expect(count()).toBe(1)
    expect(document.querySelector('[data-visible=true]')?.textContent).toBe('current')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
