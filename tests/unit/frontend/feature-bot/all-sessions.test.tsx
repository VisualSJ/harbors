// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AllSessionsPage, AllSessionsEntry } from '../../../../frontend/feature-bot/internal/AllSessions.js'

it('resets dependent session filters on host change and only opens an offline archived row', async () => {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  })
  const open = vi.fn()
  const sessions = ['home', 'away', 'history'].map((id, index) => ({
    id, host: index ? 'peer' : '', title: id, scopeName: 'Scope', kind: 'project' as const,
    project: { id: 'p-' + id, name: id }, bot: { id: 'b-' + id, name: id },
    mirror: { state: 'idle' as const }, updatedAtMs: 1, archived: id === 'history'
  }))
  await act(async () => root.render(
    <>
      <AllSessionsEntry active onSelect={() => {}} />
      <AllSessionsPage active sessions={sessions} localName="Home" onOpenSession={open}
        hosts={[{ id: 'peer', name: 'Remote', offline: true }]} />
    </>
  ))
  const entry = el.querySelector('[data-sessions-entry]')!
  expect(entry.closest('.hb-sidebar-footer')).toBeTruthy()
  expect(entry.textContent).toMatch(/^(全部会话|All sessions)$/)
  expect(entry.getAttribute('aria-current')).toBe('page')
  const filters = el.querySelectorAll('v-select')
  expect(filters).toHaveLength(5)
  const select = (index: number, value: string) => act(async () => {
    filters[index]!.dispatchEvent(new CustomEvent('change', { detail: { value } }))
  })
  await select(1, 'b-home')
  await select(2, 'p-home')
  expect(el.querySelectorAll('.hb-all-sessions__row .hb-list-item__main')).toHaveLength(1)
  await select(0, 'peer')
  expect([...filters].map(field => field.value)).toEqual(['peer', '*', '*', '*', '*'])
  const [active, archived] = el.querySelectorAll<HTMLElementTagNameMap['v-button']>('.hb-all-sessions__row .hb-list-item__main')
  expect(active!.disabled).toBe(true)
  expect(archived!.disabled).toBe(false)
  await act(async () => active!.click())
  expect(open).not.toHaveBeenCalled()
  await select(3, 'idle')
  await select(4, 'archived')
  expect(el.querySelectorAll('.hb-all-sessions__row .hb-list-item__main')).toHaveLength(1)
  await act(async () => archived!.click())
  expect(open).toHaveBeenCalledExactlyOnceWith('history')
})
