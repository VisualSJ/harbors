// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { CopyButton } from '../../../../frontend/design-system/index.js'

it('reports clipboard denial and only acknowledges a successful retry', async () => {
  const el = document.createElement('div')
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied')).mockResolvedValue(undefined)
  const onCopied = vi.fn()
  await act(async () => root.render(<CopyButton text="test" copiedLabel="OK" onCopied={onCopied} />))
  const button = el.querySelector<HTMLButtonElement | HTMLElementTagNameMap['v-button']>(':is(button, v-button)')!
  await act(async () => button.click())
  expect(button.getAttribute('aria-label')).toMatch(/复制失败|Copy failed/)
  expect(onCopied).not.toHaveBeenCalled()
  await act(async () => button.click())
  expect(button.getAttribute('aria-label')).toBe('OK')
  expect(onCopied).toHaveBeenCalledOnce()
})
