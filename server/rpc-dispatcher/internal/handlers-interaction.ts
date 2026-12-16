import {
  createHarborError, pendingDecisions, RPC_METHOD, SessionRequestSchema, SessionResponseSchema,
  type SessionInteraction, type TaskRecord
} from '@harbor/contracts'
import { interactionAnswer } from '@harbor/core'
import { rpcErr, rpcOk, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

// Project an existing work request into the same dock. Never create a second
// outstanding question or review when a task page is also open.
export function workCard(work: TaskRecord | undefined, session: string): SessionInteraction | undefined {
  if (!work || work.archived || !work.linked?.includes(session)) return
  const prefix = 'work-' + work.id + '-'
  const open = pendingDecisions(work)
  if (open.length && open.every(d => d.session === session)) {
    return { id: prefix + open.map(d => d.id + '@' + d.revision).join('-'), kind: 'confirm',
      text: work.pending ?? work.discussion!,
      checkpoint: work.checkpoint, choices: open.flatMap(d => d.choice ?? []),
      busy: work.phase === 'processing' || !!work.runs.some(r => !r.end || r.uncertain) }
  }
  const delivery = work.delivery
  if (work.attention === 'review' &&
      (work.history.findLast(h => h.action === 'submit')?.session ??
       (work.linked.length === 1 ? work.linked[0] : undefined)) === session) {
    const id = prefix + 'v' + work.deliveryVersion
    if (!delivery) return { id, kind: 'review', missingDelivery: true, text: '缺少交付材料，请打回补充。' }
    return { id, kind: 'review', version: work.deliveryVersion, commit: delivery.commit,
      text: [delivery.summary, delivery.criteria,
        ...delivery.changes?.map(c => c.projectName + ' · ' + c.commit) ?? [], ...delivery.reviewGuide ?? [],
        ...delivery.artifacts?.map(a => a.title + ('url' in a ? ' · ' + a.url : '')) ?? [],
        ...delivery.limitations ?? []].filter(Boolean).join('\n') }
  }
}

export function createInteractionHandlers(ctx: DispatcherContext, agents: RpcMethodTable): RpcMethodTable {
  const { interactions, sessionService, agentSupervisor, tasks, eventBus } = ctx.deps
  const unavailable = (id: string, message: string) => rpcErr(id, createHarborError('CONFLICT', message))
  function notify(sessionId: string) {
    const session = sessionService.getSession(sessionId)
    if (session) eventBus.publish({kind:'session', payload:{type:'session.updated', session}})
  }
  return {
    [RPC_METHOD.SESSION_REQUEST]: ({ id, conn, params }) => {
      if (conn.transport !== 'unix' || conn.clientKind !== 'cli')
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Only a local session can request input'))
      const input = SessionRequestSchema.parse(params)
      const { sessionId, kind, text, choices } = input
      const session = sessionService.getSession(sessionId)
      if (!interactions || !session || session.agentMode !== 'structured' || session.management === 'archived')
        return unavailable(id, '需要有效的会话')
      try {
        const work = tasks?.list().find(t => t.linked?.includes(sessionId))
        let requestId: string
        if (work && tasks) {
          if (work.bot !== session.botId || interactions.pending(sessionId))
            throw Error('请在原会话修改待确认事项')
          const owner = {id:work.id, session:sessionId, author:work.bot}
          const open = pendingDecisions(work)
          if (input.replace && (kind !== 'confirm' || open.length !== 1 ||
              workCard(work, sessionId)?.id !== input.replace))
            throw Error('请核对原会话和待确认事项版本，每次只能修改一个问题')
          const updated = tasks.command(input.replace
            ? {...owner, action:'update', event:'revised', decision:open[0]!.id,
              revision:open[0]!.revision, note:text, choices}
            : kind === 'review'
            ? {...owner, action:'submit', note:JSON.stringify({summary:text})}
            : {...owner, action:'update', event:'question', note:text, choices})
          requestId = workCard(updated, sessionId)!.id
        } else {
          requestId = interactions.request(input)
        }
        notify(sessionId)
        return rpcOk(id, {requestId})
      } catch (error) { return unavailable(id, (error as Error).message) }
    },
    [RPC_METHOD.SESSION_RESPOND]: async call => {
      const { id, conn } = call
      if (conn.transport !== 'ws' || (conn.clientKind !== 'frontend' && !conn.multiHost))
        return rpcErr(id, createHarborError('UNAUTHORIZED', '请在工作台处理会话请求'))
      const input = SessionResponseSchema.parse(call.params)
      const { sessionId, action, note, selections } = input
      const session = sessionService.getSession(sessionId)
      if (!interactions || !session || session.management === 'archived' ||
          !['idle','dormant','waiting_input'].includes(session.status) || agentSupervisor.pendingApprovalCount(sessionId))
        return unavailable(id, '请先结束当前轮次或处理工具授权')
      const send = async (content: string, discussionOnly: boolean) => {
        const result = await agents[RPC_METHOD.AGENT_SEND_TURN]!({
          ...call, interactionReply:true, params: { sessionId, content, discussionOnly }
        })
        if (result.error) throw Error(result.error.message)
      }
      try {
        const work = tasks?.list().find(t => t.linked?.includes(sessionId))
        if (work && tasks) {
          const card = workCard(work, sessionId)
          if (!card) throw Error('请求已变更')
          interactionAnswer(card, input)
          const target = { id:work.id, version:work.version }
          if (action === 'discuss') {
            tasks.discussionSession({...target, action:'ask', note})
            await send(note!, true)
          } else if (card.kind === 'review') {
            tasks.command({...target, action:action === 'accept' ? 'accept' : 'reject', note,
              commit:action === 'accept' ? card.commit : undefined})
          } else {
            tasks.command({...target, action:'answer', note, selections,
              verdict:card.checkpoint ? (action === 'confirm' ? 'approve' : 'revise') : undefined})
          }
        } else {
          await interactions.respond(input, send)
        }
        return rpcOk(id,{ok:true})
      } catch (error) { return unavailable(id, (error as Error).message) }
      finally { notify(sessionId) }
    }
  }
}
