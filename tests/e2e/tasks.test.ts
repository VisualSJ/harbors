import { mkdir, writeFile } from 'node:fs/promises'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import {
  FRAME_KIND, FrameDecoder, PROTOCOL_VERSION, decodeJsonPayload, encodeJsonFrame, type RpcResponse,
  RPC_METHOD,
  type AgentEventEnvelope,
  type BotRecord,
  type TaskRecord,
  type TaskContext,
  type SessionRecord
} from '../../contracts/index.js'
import { vi } from 'vitest'

import { plugin } from './task-fixture.js'

it('executes through a Bot conversation and preserves evidence before approval', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-bt-'))
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'fixture.mjs'), plugin)
  const daemon = await startHarborDaemon({ harborHome, wsHost: '127.0.0.1', wsPort: 0 })
  try {
    const client = await connectRpcClient({ harborHome, autoStart: false })
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const bot = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
        name: 'Owner',
        agentKind: 'task-fixture'
      })
      if (!bot.ok) throw Error(bot.error.message)
      const res = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'create',
        fields: { title: 'fixture goal', planned: '2031-01-01', bot: bot.value.botId }
      })
      if (!res.ok) throw Error(res.error.message)
      const compact = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
      expect(compact).toMatchObject({ ok: true, value: [{ planned: '2031-01-01', status: 'todo', due: null }] })
      expect(res.value.schedule).toBeUndefined()
      expect(
        (await rpc.call(RPC_METHOD.TASK_CHANGE, { action: 'start', id: res.value.id })).ok
      ).toBe(true)
      await vi.waitFor(
        async () => {
          const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
          if (!list.ok) throw Error(list.error.message)
          expect(list.value[0]).toMatchObject({
            status: 'in_progress',
            phase: 'tracking',
            runs: [{ bot: bot.value.botId }]
          })
        },
        { timeout: 6500, interval: 200 }
      )
      const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
      if (!list.ok) throw Error(list.error.message)
      const criteria = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'update', event: 'criteria', id: res.value.id, author: bot.value.botId,
        session: list.value[0]?.runs[0]?.session, note: 'Preview opens'
      })
      expect(criteria).toMatchObject({ ok: true, value: { acceptance: 'Preview opens' } })
      const submitted = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'submit',
        id: res.value.id,
        author: bot.value.botId,
        session: list.value[0]?.runs[0]?.session,
        note: JSON.stringify({
          summary: 'delivered',
          reviewGuide: ['open preview'],
          artifacts: [{ type: 'browser', title: 'UI', url: 'http://localhost:5174' }]
        })
      })
      expect(submitted).toMatchObject({
        ok: true,
        value: { status: 'needs_me', attention: 'review', delivery: { summary: 'delivered', criteria: 'Preview opens' } }
      })
      if (!submitted.ok) throw Error(submitted.error.message)
      const reject = {action:'reject', id:res.value.id, version:submitted.value.version, note:'file the bug ticket'}
      expect(await rpc.call(RPC_METHOD.TASK_CHANGE, reject)).toMatchObject({ok:true,value:{phase:'queued'}})
      expect(await rpc.call(RPC_METHOD.TASK_CHANGE, reject)).toMatchObject({ok:false})
      const sessionId = list.value[0]!.runs[0]!.session!
      await vi.waitFor(async () => {
        const updated = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
        if (!updated.ok) throw Error(updated.error.message)
        expect(updated.value[0]).toMatchObject({phase:'tracking',runs:[{session:sessionId},{session:sessionId}]})
      },{timeout:6500,interval:100})
      const history = await rpc.call<{events:AgentEventEnvelope[]}>(RPC_METHOD.AGENT_HISTORY,{sessionId})
      if (!history.ok) throw Error(history.error.message)
      const prompts = history.value.events.flatMap(({event})=>event.type==='turn.started' ? [event.userPrompt] : [])
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain(reject.note)
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
}, 16000)

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { runCli } from '../../cli/entry/index.js'
import { startHarborDaemon } from '../../server/index.js'

