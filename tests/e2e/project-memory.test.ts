import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { startHarborDaemon } from '../../server/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { RPC_METHOD as M, type AgentEventEnvelope, type RequestResults } from '../../contracts/index.js'
import { plugin } from './task-fixture.js'

it('edits project notes over RPC and strips injected memory from recorded prompts', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-notes-'))
  const dir = join(harborHome,'config','agents')
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'fixture.mjs'),plugin.replace('fixture goal','memory-only-marker'))
  const daemon = await startHarborDaemon({harborHome,wsHost:'127.0.0.1',wsPort:0})
  try {
    const client = await connectRpcClient({harborHome,autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const registered = await rpc.call<{workspaceId:string}>(M.WORKSPACE_REGISTER,{repoPath:dir,name:'notes'})
      if (!registered.ok) throw Error(registered.error.message)
      let workspace = registered.value.workspaceId
      const note = (params: object) => rpc.call<RequestResults['memory.manage']>(M.MEMORY,{workspace,...params})
      const initial = await note({action:'read',name:'bits.md'})
      if (!initial.ok) throw Error(initial.error.message)
      const save = {action:'save',name:'bits.md',version:initial.value.version,text:'memory-only-marker'}
      expect(await note(save)).toMatchObject({ok:true})
      expect(await note({...save,text:'stale'})).toMatchObject({ok:false})
      expect(await note({action:'read',name:'../config.md'})).toMatchObject({ok:false})
      expect(await rpc.call(M.WORKSPACE_REMOVE,{workspaceId:workspace})).toMatchObject({ok:true})
      const restored = await rpc.call<{workspaceId:string}>(M.WORKSPACE_REGISTER,{repoPath:dir,name:'renamed'})
      if (!restored.ok) throw Error(restored.error.message)
      expect(restored.value.workspaceId).not.toBe(workspace)
      workspace = restored.value.workspaceId
      expect(await note({action:'read',name:'bits.md'})).toMatchObject({ok:true,value:{text:save.text}})
      const started = await rpc.call<{sessionId:string}>(M.AGENT_CREATE,
        {workspaceId:workspace,agentKind:'task-fixture',initialPrompt:'Bits'})
      if (!started.ok) throw Error(started.error.message)
      await vi.waitFor(async () => {
        const history = await rpc.call<{events:AgentEventEnvelope[]}>(M.AGENT_HISTORY,{sessionId:started.value.sessionId})
        if (!history.ok) throw Error(history.error.message)
        const events = history.value.events.map(e => e.event)
        expect(events.find(e => e.type === 'turn.started')?.userPrompt).toBe('Bits')
        expect(events.find(e => e.type === 'message.delta')?.delta).toContain('delivered')
      })
    } finally { await rpc.close() }
  } finally {
    await daemon.shutdown()
    await rm(harborHome,{recursive:true,force:true})
  }
},15000)
