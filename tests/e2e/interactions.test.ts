import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runCli } from '../../cli/entry/index.js'
import { connectRpcClient } from '../../cli/rpc-client/index.js'
import { startHarborDaemon } from '../../server/index.js'
import { FRAME_KIND, FrameDecoder, PROTOCOL_VERSION, decodeJsonPayload, encodeJsonFrame,
  RPC_METHOD, type BotRecord, type RpcResponse, type SessionRecord, type TaskRecord } from '../../contracts/index.js'
import { plugin } from './task-fixture.js'

it('uses the session CLI and authenticated workbench for standalone and linked cards', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-cards-'))
  const dir = join(harborHome, 'config', 'agents')
  await mkdir(dir, {recursive:true})
  await writeFile(join(dir, 'fixture.mjs'), plugin)
  const daemon = await startHarborDaemon({harborHome, wsHost:'127.0.0.1', wsPort:0})
  const ws = new WebSocket(daemon.metadata.wsUrl)
  ws.binaryType = 'arraybuffer'
  try {
    const client = await connectRpcClient({harborHome, autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    const rpc = client.value
    try {
      const owner = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE,{name:'Cards',agentKind:'task-fixture'})
      if (!owner.ok) throw Error(owner.error.message)
      const { botId } = owner.value
      const conversation = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION, {botId})
      if (!conversation.ok) throw Error(conversation.error.message)
      const sessionId = conversation.value.sessionId
      vi.stubEnv('HARBOR_SESSION_ID', sessionId)
      async function request(...args: string[]) {
        let line = ''
        const status = await runCli(['session','request',...args,'--home',harborHome,'--json'], {
          stdout: s => line=s, stderr: s => line=s
        })
        expect(status,line).toBe(0)
        return JSON.parse(line).data.requestId as string
      }
      async function card() {
        const result = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET, {sessionId})
        if (!result.ok) throw Error(result.error.message)
        return result.value.interaction
      }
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
      const first = await request('--question','Which project?')
      expect(await rpc.call(RPC_METHOD.SESSION_ARCHIVE,{sessionId})).toMatchObject({ok:false,error:{code:'CONFLICT'}})
      expect(await card()).toMatchObject({id:first, kind:'confirm'})
      const reply = (requestId:string,action:string,note='') =>
        call(RPC_METHOD.SESSION_RESPOND, {sessionId,requestId,action,note})
      expect(await rpc.call(RPC_METHOD.SESSION_RESPOND, {sessionId,requestId:first,action:'confirm',note:'x'})).toMatchObject({ok:false})
      expect((await reply(first,'discuss','Why?')).error).toBeUndefined()
      expect((await card())?.id).toBe(first)
      const next = await request('--question','Where?', '--replace',first)
      expect((await reply(first,'confirm','stale')).error).toBeTruthy()
      expect((await reply(next,'confirm','Here')).error).toBeUndefined()
      expect(await card()).toBeUndefined()
      const review = await request('--review', 'Ready')
      expect(await rpc.call(RPC_METHOD.SESSION_ARCHIVE,{sessionId})).toMatchObject({ok:false,error:{code:'CONFLICT'}})
      expect((await reply(review,'reject','Fix the layout')).error).toBeUndefined()
      const second = await request('--review','Fixed')
      expect((await reply(second,'accept')).error).toBeUndefined()
      expect((await reply(second,'accept')).error).toBeTruthy()
      expect(await rpc.call(RPC_METHOD.TASK_LIST)).toMatchObject({ok:true,value:[]})
      const tracked = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE,{
        action:'track',session:sessionId,fields:{bot:botId,title:'Linked'}
      })
      if (!tracked.ok) throw Error(tracked.error.message)
      const old = await request('--question','Pick one','--choices', JSON.stringify([{question:'Which?',options:['A','B']}]))
      const q = await request('--question','Updated','--replace',old,'--choices', JSON.stringify([{question:'Which?',options:['C','D']}]))
      expect((await reply(old,'confirm','stale')).error).toBeTruthy()
      expect(await card()).toMatchObject({id:q,kind:'confirm'})
      expect((await call(RPC_METHOD.SESSION_RESPOND,{sessionId,requestId:q,action:'confirm',selections:[1]})).error).toBeUndefined()
      await vi.waitFor(async () => {
        expect(await rpc.call(RPC_METHOD.TASK_LIST)).toMatchObject({ok:true,value:[{phase:'tracking'}]})
      },{timeout:7000})
      const done = await request('--review','Finished')
      expect(await rpc.call(RPC_METHOD.SESSION_ARCHIVE,{sessionId})).toMatchObject({ok:false,error:{code:'CONFLICT'}})
      expect((await reply(done,'accept')).error).toBeUndefined()
      expect(await rpc.call(RPC_METHOD.TASK_LIST)).toMatchObject({ok:true,value:[{status:'done'}]})
      expect(await card()).toBeUndefined()
    } finally { await rpc.close() }
  } finally {
    ws.close()
    vi.unstubAllEnvs()
    await daemon.shutdown()
    await rm(harborHome,{recursive:true,force:true})
  }
}, 20000)