it('manages tasks through real CLI, daemon and persistent storage', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-t-'))
  const start = () => startHarborDaemon({ harborHome, wsPort: 0, wsHost: '127.0.0.1' })
  let daemon = await start()
  async function task(...args: string[]) {
    let line = ''
    const code = await runCli(['task', ...args, '--home', harborHome, '--json'], {
      stdout: (s) => (line = s),
      stderr: (s) => (line = s)
    })
    expect(code, line).toBe(0)
    return JSON.parse(line).data
  }
  try {
    const created = await task('create', '--title', 'Audit', '--tags', 'a,b')
    expect(created.tags).toEqual(['a', 'b'])
    const submitted = await task('submit', String(created.id), '--note', 'test report')
    await daemon.shutdown()
    daemon = await start()
    expect((await task('list', '--status', 'needs_me', '--attention', 'review'))[0].id).toBe(
      created.id
    )
    for (const flags of [[], ['--task-version',String(created.version)]]) {
      const rc = await runCli(['task','accept',String(created.id),...flags,'--home',harborHome,'--json'],{
        stdout:()=>{},stderr:()=>{}
      })
      expect(rc).not.toBe(0)
    }
    expect((await task('accept', String(created.id), '--task-version', String(submitted.version))).status).toBe('done')
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
})

it('persists selected research across real Bot conversations and ignores unrelated turns', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-goal-'))
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'fixture.mjs'), plugin)
  const daemon = await startHarborDaemon({ harborHome, wsPort: 0, wsHost: '127.0.0.1' })
  try {
    const client = await connectRpcClient({ harborHome, autoStart: false })
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const owner = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE, {
        name: 'RAG',
        agentKind: 'task-fixture'
      })
      if (!owner.ok) throw Error(owner.error.message)
      const { botId } = owner.value
      const conversation = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {botId})
      if (!conversation.ok) throw Error(conversation.error.message)
      const otherSessionId = conversation.value.sessionId
      const chat = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {
        botId,
        title: 'Research'
      })
      if (!chat.ok) throw Error(chat.error.message)
      const session = chat.value.sessionId
      const goal = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE, {
        action: 'track',
        session,
        fields: { title: 'Knowledge base', description: 'RAG findings', bot: botId }
      })
      if (!goal.ok) throw Error(goal.error.message)
      const id = goal.value.id
      const update = {
        action: 'update',
        id,
        event: 'decision',
        note: 'hybrid',
        author: botId,
        session
      }
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, { ...update, worker: 'missing' })).ok).toBe(
        false
      )
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, update)).ok).toBe(true)
      expect(
        (await rpc.call(RPC_METHOD.AGENT_SEND_TURN, { sessionId: session, content: 'weather?' })).ok
      ).toBe(true)
      const idle = await rpc.call(RPC_METHOD.SESSION_STOP, { sessionId: session })
      if (!idle.ok) throw Error(idle.error.message)
      const archive = await rpc.call(RPC_METHOD.SESSION_ARCHIVE, { sessionId: session })
      if (!archive.ok) throw Error(archive.error.message)
      expect((await rpc.call(RPC_METHOD.TASK_CHANGE, update)).ok).toBe(false)
      expect(
        (await rpc.call(RPC_METHOD.TASK_CHANGE, { action: 'link', session: otherSessionId, id })).ok
      ).toBe(true)
      const result = await rpc.call<TaskContext>(RPC_METHOD.TASK_CONTEXT, {
        action: 'read',
        session: otherSessionId
      })
      if (!result.ok) throw Error(result.error.message)
      expect(result.value.task).toMatchObject({
        id,
        description: 'RAG findings',
        runs: [],
        status: 'in_progress',
        phase: 'tracking'
      })
      expect(result.value.task?.history.map((h) => h.note)).toEqual(['', '', 'hybrid', ''])
      const blocked = await rpc.call<TaskRecord>('task.change', {
        action: 'create', fields: { bot: botId, title: 'fixture sandbox blocked' }
      })
      if (!blocked.ok) throw Error(blocked.error.message)
      await rpc.call('task.change', { action: 'start', id: blocked.value.id })
      await vi.waitFor(async () => {
        const tasks = await rpc.call<TaskRecord[]>('task.list')
        if (!tasks.ok) throw Error(tasks.error.message)
        expect(tasks.value.find(t => t.id === blocked.value.id)).toMatchObject({
          status: 'needs_me', attention: 'failed', runs: [{ error: expect.stringContaining('执行环境拒绝') }]
        })
      }, { timeout: 6500, interval: 200 })
    } finally {
      await rpc.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
})

