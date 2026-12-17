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

it('manual workflow through the task center', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'manual-ui-'))
  const db = createTaskService(join(dir,'tasks.db'), { start: vi.fn(), send: vi.fn(), inspect: vi.fn(), release: vi.fn() })
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  onTestFinished(() => {
    act(() => root.unmount())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dir,{recursive:true,force:true})
  })
  const actions: string[] = []
  vi.spyOn(client,'callHost').mockImplementation(async (host, method, p:any) => {
    expect(host).toBe('')
    if (method === 'task.list') return {ok:true,value:structuredClone(db.list())}
    if (method === 'task.material') return {ok:true,value:db.material(p.id,p.version)}
    expect(method).toBe('task.change')
    actions.push(p.action)
    return {ok:true,value:structuredClone(db.command(p))}
  })
  const { Entry,View } = taskPlugin.page
  function App() {
    const [active, open] = useState(false)
    const [count, setCount] = useState<number>()
    return <><Entry attentionCount={count} active={active} onSelect={()=>open(true)}/>{active && <Suspense><View active onAttentionChange={setCount} projects={[]} sessions={[]} bots={[]} openSession={vi.fn()}/></Suspense>}</>
  }
  await act(async()=>root.render(<App/>))
  const click = async (label: RegExp) => {
    const buttons = [...document.querySelectorAll('button')]
    const btn = buttons.filter(b=>label.test(b.getAttribute('aria-label') || b.textContent.trim())).at(-1)
    if(!btn || btn.disabled) throw Error(String(label)+' '+document.body.textContent.slice(-550))
    await act(async()=>btn.click())
  }
  async function type(label:RegExp,text:string) {
    const el=[...document.querySelectorAll('input,textarea')].find(x=>label.test(x.getAttribute('placeholder')||''))
    if (!el) throw Error(String(label)+' '+document.body.textContent.slice(-400))
    await act(async()=>{
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value')!.set!.call(el,text)
      el.dispatchEvent(new Event('input',{bubbles:true}))
    })
  }
  await act(async()=>document.querySelector<HTMLButtonElement>('.task-entry')!.click())
  await act(async()=>{await import('../../../../frontend/feature-task/internal/TaskCenter.js')})
  const lists = document.querySelector('.task-lists')!
  expect(lists.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('all')
  await act(async () => lists.querySelector<HTMLButtonElement>('[data-list-key=today]')!.click())
  expect(lists.querySelector('[aria-current=page]')?.getAttribute('data-list-key')).toBe('today')
  await click(/新建任务|New task/)
  await type(/要完成什么|What needs/,'Synthetic')
  const planned = document.querySelector<HTMLInputElement>('input[name=planned]')!.value
  expect(planned).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  await click(/创建任务|Create task/)
  expect(db.list()[0]).toMatchObject({ planned, status: 'todo', due: null })
  expect(document.body.textContent).toMatch(/未分配|Unassigned/)
  await click(/自己处理|Take task/)
  expect(document.body.textContent).toMatch(/转交 Bot|Hand off to bot/)
  for (const text of ['v1','v2']) {
    await click(/提交验收|Submit for review/)
    await type(/完成了什么|What changed/,text)
    await click(/提交验收|Submit for review/)
    await act(async()=>{await import('../../../../frontend/feature-task/internal/TaskReview.js')})
    expect(db.list()[0]?.attention).toBe('review')
    expect(document.querySelector('.task-entry[aria-current=page] .hb-badge')?.textContent).toBe('1')
    if (text === 'v2') {
      expect(document.querySelector('.task-feedback')?.textContent).toContain('please revise')
      expect(document.querySelector('.task-review details')?.textContent).toContain('v1')
    }
    if(text==='v1') {
      await click(/打回修改|Request changes/)
      await type(/填写需要|Describe what/,'please revise')
      await click(/确认打回|Send feedback/)
      expect(db.list()[0]).toMatchObject({ status: 'in_progress', phase: 'tracking' })
      expect(document.body.textContent).toContain('please revise')
    }
  }
  await click(/验收通过|^Accept$/)
  expect(db.list()[0]?.attention).toBe('review')
  await click(/验收通过|^Accept$/)
  expect(db.list()[0]?.status).toBe('done')
  expect(document.querySelector('.task-entry .hb-badge')).toBeNull()
  expect(actions).toEqual(['create','take','submit','reject','submit','accept'])
})
