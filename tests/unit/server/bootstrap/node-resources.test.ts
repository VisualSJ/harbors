import { it, expect, vi, onTestFinished } from 'vitest'
import { createTaskService } from '@harbor/core'
import { nodeResources } from '../../../../server/bootstrap/internal/node-resources.js'

it('uses the same read-only decision turn and processing state on a remote node', async () => {
  const tasks = createTaskService(':memory:', {
    start:vi.fn(),send:vi.fn(),release:vi.fn(),inspect:vi.fn()
  })
  onTestFinished(()=>tasks.close())
  const session = 's'
  const {id} = tasks.command({action:'track',session,fields:{bot:'b',title:'node'}})
  tasks.command({action:'update',id,session,event:'question',note:'A or B?'})
  const sendTurn = vi.fn().mockResolvedValueOnce({ok:false,error:{message:'busy'}}).mockResolvedValue({ok:true})
  const run = nodeResources({
    tasks, agentSupervisor:{sendTurn}, workers:{context:()=> 'worker history'},
    sessionService:{getSession:()=>({sessionId:session,botId:'b',agentMode:'structured',capabilities:['send']})}
  } as unknown as Parameters<typeof nodeResources>[0])
  const message = {op:'send',sessionId:session,text:'why?'} as const
  await expect(run(message)).rejects.toThrow('busy')
  expect(tasks.list()[0]?.attention).toBe('decision')
  await run(message)
  expect(sendTurn).toHaveBeenCalledWith(session,'why?',expect.objectContaining({
    readOnly:true,workerContext:'worker history',decision:expect.anything()
  }))
  expect(tasks.list()[0]).toMatchObject({phase:'processing',discussion:'A or B?'})
})