it('keeps versioned attachments outside SQLite across restart and feedback', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-asset-'))
  const start = () => startHarborDaemon({ harborHome, wsPort: 0, wsHost: '127.0.0.1' })
  let daemon = await start()
  async function task(...args: string[]) {
    let out = ''
    const code = await runCli(['task', ...args, '--home', harborHome, '--json'], {
      stdout: (s) => (out = s),
      stderr: (s) => (out = s)
    })
    expect(code, out).toBe(0)
    return JSON.parse(out).data
  }
  try {
    const file = join(harborHome, 'report.md')
    const content = '# Design\n' + 'large report'.repeat(270000)
    await writeFile(file, content)
    const id = String((await task('create', '--title', 'UI')).id)
    const pack = {
      summary: 'redesign',
      reviewGuide: ['check navigation'],
      limitations: ['desktop'],
      artifacts: [
        { type: 'markdown', title: 'Report', ref: file },
        { type: 'browser', title: 'Preview', url: 'http://localhost:5174' }
      ]
    }
    const first = await task('submit', id, '--delivery', JSON.stringify(pack))
    const ref = first.delivery.artifacts[0].ref
    expect(ref).toMatch(/^artifact:\/\//)
    expect(JSON.stringify(first)).not.toContain('large report')
    await task('reject', id, '--task-version', String(first.version), '--note', 'more detail')
    await writeFile(file, 'updated')
    const next = await task('submit', id, '--delivery', JSON.stringify(pack))
    await daemon.shutdown()
    daemon = await start()
    const conn = await connectRpcClient({ harborHome, autoStart: false })
    if (!conn.ok) throw Error(conn.error.message)
    try {
      const get = (version: number) =>
        conn.value.call<{ data: string }>(RPC_METHOD.TASK_ASSET, { id: Number(id), version, ref })
      const old = await get(first.deliveryVersion)
      if (!old.ok) throw Error(old.error.message)
      expect(Buffer.from(old.value.data, 'base64').toString()).toBe(content)
      expect((await get(next.deliveryVersion)).ok).toBe(false)
      let encoded = ''
      while (encoded.length < old.value.data.length) {
        const chunk = await conn.value.call<{data:string;size:number}>(RPC_METHOD.TASK_ASSET, {
          id:Number(id),version:first.deliveryVersion,ref,offset:encoded.length
        })
        if (!chunk.ok) throw Error(chunk.error.message)
        expect(chunk.value.size).toBe(old.value.data.length)
        expect(chunk.value.data.length).toBeGreaterThan(0)
        expect(chunk.value.data.length).toBeLessThanOrEqual(256*1024)
        encoded += chunk.value.data
      }
      expect(encoded === old.value.data).toBe(true)
      const compact = await conn.value.call<TaskRecord[]>(RPC_METHOD.TASK_LIST, { compact: true })
      expect(compact.ok && compact.value[0]?.delivery).toBeUndefined()
      expect(compact.ok && compact.value[0]).toMatchObject({
        attentionSummary: 'redesign', history: [], runs: []
      })
    } finally {
      await conn.value.close()
    }
  } finally {
    await daemon.shutdown()
    await rm(harborHome, { recursive: true, force: true })
  }
})

