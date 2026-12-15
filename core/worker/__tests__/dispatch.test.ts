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

it('keeps unconsumed reports across follow-ups and claims each event once',()=>{
  const bus=createEventBus()
  const workers=createWorkerService(':memory:',bus)
  try{
    for(let i=0;i<2;i++){
      workers.start({workerSessionId:'w',parentSessionId:'p',botId:'b',title:'test',requestId:String(i),
        source:'bot',beforeSeq:i*2,binding:''})
      const base={sessionId:'w',workspaceId:'repo',timestampMs:10}
      bus.publish({kind:'agent',payload:{...base,seq:i*2+1,event:{type:'turn.started',turnId:String(i)}}})
      bus.publish({kind:'agent',payload:{...base,seq:i*2+2,event:{type:'turn.finished',turnId:String(i),outcome:'completed'}}})
    }
    expect(workers.outbox.due().map(item=>item.seq)).toEqual([2,4])
    workers.acknowledge('w','other',2)
    expect(workers.outbox.due()).toHaveLength(2)
    workers.acknowledge('w','p',2)
    const item=workers.outbox.due()[0]!
    expect(item.seq).toBe(4)
    expect(workers.outbox.transition(item.dispatchId,4,'pending','sending')).toBe(true)
    expect(workers.outbox.transition(item.dispatchId,4,'pending','sending')).toBe(false)
    expect(workers.outbox.due()).toHaveLength(0)
  }finally{workers.close()}
})
