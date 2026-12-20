import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function writeTrustedSingleFilePlugin(
  agentsDir: string,
  fileName: string,
  source: string
): Promise<string> {
  await mkdir(agentsDir, { recursive: true })
  const filePath = join(agentsDir, fileName)
  await writeFile(filePath, source, 'utf8')
  const sha256 = createHash('sha256').update(source, 'utf8').digest('hex')
  const stemId = fileName.replace(/\.(?:mjs|js)$/i, '')
  const trustedPath = join(dirname(agentsDir), 'trusted-plugins.json')
  await writeFile(
    trustedPath,
    JSON.stringify({ version: 1, plugins: { [stemId]: { sha256, source: 'single-file' } } }, null, 2),
    { encoding: 'utf8', mode: 0o600 }
  )
  return filePath
}

export const plugin = `
const manifest={kind:'task-fixture',displayName:'Fixture',description:'offline',defaultCommand:'node',supportsStructured:true,supportsPty:false}
const modes=['plan','default','accept-edits','auto','bypass']
const safetyCapabilities={supportedModes:modes,enforce:true}
export default {apiVersion:1,manifest,createAdapter(){
 return {kind:manifest.kind,manifest,supportsStructured:true,safetyCapabilities,async spawnStructured({sessionId}){
 let emit
 let currentMode='default'
 const configOptions=()=>[{id:'mode',name:'Mode',type:'select',currentValue:currentMode,options:modes.map(v=>({value:v,name:v}))}]
 return {ok:true,value:{sessionId,agentKind:manifest.kind,safetyCapabilities,stop:async()=>({ok:true}),onEvent(listener){emit=listener;return ()=>{}},
 async setConfigOption(id,value){
 if(id!=='mode'||!modes.includes(value)) return {ok:false,error:{code:'INVALID_ARGUMENT',message:'unsupported mode'}}
 currentMode=value
 const opts=configOptions()
 emit?.({type:'config.updated',options:opts})
 return {ok:true,value:opts}
 },
 async sendTurn(userPrompt){
 const turnId='turn-1'
 emit({type:'turn.started',turnId,userPrompt})
 if(userPrompt.includes('fixture sandbox blocked')){
   emit({type:'tool.started',turnId,toolCallId:'cmd',toolName:'shell',inputSummary:'demo'})
   emit({type:'tool.finished',turnId,toolCallId:'cmd',ok:false,outputSummary:'sandbox-exec: sandbox_apply: Operation not permitted'})
 }
 emit({type:'message.delta',turnId,messageId:'1',role:'assistant',delta:userPrompt.includes('fixture goal')?JSON.stringify({summary:'delivered',artifact:'report',evidence:['example'],verification:'checked',risks:'none'}):'missing goal'})
 emit({type:'turn.finished',turnId,outcome:'completed'})
 emit({type:'session.status',status:'idle'})
 return {ok:true}
 }}}
 }}
}}
`