it.each([false, true])('syncs a chat decision via Bot CLI without replay (interrupt: %s)', async (interrupt) => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-decision-'))
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, { recursive: true })
  const capture = join(harborHome, 'turn')
  await writeFile(join(dir, 'fixture.mjs'), plugin
    .replace('supportsPty:false','supportsPty:false,supportsInterrupt:true')
    .replace('async sendTurn(userPrompt){', [
      'async sendTurn(userPrompt, options){',
      'if (options?.interrupt && !userPrompt) {',
      "emit({type:'turn.finished',turnId:'turn-1',outcome:'interrupted'})",
      "emit({type:'session.status',status:'idle'})",
      'return {ok:true} }',
      "emit({type:'session.status',status:'running'})"
    ].join('\n'))
    .replace(" emit({type:'message.delta'",
    " await (await import('node:fs/promises')).appendFile(" + JSON.stringify(capture) +
    ",userPrompt); return {ok:true}; emit({type:'message.delta'"))
  const daemon = await startHarborDaemon({ harborHome, wsHost:'127.0.0.1', wsPort:0 })
  const ws = new WebSocket(daemon.metadata.wsUrl)
  ws.binaryType = 'arraybuffer'
  try {
    const client = await connectRpcClient({harborHome,autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const owner = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE,{name:'RD',agentKind:'task-fixture'})
      if (!owner.ok) throw Error(owner.error.message)
      const { botId } = owner.value
      const conversation = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {botId})
      if (!conversation.ok) throw Error(conversation.error.message)
      const session = conversation.value.sessionId
      const task = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE,{
        action:'track', session, fields:{bot:botId,title:'LAN'}
      })
      if (!task.ok) throw Error(task.error.message)
      const id = String(task.value.id)
      vi.stubEnv('HARBOR_BOT_ID',botId)
      vi.stubEnv('HARBOR_BOT_SESSION_ID',session)
      async function cli(sub:string,...args:string[]) {
        let line = ''
        const code = await runCli(['task','decision.'+sub,id,...args,'--home',harborHome,'--json'],{
          stdout:s=>line=s,stderr:s=>line=s
        })
        expect(code,line).toBe(0)
        return JSON.parse(line).data
      }
      await cli('create','--note','部署位置？')
      expect(await cli('list')).toMatchObject([{id:'D1',revision:1}])
      if (ws.readyState !== WebSocket.OPEN) await new Promise(resolve=>ws.addEventListener('open',resolve,{once:true}))
      const decoder = new FrameDecoder()
      function call(method:string, params:unknown) {
        return new Promise<RpcResponse>(resolve=>{
          ws.onmessage = event=>{
            const frames = decoder.push(new Uint8Array(event.data))
            if (!frames.ok) return
            for (const frame of frames.value) if (frame.kind === FRAME_KIND.CTRL_RPC_RES) {
              const response = decodeJsonPayload<RpcResponse>(frame.payload)
              if (response.ok && response.value.id === method) resolve(response.value)
            }
          }
          const encoded = encodeJsonFrame(FRAME_KIND.CTRL_RPC_REQ,{id:method,method,params})
          if (!encoded.ok) throw Error(encoded.error.message)
          ws.send(encoded.value)
        })
      }
      expect((await call(RPC_METHOD.HELLO,{protocolVersion:PROTOCOL_VERSION,token:daemon.token,
        clientKind:'frontend',capabilities:['binary-frames','agent-events-v1']})).error).toBeUndefined()
      expect((await call(RPC_METHOD.AGENT_SEND_TURN,{sessionId:session, content:'D1 确认 本地'})).error).toBeUndefined()
      const status = await call(RPC_METHOD.TASK_CONTEXT,{session,action:'read'})
      expect(status.result).toMatchObject({task:{phase:'processing',discussion:'部署位置？'}})
      const denied = await call(RPC_METHOD.AGENT_APPROVE,{sessionId:session,requestId:'write',decision:'allow'})
      expect(denied.error?.message).toMatch(/D1@1.*decision.list/)
      const summary = await rpc.call(RPC_METHOD.AGENT_READ_SUMMARY,{sessionId:session})
      expect(summary).toMatchObject({ok:true, value:{userPrompt:'D1 确认 本地'}})
      let prompt = await readFile(capture,'utf8')
      let message = prompt.match(/Harbors decision context ([a-f0-9-]+)/)![1]!
      if (interrupt) {
        const stop = await call(RPC_METHOD.AGENT_SEND_TURN,{sessionId:session,content:'',interrupt:true})
        expect(stop.error).toBeUndefined()
        const context = await call(RPC_METHOD.TASK_CONTEXT,{session,action:'read'})
        expect(context.result).toMatchObject({canDiscuss:true,task:{discussion:'部署位置？'}})
        expect(await readFile(capture,'utf8')).toBe(prompt)
        expect((await call(RPC_METHOD.AGENT_SEND_TURN,{sessionId:session,content:'D1 确认 本地'})).error).toBeUndefined()
        const both = await readFile(capture,'utf8')
        expect(both.slice(prompt.length)).not.toContain(message)
        message = both.slice(prompt.length).match(/Harbors decision context ([a-f0-9-]+)/)![1]!
        prompt = both
      }
      const result = await cli('resolve','--decision','D1','--revision','1','--message',message,
        '--quote','D1 确认 本地','--note','本地')
      expect(result.history.at(-1).sourceSeq).toBeGreaterThan(0)
      expect(result.pending).toBeUndefined()
      expect(result.discussion).toBeUndefined()
      expect(result.history.filter((h:{action:string})=>h.action === 'processing')).toHaveLength(interrupt ? 2 : 1)
      expect(await cli('list')).toEqual([])
      expect(await readFile(capture,'utf8')).toBe(prompt)
    } finally {
      vi.unstubAllEnvs()
      await rpc.close()
    }
  } finally {
    ws.close()
    await daemon.shutdown()
    await rm(harborHome,{recursive:true,force:true})
  }
})

