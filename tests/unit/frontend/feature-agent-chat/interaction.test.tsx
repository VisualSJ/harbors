// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { respondToInteraction } from '../../../../frontend/state-agents/index.js'
import { InteractionCard } from '../../../../frontend/feature-agent-chat/internal/InteractionCard.js'

vi.mock('../../../../frontend/state-agents/index.js', () => ({ respondToInteraction: vi.fn(async () => ({ok:true})) }))
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
const button = (n: number) => document.querySelectorAll<HTMLButtonElement>('.hb-chat__approval-actions button')[n]!
const click = async (el: HTMLElement) => act(async () => el.click())
function type(selector: string, text: string) {
  const el = document.querySelector<HTMLInputElement>(selector)!
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('separates a follow-up from confirmation, retains choices and allows a custom answer', async () => {
  act(() => root.render(<InteractionCard sessionId="s" disabled={false} card={{
    id:'q', kind:'confirm', text:'Choose navigation', choices:[{ question:'Style?', options:['Tabs','Sidebar'] }]
  }} />))
  expect(button(1).disabled).toBe(true)
  type('textarea','Why?')
  await click(button(0))
  expect(respondToInteraction).toHaveBeenCalledWith(expect.objectContaining({action:'discuss',note:'Why?'}))
  await click(document.querySelectorAll<HTMLInputElement>('input')[2]!)
  expect(button(1).disabled).toBe(true)
  type('input[type=text]', 'Drawer')
  await click(button(1))
  expect(respondToInteraction).toHaveBeenLastCalledWith(expect.objectContaining({
    sessionId:'s', requestId:'q', action:'confirm', selections:['Drawer']
  }))
})

it('requires feedback to reject and explicit confirmation to accept delivery', async () => {
  act(() => root.render(<InteractionCard sessionId="s" disabled={false} card={{
    id:'d',kind:'review',text:'Review this change'
  }} />))
  expect(button(0).disabled).toBe(true)
  await click(button(1))
  expect(respondToInteraction).not.toHaveBeenCalled()
  await click(button(1))
  expect(respondToInteraction).toHaveBeenCalledWith(expect.objectContaining({action:'accept'}))
})