it('keeps a legacy review on the original conversation without starting a replacement thread', async () => {
  const harborHome = await mkdtemp(join(tmpdir(), 'hb-review-upgrade-'))
  const start = () => startHarborDaemon({harborHome, wsHost:'127.0.0.1', wsPort:0})
  const connect = async () => {
    const client = await connectRpcClient({harborHome, autoStart:false})
    if (!client.ok) throw Error(client.error.message)
    return client.value
  }
  const dir = join(harborHome,'config','agents')
  await mkdir(dir, {recursive:true})
  await writeFile(join(dir,'fixture.mjs'),plugin)
  let daemon = await start()
  let rpc = await connect()
  try {
    const bot = await rpc.call<BotRecord>(RPC_METHOD.BOT_CREATE,{name:'Legacy',agentKind:'task-fixture'})
    if (!bot.ok) throw Error(bot.error.message)
    const {botId} = bot.value
    const chat = await rpc.call<SessionRecord>(RPC_METHOD.BOT_CREATE_SESSION,{botId})
    if (!chat.ok) throw Error(chat.error.message)
    const sessionId = chat.value.sessionId
    expect(await rpc.call(RPC_METHOD.AGENT_SEND_TURN,{sessionId, content:'original conversation'})).toMatchObject({ok:true})
    const task = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE,{
      action:'track',session:sessionId,fields:{bot:botId,title:'Keep delivery'}
    })
    if (!task.ok) throw Error(task.error.message)
    const submitted = await rpc.call<TaskRecord>(RPC_METHOD.TASK_CHANGE,{
      action:'submit',id:task.value.id,author:botId,session:sessionId,
      note:JSON.stringify({summary:'Original delivery',reviewGuide:['Inspect preview'],
        artifacts:[{type:'browser',title:'Preview',url:'http://localhost:5174'}]})
    })
    if (!submitted.ok) throw Error(submitted.error.message)
    const before = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET,{sessionId})
    if (!before.ok) throw Error(before.error.message)
    expect(before.value.interaction?.kind).toBe('review')
    await rpc.close()
    await daemon.shutdown()
    const {DatabaseSync} = await import('node:sqlite')
    const db = new DatabaseSync(join(harborHome,'data','state.db'))
    db.exec("ALTER TABLE bots ADD COLUMN main_session_id TEXT NOT NULL DEFAULT ''")
    db.prepare('UPDATE bots SET main_session_id=? WHERE bot_id=?').run(sessionId,botId)
    db.prepare('UPDATE sessions SET bot_id=NULL WHERE session_id=?').run(sessionId)
    db.close()
    daemon = await start()
    rpc = await connect()
    const after = await rpc.call<SessionRecord>(RPC_METHOD.SESSION_GET,{sessionId})
    if (!after.ok) throw Error(after.error.message)
    expect(after.value).toMatchObject({sessionId,botId,status:'exited',interaction:before.value.interaction})
    expect(after.value.capabilities).not.toContain('archive')
    expect(await rpc.call(RPC_METHOD.SESSION_ARCHIVE,{sessionId})).toMatchObject({ok:false})
    expect(await rpc.call(RPC_METHOD.AGENT_SEND_TURN,{sessionId,content:'new thread'})).toMatchObject({ok:false})
    expect(await rpc.call(RPC_METHOD.TASK_LIST)).toMatchObject({value:[{id:task.value.id,linked:[sessionId],attention:'review'}]})
  } finally {
    await rpc.close()
    await daemon.shutdown()
    await rm(harborHome,{recursive:true,force:true})
  }
}, 20000)