it('delivers an asynchronous Worker result to the original Bot after --wait times out', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-wn-'))
  const dir = join(harborHome, 'config', 'agents')
  const project = join(harborHome, 'work')
  await mkdir(dir, {recursive:true})
  await mkdir(project)
  const delayed = plugin
    .replace('supportsPty:false','supportsPty:false,supportsResume:true')
    .replace('emit=listener;', "emit=listener;emit({type:'agent.session_bound',externalSessionId:sessionId,resumable:true});")
    .replace(" emit({type:'message.delta'",
    " if (userPrompt.includes('slow-fixture')) {setTimeout(()=>{emit({type:'turn.finished',turnId,outcome:'completed'});emit({type:'session.status',status:'idle'})},200);return {ok:true}}\n emit({type:'message.delta'")
  await writeFile(join(dir,'fixture.mjs'), delayed)
  const daemon = await startHarborDaemon({harborHome,wsHost:'127.0.0.1',wsPort:0})
  try {
    const client = await connectRpcClient({harborHome,autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const owner = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE,{name:'RD',agentKind:'task-fixture'})
      if (!owner.ok) throw Error(owner.error.message)
      const { botId } = owner.value
      const conversation = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {botId})
      if (!conversation.ok) throw Error(conversation.error.message)
      const parent = conversation.value.sessionId
      const workspace = await rpc.call<{workspaceId:string}>(RPC_METHOD.WORKSPACE_REGISTER,
        {repoPath:project,name:'notifications'})
      if (!workspace.ok) throw Error(workspace.error.message)
      const start = async (initialPrompt:string) => {
        const worker = await rpc.call<SessionRecord>(RPC_METHOD.AGENT_CREATE,{
          workspaceId:workspace.value.workspaceId, agentKind:'task-fixture',
          createdBySessionId:parent, requestId:initialPrompt, initialPrompt
        })
        if (!worker.ok) throw Error(worker.error.message)
        return worker.value.sessionId
      }
      const fast = await start('fast')
      expect(await start('fast')).toBe(fast)
      expect(await rpc.call(RPC_METHOD.WORKER_SET_KEEP_ALIVE,{sessionId:fast,keepAlive:true}))
        .toMatchObject({ok:true,value:{keepAlive:true}})
      expect(await rpc.call(RPC_METHOD.WORKER_GET,{sessionId:fast})).toMatchObject({ok:true,value:{session:{keepAlive:true}}})
      const history=await rpc.call<{dispatchId:string}[]>(RPC_METHOD.WORKER_DISPATCHES,{sessionId:fast})
      if(!history.ok)throw Error(history.error.message)
      expect(history.value).toHaveLength(1)
      const first=history.value[0]!.dispatchId
      expect(await rpc.call(RPC_METHOD.WORKER_SEND,{sessionId:fast,content:'again',fromBotSession:'wrong'}))
        .toMatchObject({ok:false})
      const follow={sessionId:fast,content:'again',fromBotSession:parent,requestId:'again'}
      const sent=await rpc.call<{dispatchId:string}>(RPC_METHOD.WORKER_SEND,follow)
      if(!sent.ok)throw Error(sent.error.message)
      expect(await rpc.call(RPC_METHOD.WORKER_SEND,follow)).toMatchObject({ok:true,value:{dispatchId:sent.value.dispatchId}})
      expect(await rpc.call(RPC_METHOD.WORKER_READ,{dispatchId:first,fromBotSession:parent}))
        .toMatchObject({ok:true,value:{dispatch:{status:'completed'},summary:{userPrompt:'fast'}}})
      const consumed = await rpc.call(RPC_METHOD.AGENT_WAIT_TURN,
        {sessionId:fast,fromBotSession:parent,afterSeq:0,timeoutMs:500})
      expect(consumed.ok).toBe(true)
      const asleep = await rpc.call(RPC_METHOD.AGENT_HIBERNATE,{sessionId:parent})
      expect(asleep).toMatchObject({ok:true,value:{session:{status:'dormant'}}})
      const task=await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE,{
        action:'track',session:parent,fields:{bot:owner.value.botId,title:'Worker results'}})
      if(!task.ok)throw Error(task.error.message)
      const taskId=task.value.id
      const wrong=await rpc.call(RPC_METHOD.WORKER_START,{parentSessionId:parent,taskId:taskId+1,
        workspaceId:workspace.value.workspaceId,agentKind:'task-fixture',initialPrompt:'wrong'})
      expect(wrong).toMatchObject({ok:false})
      const slow = await start('slow-fixture')
      const current = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET, {sessionId:parent})
      expect(current).toMatchObject({ok:true,value:{status:'dormant',execution:{status:'running',sessionId:slow}}})
      const submit={action:'submit',id:taskId,note:'verified'}
      expect(await rpc.call(RPC_METHOD.TASK_CHANGE,submit)).toMatchObject({
        ok:false,error:{message:expect.stringContaining('Worker')}})
      const timeout = await rpc.call(RPC_METHOD.AGENT_WAIT_TURN,
        {sessionId:slow,fromBotSession:parent,afterSeq:0,timeoutMs:10})
      expect(timeout).toMatchObject({ok:false,error:{code:'TIMEOUT'}})
      await vi.waitFor(async () => {
        const result = await rpc.call<{events:AgentEventEnvelope[]}>(RPC_METHOD.AGENT_HISTORY,{sessionId:parent})
        if (!result.ok) throw Error(result.error.message)
        const turns = result.value.events.flatMap(({event}) => event.type === 'turn.started' ? [event] : [])
        expect(turns).toHaveLength(1)
        expect(turns[0]?.workerNotice).toMatchObject({worker:slow,outcome:'completed'})
        expect(turns[0]?.userPrompt).toBeUndefined()
      },{timeout:4500,interval:100})
      const tasks=await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST,{compact:true,selected:taskId})
      if(!tasks.ok)throw Error(tasks.error.message)
      expect(tasks.value.find(t=>t.id===taskId)?.workerRuns).toMatchObject([
        {worker:slow,status:'completed',count:1,blocked:false}])
      expect(tasks.value.find(t=>t.id===taskId)?.history.some(h=>h.action==='workerTurn')).toBe(true)
      await vi.waitFor(async () => {
        const list = await rpc.call<TaskRecord[]>(RPC_METHOD.TASK_LIST)
        if (!list.ok) throw Error(list.error.message)
        expect(list.value.find(t=>t.id===taskId)?.phase).toBe('tracking')
      }, {timeout:3500})
      expect(await rpc.call(RPC_METHOD.TASK_CHANGE,submit)).toMatchObject({ok:true,value:{attention:'review'}})
      expect(await rpc.call(RPC_METHOD.WORKER_SEND,{sessionId:slow,content:'again',fromBotSession:parent}))
        .toMatchObject({ok:false,error:{code:'CONFLICT'}})
    } finally { await rpc.close() }
  } finally {
    await daemon.shutdown()
    await rm(harborHome,{recursive:true,force:true})
  }
},8000)
