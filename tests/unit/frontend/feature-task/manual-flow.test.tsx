// @vitest-environment happy-dom
import { act, Suspense, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi, onTestFinished } from 'vitest'
import { taskPlugin } from '../../../../frontend/feature-task/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { createTaskService } from '../../../../core/dist/index.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

it('runs the 1-second inline create, inline expand checklist, drawer comment, and undo-complete workflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-ui-'))
  const db = createTaskService(join(dir, 'tasks.db'))
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const actions: string[] = []
  vi.spyOn(client, 'callHost').mockImplementation(async (host, method, p: any) => {
    expect(host).toBe('')
    if (method === 'task.list') return { ok: true, value: structuredClone(db.list()) }
    expect(method).toBe('task.change')
    actions.push(p.action)
    return { ok: true, value: structuredClone(db.command(p)) }
  })
  const { Entry, View } = taskPlugin.page
  function App() {
    const [active, open] = useState(false)
    const [count, setCount] = useState<number>()
    return (
      <>
        <Entry attentionCount={count} active={active} onSelect={() => open(true)} />
        {active && (
          <Suspense>
            <View active onAttentionChange={setCount} />
          </Suspense>
        )}
      </>
    )
  }
  await act(async () => root.render(<App />))
  const click = async (label: RegExp) => {
    const buttons = [...document.querySelectorAll('button')]
    const btn = buttons
      .filter((b) => label.test(b.getAttribute('aria-label') || b.textContent?.trim() || ''))
      .at(-1)
    if (!btn || btn.disabled) throw Error(String(label) + ' ' + document.body.textContent?.slice(-550))
    await act(async () => btn.click())
  }
  async function type(selector: string, text: string) {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
    if (!el) throw Error(selector + ' ' + document.body.textContent?.slice(-400))
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  await act(async () => document.querySelector<HTMLButtonElement>('.task-entry')!.click())
  await act(async () => {
    await import('../../../../frontend/feature-task/internal/TaskCenter.js')
  })

  // Option B opens on Today with 7 lists and hides 0 counts
  const lists = document.querySelector('.task-lists')!
  expect(lists.querySelectorAll('[data-list-key]')).toHaveLength(7)
  expect(lists.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('today')
  expect(lists.querySelector('[data-list-key=today] small')).toBeNull()

  // 1-second inline create card inherits Today planned date and stays on Today after Enter
  await click(/新建任务|New task/)
  const titleInput = document.querySelector<HTMLInputElement>('.task-inline-card--create .task-inline-card__title')!
  await type('.task-inline-card--create .task-inline-card__title', 'Synthetic')
  await act(async () => {
    titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(db.list()[0]).toMatchObject({
    title: 'Synthetic',
    planned: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    status: 'todo',
    due: null
  })
  expect(lists.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('today')
  expect(lists.querySelector('[data-list-key=today] small')?.textContent).toBe('1')

  // Click row to expand inline in 0ms, then add a checklist item
  const createdUid = db.list()[0]!.id
  const taskAttr = `:${createdUid}`
  await act(async () => {
    document.querySelector<HTMLButtonElement>(`[data-task-id="${taskAttr}"]`)!.click()
  })
  expect(document.querySelector(`[data-task-expanded="${taskAttr}"]`)).not.toBeNull()
  // Verify instant design-system Tooltip renders on attribute bar icon focus and auto-hides when Popover opens
  const deadlineBtn = document.querySelector<HTMLButtonElement>(
    `[data-task-expanded="${taskAttr}"] button[aria-label="截止日期"], [data-task-expanded="${taskAttr}"] button[aria-label="Deadline"]`
  )!
  expect(deadlineBtn.getAttribute('title')).toBeNull()
  await act(async () => {
    deadlineBtn.focus()
    deadlineBtn.dispatchEvent(new FocusEvent('focus', { bubbles: true }))
  })
  expect(document.querySelector('.hb-tooltip__content')?.textContent).toMatch(/截止日期|Deadline/)

  await act(async () => {
    deadlineBtn.click()
  })
  expect(document.querySelector('.hb-popover__content.task-date-popover')).not.toBeNull()
  expect(document.querySelector('.hb-tooltip__content')).toBeNull()
  // Close due popover via Escape so card remains expanded
  await act(async () => {
    document
      .querySelector('.hb-popover__content.task-date-popover')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })

  await click(/检查清单|Checklist/)
  await type('.task-checklist__input', 'Verify tokens')
  await act(async () => {
    document.querySelector<HTMLInputElement>('.task-checklist__input')!.dispatchEvent(new Event('blur', { bubbles: true }))
  })
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-checklist__box')!.click()
  })
  expect(db.list()[0]?.acceptance).toBe('- [x] Verify tokens')

  // Open secondary drawer from the expanded card to start working & record a personal comment
  await click(/详情与动态|Activity & details/)
  expect(document.querySelector('.task-drawer')).not.toBeNull()
  await click(/开始推进|^Start$/)
  expect(db.list()[0]?.status).toBe('in_progress')
  expect(document.querySelector('.task-entry[aria-current=page] .hb-badge')?.textContent).toBe('1')

  await type('.task-comment textarea', 'progress note')
  await click(/添加备注|Add note/)
  expect(document.body.textContent).toContain('progress note')

  await click(/关闭详情|Close details/)
  expect(document.querySelector('.task-drawer')).toBeNull()

  // Complete directly via row checkbox -> shows Undo toast -> click Undo reopens task
  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-row .task-checkbox')!.click()
  })
  expect(db.list()[0]?.status).toBe('done')
  expect(document.querySelector('.task-entry .hb-badge')).toBeNull()
  expect(document.querySelector('.task-undo-toast')).not.toBeNull()

  await act(async () => {
    document.querySelector<HTMLButtonElement>('.task-undo-toast button')!.click()
  })
  expect(db.list()[0]?.status).toBe('todo')
  expect(actions).toEqual(['create', 'edit', 'start', 'comment', 'complete', 'reopen'])
})
