// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi, onTestFinished } from 'vitest'
import { hostKey, type SessionRecord } from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { TaskProposal } from '../../../../frontend/feature-task/internal/TaskProposal.js'

it.each([true,false])('shows one remote delivery and responds only through the selected protocol (interaction=%s)', async native => {
  const host = 'a'.repeat(64)
  const session = hostKey(host, 'owner')
  const interaction = native ? {id:'work-6-v5',kind:'review',version:5,text:'flattened'} : undefined
  const record = {sessionId:session,management:'active',status:'idle',interaction} as SessionRecord
  const task = {
    id:6,version:7,deliveryVersion:5,status:'needs_me',attention:'review',title:'Topic',
    bot:'bot',linked:['owner'],runs:[],history:[{action:'submit',session:'owner'}],
    acceptance:'Criteria', delivery:{summary:'Summary', reviewGuide:['Verify'], limitations:['Limit']}
  }
  const node = document.body.appendChild(document.createElement('div'))
  const root = createRoot(node)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  onTestFinished(() => {
    act(() => root.unmount())
    node.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const calls = vi.spyOn(client,'callHost').mockImplementation(async (target, method, input) => {
    expect(target).toBe(host)
    if (method === 'task.context') return {ok:true,value:{task}}
    if (method === 'task.material') {
      expect(input).toEqual({id:6,version:5})
      return {ok:true,value:task.delivery}
    }
    return {ok:true,value:{ok:true}}
  })
  await act(async () => {
    root.render(<TaskProposal session={session} record={record} machine="Mini" bot="Bot"
      fallback={native ? 'native fallback' : null} show={vi.fn()} />)
    await import('../../../../frontend/feature-task/internal/TaskReview.js')
  })
  expect(node.querySelectorAll('.task-review')).toHaveLength(1)
  expect(node.textContent).not.toContain('native fallback')
  for (const name of ['Summary','Verify','Limit','Criteria']) expect(node.textContent).toContain(name)
  async function accept() {
    const button = Array.from(document.querySelectorAll('button')).findLast(b => /^(验收通过|Accept)$/.test(b.textContent.trim()))
    expect(button?.disabled).toBe(false)
    await act(async () => button!.click())
  }
  await accept()
  const responses = () => calls.mock.calls.filter(([,method]) => ['task.change','session.respond'].includes(method))
  expect(responses()).toHaveLength(0)
  await accept()
  expect(responses()).toHaveLength(1)
  expect(responses()[0]?.[1]).toBe(native ? 'session.respond' : 'task.change')
  expect(responses()[0]?.[2]).toMatchObject(native
    ? {requestId:'work-6-v5',action:'accept',sessionId:session}
    : {action:'accept',id:6,version:7})
})
