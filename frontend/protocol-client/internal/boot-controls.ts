import type { AgentHistoryPage } from '@harbor/contracts'

export async function review(method:string,p:{sessionId:string;requestId:string;decision:string},snapshot:(id:string)=>Promise<unknown>,active:()=>boolean){
 const prefix=location.host+'\n'+method+'\n'
 if(method!=='agent.approve'){
 const fields = JSON.stringify(p)
 const names = ['model','agent','speed','safetyMode','nativeLaunchMode','permissions','sandboxMode','configId','approvalPolicy','codexNetwork'].filter(k=>fields.includes('"'+k+'":'))
 return confirm(prefix+'修改配置 / Change configuration: '+names.join(', ')+'\n可能改变运行权限 · May change execution rights. Values hidden.')
 }
 const {sessionId,requestId,decision}=p
 if(!['allow','deny'].includes(decision)||![sessionId,requestId].every(v=>typeof v==='string' && /^[\w.:/-]{1,256}$/.test(v)))return false
 async function current(){
 const page=await snapshot(sessionId) as AgentHistoryPage
 if(page.sessionId!==sessionId)throw Error('session')
 const item=page.pendingApprovals?.find(e=>e.sessionId===sessionId && e.event.type==='approval.requested' && e.event.requestId===requestId)
 if(!item || item.event.type!=='approval.requested')throw Error('expired')
 return {key:JSON.stringify(item),summary:[item.event.action,item.event.title].join(' · ').replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,180)}
 }
 try{
 const first=await current()
 if(!active()||!confirm(prefix+(decision==='allow'?'允许 ALLOW':'拒绝 DENY')+'\nSession: '+sessionId+'\nRequest: '+requestId+'\n'+first.summary))return false
 return (await current()).key===first.key
 }catch{return false}
}

export function recover(code:number|undefined){
 if(![1006,1012,1013].includes(Number(code)))return
 try{
 const key='harbor.boot.retry'
 const n=Number(sessionStorage.getItem(key))
 if(!(n>=0 && n<5))return
 sessionStorage.setItem(key,String(n+1))
 const retry=()=>location.reload()
 window.addEventListener('online',retry,{once:true})
 setTimeout(retry,1500*2**n)
 }catch{}
}
