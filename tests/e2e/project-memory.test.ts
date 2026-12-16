import { execFileSync } from 'node:child_process'
import { realpath, symlink, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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

it('runs a Worker in a Git worktree without registering it and shares only the parent project memory', async () => {
  const home = await mkdtemp(join(tmpdir(),'hb-worker-dir-'))
  const dir = join(home,'config','agents')
  const project = join(home,'project')
  const wt = join(home,'other checkout')
  await mkdir(dir,{recursive:true})
  await mkdir(project)
  const git = (...args:string[]) => execFileSync('git',args,{cwd:project,stdio:'ignore'})
  git('init')
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-m','initial')
  git('worktree','add','--detach',wt)
  await symlink(dir,join(wt,'escape'))
  await writeFile(join(dir,'fixture.mjs'),plugin)
  const daemon = await startHarborDaemon({harborHome:home,wsHost:'127.0.0.1',wsPort:0})
  try {
    const client = await connectRpcClient({harborHome:home,autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const bot = await rpc.call<{botId:string}>(M.BOT_CREATE,{name:'RD',agentKind:'task-fixture'})
      const ws = await rpc.call<{workspaceId:string}>(M.WORKSPACE_REGISTER,{repoPath:project})
      if (!bot.ok || !ws.ok) throw Error('Setup failed')
      const parent = await rpc.call<{sessionId:string}>(M.BOT_CREATE_SESSION,{botId:bot.value.botId})
      if (!parent.ok) throw Error(parent.error.message)
      const workspaceId = ws.value.workspaceId
      const launch = (cwd:string) => rpc.call<{sessionId:string;cwd:string}>(M.WORKER_START,{
        workspaceId, cwd, parentSessionId:parent.value.sessionId, initialPrompt:'review', agentKind:'task-fixture'
      })
      expect(await launch(join(wt,'escape'))).toMatchObject({ok:false})
      const worker = await launch(wt)
      if (!worker.ok) throw Error(worker.error.message)
      expect(worker.value.cwd).toBe(await realpath(wt))
      const rows = await rpc.call<{workspaceId:string}[]>(M.WORKSPACE_LIST,{})
      expect(rows.ok && rows.value.filter(w=>w.workspaceId!=='__harbor_bots__')).toHaveLength(1)
      const sessionId = worker.value.sessionId
      const save = {action:'save',name:'build.md',text:'Build via pnpm',sessionId}
      expect(await rpc.call(M.MEMORY,{...save,workspace:workspaceId})).toMatchObject({ok:false})
      expect(await rpc.call(M.MEMORY,{action:'disable',sessionId})).toMatchObject({ok:false})
      expect(await rpc.call(M.MEMORY,save)).toMatchObject({ok:true})
      expect(await rpc.call(M.MEMORY,{action:'search',sessionId,text:'pnpm'})).toMatchObject({
        ok:true,value:{results:[{name:'build.md',text:save.text}]}
      })
      expect(await rpc.call(M.MEMORY,{action:'read',workspace:workspaceId,name:save.name}))
        .toMatchObject({ok:true,value:{text:save.text,status:'agent'}})
    } finally { await rpc.close() }
  } finally { await daemon.shutdown(); await rm(home,{recursive:true,force:true}) }
},15000)
