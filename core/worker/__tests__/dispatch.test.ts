import { expect, it } from 'vitest'
import {createEventBus} from '../../event-bus/index.js'
import {createWorkerService} from '../index.js'
import type {AgentEvent} from '@harbor/contracts'

it('reserves before synchronous events and chains only one active assignment per worker',()=>{
  const bus=createEventBus()
  const workers=createWorkerService(':memory:',bus)
  const input={workerSessionId:'w',parentSessionId:'p',botId:'b',title:'test',requestId:'1',
    source:'bot' as const,beforeSeq:0,binding:'42/1'}
  const emit=(seq:number,event:AgentEvent)=>bus.publish({kind:'agent',payload:{
    sessionId:'w',workspaceId:'repo',timestampMs:seq,event,seq}})
  try {
    let previous:string|null=null
    for(let i=0;i<10;i++){
      const args={...input,requestId:String(i),beforeSeq:i*3}
      const d=workers.start(args)
      expect(workers.prior('p',args.requestId)?.dispatchId).toBe(d.dispatchId)
      expect(d.previousDispatchId).toBe(previous)
      expect(()=>workers.start({...input,requestId:'other'})).toThrow('unfinished')
      emit(i*3+1,{type:'turn.started',turnId:String(i)})
      emit(i*3+2,{type:'turn.finished',turnId:'other',outcome:'completed'})
      expect(workers.open('w')?.status).toBe('running')
      emit(i*3+3,{type:'turn.finished',turnId:String(i),outcome:'completed'})
      expect(workers.get(d.dispatchId)?.status).toBe('completed')
      previous=d.dispatchId
    }
    expect(workers.byTask(42)).toHaveLength(10)
    expect(workers.byParent('p')).toHaveLength(10)
  }finally{workers.close()}
})
