// @vitest-environment happy-dom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DropdownMenu, Field, ListItem, Modal, SegmentedControl } from '../../../../frontend/design-system/index.js'

function mount() {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })
  return { root, container }
}

it('keeps controlled updates silent, associates errors and delivers one text edit and commit', async () => {
  const { root, container } = mount()
  const edits: string[] = []
  const commits: string[] = []
  const changed = vi.fn()
  const render = (value: string, checked: boolean) => act(async () => root.render(
    <StrictMode>
      <Field label="Name" error={!value ? 'Missing' : undefined}>
        <v-input id="name" value={value}
          oninput={e => edits.push(e.detail.value)}
          onchange={e => commits.push(e.detail.value)} />
      </Field>
      <v-number value={checked ? 7 : 3} onchange={changed} />
      <v-checkbox checked={checked} onchange={changed} />
      <v-switch checked={checked} onchange={changed} />
      <v-select value={value} options={[{ value: 'x', label: 'X' }]} onchange={changed} />
    </StrictMode>
  ))
  await render('', false)
  const host = container.querySelector('v-input')!
  const input = host.shadowRoot!.querySelector('input')!
  expect(container.querySelector('label')?.htmlFor).toBe(host.id)
  expect(host.getAttribute('aria-describedby')).toBe(container.querySelector('[role=alert]')!.id)
  expect(input.getAttribute('aria-invalid')).toBe('true')
  host.focus()
  await render('x', true)
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  host.blur()
  expect(commits).toEqual([])
  expect(edits).toEqual([])
  expect(changed).not.toHaveBeenCalled()
  expect(host.hasAttribute('aria-describedby')).toBe(false)
  host.focus()
  input.value = '草稿'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await render('草稿', true)
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
  expect(commits).toEqual([])
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  host.blur()
  expect(edits).toEqual(['草稿'])
  expect(commits).toEqual(['草稿'])
})

it('opens menus from the keyboard, skips disabled items, activates once and respects refused dialog close', async () => {
  const { root } = mount()
  const select = vi.fn()
  const dismiss = vi.fn()
  await act(async () => root.render(
    <StrictMode>
      <Modal title="Test" open onClose={dismiss}>
        <DropdownMenu trigger={<v-button id="more">More</v-button>} items={
          ['a', 'b', 'c'].map(id => ({ id, label: id, disabled: id === 'b', onSelect: () => select(id) }))
        } />
      </Modal>
    </StrictMode>
  ))
  const key = (name: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  })
  const more = document.querySelector<HTMLElement>('#more')!
  more.focus()
  await key('ArrowUp')
  expect(document.activeElement?.textContent).toBe('c')
  await key('ArrowUp')
  expect(document.activeElement?.textContent).toBe('a')
  await key('Escape')
  expect(dismiss).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(more)
  await key('ArrowDown')
  await act(async () => (document.activeElement as HTMLElement).click())
  expect(select.mock.calls).toEqual([['a']])
  // React receives the click before the behavior dismisses the menu.
  await act(async () => {
    await vi.waitFor(() => expect(more.getAttribute('aria-expanded')).toBe('false'))
  })
  expect(select).toHaveBeenCalledOnce()
  await key('Escape')
  expect(dismiss).toHaveBeenCalledOnce()
  expect(document.querySelector('dialog')?.open).toBe(true)
})

it('does not save on radio mounting or focus and commits one keyboard move', async () => {
  const { root, container } = mount()
  const change = vi.fn()
  await act(async () => root.render(<StrictMode>
    <SegmentedControl options={[{value:'a',label:'A'}, {value:'b',label:'B',disabled:true}, {value:'c',label:'C'}]}
      value="a" ariaLabel="Mode" onChange={change} />
  </StrictMode>))
  const first = container.querySelector('button')!
  first.focus()
  expect(change).not.toHaveBeenCalled()
  await act(async () => { first.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', bubbles:true, cancelable:true })) })
  expect(document.activeElement?.textContent).toBe('C')
  expect(change.mock.calls).toEqual([['c']])
})

it('deactivates a closing dialog at once and never lets its cleanup affect a reopened one', async () => {
  const { root } = mount()
  const submit = vi.fn()
  const dismiss = vi.fn()
  const show = (open: boolean) => act(async () => root.render(
    <StrictMode>
      <Modal open={open} title="Scoped" onSubmit={submit} onClose={dismiss}>
        <v-input value="private draft" />
      </Modal>
    </StrictMode>
  ))
  await show(true)
  const prior = document.querySelector<HTMLDialogElement>('dialog[open]')!
  let finish!: () => void
  const finished = new Promise<void>(resolve => { finish = resolve })
  Object.defineProperties(prior, {
    getBoundingClientRect: { value: () => new DOMRect(10, 10, 200, 120) },
    getAnimations: { value: () => [{ finished }] }
  })
  await show(false)
  expect(prior.hasAttribute('open')).toBe(false)
  expect(prior.getAttribute('role')).toBeNull()
  expect(prior.querySelector('form, v-input')).toBeNull()
  expect(prior.textContent).toBe('')
  expect(prior.inert).toBe(true)
  expect(prior.isConnected).toBe(true)
  await show(true)
  expect(prior.isConnected).toBe(false)
  finish()
  await finished
  expect(document.querySelectorAll('dialog[open]')).toHaveLength(1)
  expect(dismiss).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
})

it('preserves a negative button tab index across disabled and loading resets', async () => {
  const { root, container } = mount()
  const show = (disabled: boolean, loading: boolean, tabIndex?: number) => act(async () => root.render(
    <v-button disabled={disabled} loading={loading} tabIndex={tabIndex}>Accept</v-button>
  ))
  await show(false, false, -1)
  const button = container.querySelector('v-button')!
  expect(button.tabIndex).toBe(-1)
  await show(true, false, -1)
  await show(false, false, -1)
  expect(button.tabIndex).toBe(-1)
  await show(false, true, -1)
  await show(false, false, -1)
  expect(button.tabIndex).toBe(-1)
  await show(false, false, 0)
  expect(button.tabIndex).toBe(0)
})

it('keeps list actions separate and available when navigation is disabled', async () => {
  const { root, container } = mount()
  const open = vi.fn()
  const remove = vi.fn()
  const summary = 'Long session summary '.repeat(20)
  const render = (disabled: boolean) => act(async () => root.render(
    <ul>
      <ListItem title="Build" status="Idle" summary={summary} onOpen={open} disabled={disabled}
        actions={<v-button type="button" onClick={remove}>Remove</v-button>} />
      <ListItem title="Pending" />
    </ul>
  ))
  await render(false)
  const main = container.querySelector<HTMLElement>('.hb-list-item__main')!
  const action = container.querySelector<HTMLElement>('.hb-list-item__actions v-button')!
  expect(main.contains(action)).toBe(false)
  expect(main.querySelector('.hb-list-item__summary')?.getAttribute('title')).toBe(summary)
  expect(container.querySelector('li:last-child v-button')).toBeNull()
  await act(async () => main.click())
  expect(open).toHaveBeenCalledTimes(1)
  await render(true)
  await act(async () => { main.click(); action.click() })
  expect(open).toHaveBeenCalledTimes(1)
  expect(remove).toHaveBeenCalledTimes(1)
})
