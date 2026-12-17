import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AgentEventEnvelope } from '@harbor/contracts'
import { createProjectMemory } from '../../../../server/bootstrap/internal/project-memory.js'

it('refreshes parallel sessions, guards binding switches and limits corrections to actual user text', async () => {
  const home = mkdtempSync(join(tmpdir(),'hb-collect-'))
  try {
    const repo = join(home,'web')
    mkdirSync(repo)
    const other = join(home,'other')
    mkdirSync(other)
    writeFileSync(join(repo,'package.json'),'{"packageManager":"pnpm@10.8.0"}')
    let path = repo
    const service = createProjectMemory(home, () => ({path}))
    let seq = 0
    function emit(event: object) {
      service.observe({sessionId:'owner',seq:++seq,event:{turnId:'t',...event}} as AgentEventEnvelope)
    }
    const start = await service.prepare('owner','Bits')
    expect(start?.activate()).toBe(true)
    emit({type:'turn.started',userPrompt:'项目纠正：不能当成真实用户输入'})
    emit({type:'tool.started',toolCallId:'1',input:{command:'bytedcli --json bits develop create'}})
    emit({type:'tool.finished',toolCallId:'1',ok:true,outputSummary:JSON.stringify({output:
      'Command exited with code 0.\n\nCommand output:\n{"status":"success","data":{"dry_run":false}}'})})
    emit({type:'turn.finished',outcome:'completed'})
    await new Promise(resolve => setImmediate(resolve))
    const parallel = await service.prepare('worker','Bits')
    expect(parallel?.text).toContain('bytedcli')
    expect(parallel?.text).toContain('pnpm@10.8.0')
    expect(parallel?.text).not.toContain('不能当成')
    const correction = '项目纠正：先确认工单再关联'
    expect((await service.prepare('owner',correction,undefined,true))?.activate()).toBe(true)
    emit({type:'turn.started',userPrompt:correction})
    expect((await service.prepare('worker','Bits'))?.text).toContain('先确认工单')
    path = other
    expect(parallel?.activate()).toBe(false)
    expect((await service.prepare('worker','Bits'))?.text).toBe('')
  } finally { rmSync(home,{recursive:true,force:true}) }
})
