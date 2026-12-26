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
      search: ({ query, page }) => (
        <>
          {['task-alpha', 'task-beta']
            .filter((t) => t.includes(query))
            .map((id) => (
              <div key={id} data-page={page} data-id={id} data-value={id} data-host="">
                <span>{id}</span>
                <small>Tasks</small>
              </div>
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

  const input = document.body.querySelector<HTMLInputElement>('.hb-workspace-search v-input[type=search]')!
  await act(async () => {
    input.shadowRoot!.querySelector('input')!.value = 'a'
    input.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
  })

  // 2 page results (task-alpha, task-beta) followed by 2 session results (session-alpha, session-beta)
  const getSelected = () =>
    [...document.body.querySelectorAll<HTMLButtonElement>('.hb-search-results [data-value][data-active]')]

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

it('filters by hostBadge name and renders per-host colored HostLabel pills in WorkspaceSearch', async () => {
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
        pages={[]}
        hosts={[]}
        items={[
          {
            label: 'RD Bot',
            context: 'Bot',
            hostBadge: { hostId: '1'.repeat(64), name: 'Mac', tone: 1, offline: false },
            open: () => {}
          },
          {
            label: 'RD Bot',
            context: 'Bot',
            hostBadge: { hostId: '2'.repeat(64), name: 'Mini', tone: 4, offline: false },
            open: () => {}
          }
        ]}
        close={() => {}}
        show={() => {}}
      />
    )
  )

  expect(document.body.querySelectorAll('.hb-search-results .hb-node-label')).toHaveLength(2)

  const input = document.body.querySelector<HTMLInputElement>('.hb-workspace-search v-input[type=search]')!
  await act(async () => {
    input.shadowRoot!.querySelector('input')!.value = 'mini'
    input.shadowRoot!.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }))
  })

  const pills = document.body.querySelectorAll('.hb-search-results .hb-node-label')
  expect(pills).toHaveLength(1)
  expect(pills[0]?.getAttribute('data-host-tone')).toBe('4')
  expect(pills[0]?.textContent).toBe('Mini')
})
