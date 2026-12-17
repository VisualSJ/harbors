// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SessionPicker } from '../../../../frontend/app-shell/internal/SessionPicker.js'
import { useSidebarOrder } from '../../../../frontend/app-shell/internal/sidebar-order.js'

const mount = () => createRoot(document.body.appendChild(document.createElement('div')))
let root: ReturnType<typeof mount>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = mount()
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('keeps selections in place and remembers only explicit pins across renders and reloads', () => {
  function Rows({ selected }: { selected: string }) {
    const { sortRows, pinItem } = useSidebarOrder('bot')
    return (
      <>
        {sortRows(
          ['local', 'peer', 'third'].map((id) => (
            <button aria-pressed={selected === id} key={id} onClick={() => pinItem(id).onSelect()}>
              {id}
            </button>
          ))
        )}
      </>
    )
  }
  const select = (selected: string) => act(() => root.render(<Rows selected={selected} />))
  select('peer')
  expect(document.body.textContent).toBe('localpeerthird')
  act(() => document.querySelectorAll('button')[1]!.click())
  select('third')
  expect(document.body.textContent).toBe('peerlocalthird')
  act(() => root.unmount())
  root = mount()
  select('local')
  expect(document.body.textContent).toBe('peerlocalthird')
  act(() => document.querySelector('button')!.click())
  expect(document.body.textContent).toBe('localpeerthird')
})

it('search includes collapsed finished and archived rows and clearing restores the groups', () => {
  const finished = { sessionId: 'done', title: 'Match done', status: 'exited' }
  const archived = { sessionId: 'old', title: 'Match archived', status: 'exited' }
  act(() =>
    root.render(
      <SessionPicker
        chats={[]}
        workers={[finished]}
        archived={[archived]}
        render={(row) => <div key={row.sessionId}>{row.title}</div>}
      />
    )
  )
  const input = document.querySelector('input')!
  function search(text: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  expect(document.body.textContent).not.toContain('Match')
  search('match')
  expect(document.body.textContent).toContain('Match done')
  expect(document.body.textContent).toContain('Match archived')
  search('')
  expect(document.body.textContent).not.toContain('Match')
})

it('keeps waiting workers visible, nests siblings once and restores each search independently', () => {
  const chats = [{ sessionId: 'a', title: 'Parent' }]
  const workers = [
    { sessionId: 'b', title: 'Build', createdBySessionId: 'a', status: 'running' },
    { sessionId: 'c', title: 'Approve', createdBySessionId: 'a', status: 'waiting_approval' }
  ]
  const memory = [{}, {}]
  const render = (i: number) => act(() => root.render(
    <SessionPicker key={i} bot chats={chats} workers={workers} memory={memory[i]}
      render={row => <span key={row.sessionId}>{row.title}</span>} />
  ))
  render(0)
  expect(document.querySelector('.hb-worker-children')?.textContent).toContain('Build')
  expect(document.querySelector('.hb-worker-children')?.textContent).not.toContain('Approve')
  expect(document.body.textContent.match(/Build/g)).toHaveLength(1)
  expect(document.body.textContent.indexOf('Approve')).toBeLessThan(document.body.textContent.indexOf('Parent'))
  const input = document.querySelector('input')!
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'build')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  render(1)
  expect(document.querySelector('input')?.value).toBe('')
  render(0)
  expect(document.querySelector('input')?.value).toBe('build')
  expect(document.body.textContent).not.toContain('Parent')
  expect(document.body.textContent).toContain('Build')
})
