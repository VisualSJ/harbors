export const plugin = `
const manifest={kind:'task-fixture',displayName:'Fixture',description:'offline',defaultCommand:'node',supportsStructured:true,supportsPty:false}
export default {apiVersion:1,manifest,createAdapter(){
 return {kind:manifest.kind,manifest,supportsStructured:true,async spawnStructured({sessionId}){
 let emit
 return {ok:true,value:{sessionId,agentKind:manifest.kind,stop:async()=>({ok:true}),onEvent(listener){emit=listener;return ()=>{}},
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
