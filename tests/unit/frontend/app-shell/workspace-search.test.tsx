// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WorkspaceSearch } from '../../../../frontend/app-shell/internal/WorkspaceSearch.js'
import type { PagePlugin } from '../../../../frontend/app-shell/internal/PluginPage.js'

it('highlights strictly one result and aligns Enter with ArrowDown/ArrowUp when prioritizePages is true', async () => {
  const opened: string[] = []
  const fakeTaskPage: PagePlugin = {
    id: 'harbor.tasks',
    label: 'nav.tasks',
    panels: [],
    page: {
      Entry: () => null,
      View: () => null,
      search: ({ query, open }) => (
        <>
          {['task-alpha', 'task-beta']
            .filter((t) => t.includes(query))
            .map((id) => (
              <button key={id} onClick={() => open(id, '')}>
                <span>{id}</span>
                <small>Tasks</small>
              </button>
            ))}
        </>
      )
    }
  }

  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    el.remove()
    vi.unstubAllGlobals()
  })

  await act(async () =>
    root.render(
      <WorkspaceSearch
        prioritizePages
        pages={[fakeTaskPage]}
        hosts={[]}
        items={[
          { label: 'session-alpha', context: 'Project A', open: () => opened.push('session-alpha') },
          { label: 'session-beta', context: 'Project B', open: () => opened.push('session-beta') }
        ]}
        close={() => {}}
        show={(_page, id) => opened.push(`page:${id}`)}
      />
    )
  )

  const input = document.body.querySelector<HTMLInputElement>('.hb-workspace-search input[type=search]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'a')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

  // 2 page results (task-alpha, task-beta) followed by 2 session results (session-alpha, session-beta)
  const getSelected = () =>
    [...document.body.querySelectorAll<HTMLButtonElement>('.hb-search-results button[data-selected]')]

  expect(getSelected()).toHaveLength(1)
  expect(getSelected()[0]?.textContent).toContain('task-alpha')

  // ArrowDown -> moves to task-beta (index 1), still strictly 1 highlighted
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  expect(getSelected()).toHaveLength(1)
  expect(getSelected()[0]?.textContent).toContain('task-beta')

  // ArrowDown -> moves to session-alpha (index 2), still strictly 1 highlighted
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  expect(getSelected()).toHaveLength(1)
  expect(getSelected()[0]?.textContent).toContain('session-alpha')

  // Enter activates session-alpha
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(opened).toEqual(['session-alpha'])
})
