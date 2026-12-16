import { randomUUID } from 'node:crypto'
import { CHAT_ATTACHMENT_LIMITS, createHarborError, RPC_METHOD, type RpcResponse } from '@harbor/contracts'
import type { StoredQueue } from '@harbor/core'
import { rpcErr, rpcOk, type DispatcherContext, type RpcCallContext } from './rpc-helpers.js'

type Send = (id: string, params: Record<string, unknown>, beforeSend?: () => boolean) => Promise<RpcResponse>

export function createQueueHandler(ctx: DispatcherContext, send: Send) {
  const { queues, queueTurn, sessionService, tasks, interactions, attachments, admitBusiness } = ctx.deps
  let closed = false
  const active = new Set<string>()
  function target(id: string) {
    const session = sessionService.getSession(id)
    const parent = session?.createdBySessionId || id
    const binding = tasks?.notificationState(parent).binding ?? ''
    const waiting = [id, parent].some(key => interactions?.pending(key) || tasks?.readOnly(key) ||
      ctx.deps.agentSupervisor.pendingApprovalCount(key))
    const blocked = waiting ||
      tasks?.list().some(t => t.linked?.includes(parent) &&
        (t.phase === 'queued' || (parent === id && t.phase === 'running') || t.attention === 'approval'))
    return { session, binding, blocked, waiting }
  }

  async function drain(id: string) {
    if (!queues || !queueTurn || closed || active.has(id)) return
    const q = queues.get(id)
    const item = q.items[0]
    if (!item || q.paused || q.sending) return
    const { session, binding, blocked } = target(id)
    const turn = queueTurn(id)
    function pause(reason: StoredQueue['paused']) {
      q.paused = reason
      queues!.put(id, q)
    }
    if (!session || session.management === 'archived' || binding !== q.binding) return pause('changed')
    if (session.status === 'error' || session.status === 'exited') return pause('failed')
    if (blocked || !['idle', 'dormant'].includes(session.status)) return
    if (q.afterSeq !== undefined && turn.seq <= q.afterSeq) return pause('unknown')
    if (turn.seq && !turn.outcome) return pause('unknown')
    if (turn.outcome && turn.outcome !== 'completed' && q.acceptedSeq !== turn.seq &&
        !(q.insertSeq === turn.seq && turn.outcome === 'interrupted')) return pause('failed')
    const params = { sessionId: id, content: item.content, requestId: item.id,
      attachments: item.attachments.map(({id}) => ({id})) }
    active.add(id)
    q.sending = item.id
    queues.put(id, q)
    let release
    let response: RpcResponse | undefined
    try {
      release = admitBusiness?.(RPC_METHOD.AGENT_SEND_TURN, params)
      response = await send(item.id, params, () => {
        if (closed) return false
        const now = target(id)
        return !now.blocked && now.binding === binding && now.session?.management !== 'archived' &&
          !!now.session && ['idle', 'dormant'].includes(now.session.status) && queueTurn(id).seq === turn.seq
      })
    } finally {
      release?.()
      active.delete(id)
      if (!closed && sessionService.getSession(id)) {
        const latest = queues.get(id)
        if (latest.sending === item.id) {
          delete latest.sending
          if (response && !response.error) {
            latest.items.shift()
            latest.afterSeq = turn.seq
            delete latest.insertSeq
          } else {
            latest.paused = !response || ['OUTCOME_UNKNOWN', 'TIMEOUT'].includes(response.error?.code ?? '')
              ? 'unknown' : 'failed'
          }
          queues.put(id, latest)
        }
      }
    }
  }

  const timer = queues && setInterval(() => {
    for (const id of queues.pending()) void drain(id).catch(() => console.warn('Queue delivery failed', id))
  }, 600)
  timer?.unref()

  async function handle({ id, params: p, conn }: RpcCallContext) {
    const sid = p.sessionId
    const error = (message: string) => rpcErr(id, createHarborError('CONFLICT', message))
    if (!queues || !queueTurn || typeof sid !== 'string' || conn.transport !== 'ws' ||
        !(conn.clientKind === 'frontend' || conn.multiHost)) return error('Queue unavailable')
    const session = sessionService.getSession(sid)
    if (!session || session.agentMode !== 'structured' || session.management === 'archived')
      return error('Session unavailable')
    const q = queues.get(sid)
    const reply = () => rpcOk(id, { items: q.items, version: q.version, paused: q.paused,
      sending: q.sending, turn: queueTurn(sid).seq })
    if (p.action === 'list') return reply()
    if (!['idle', 'running', 'waiting_input', 'waiting_approval', 'dormant'].includes(session.status) &&
        ['add', 'insert', 'resume'].includes(String(p.action))) return error('Session unavailable')
    if (q.sending || active.has(sid) || p.version !== q.version) return error('队列已变化，请核对后重试')
    const index = q.items.findIndex(item => item.id === p.id)
    const item = q.items[index]
    const content = typeof p.content === 'string' ? p.content.trim() : ''
    const insert = p.action === 'insert'
    if (Buffer.byteLength(content) > 32000) return error('消息过长')
    if ((p.action === 'add' || insert || p.action === 'edit') &&
        Buffer.byteLength(JSON.stringify(q.items)) + Buffer.byteLength(JSON.stringify(content)) -
          (p.action === 'edit' && item ? Buffer.byteLength(JSON.stringify(item.content)) : 0) > 512 * 1024)
      return error('队列内容过长')
    if (p.action === 'delete' && item) {
      q.items.splice(index, 1)
    } else if (p.action === 'edit' && item && (content || item.attachments.length)) {
      item.content = content
    } else if (p.action === 'move' && item && typeof p.to === 'number' &&
        Number.isInteger(p.to) && p.to >= 0 && p.to < q.items.length) {
      q.items.splice(index, 1)
      q.items.splice(p.to, 0, item)
    } else if (p.action === 'resume' && q.paused && q.items.length) {
      if (q.binding !== target(sid).binding) return error('任务关联已改变，请核对后重新发送')
      const turn = queueTurn(sid)
      if (turn.outcome) q.acceptedSeq = turn.seq
      delete q.afterSeq
      delete q.paused
    } else if (p.action === 'pause') {
      q.paused = 'stopped'
    } else if (p.action === 'add' || insert) {
      const { binding, waiting } = target(sid)
      const turn = queueTurn(sid)
      if (q.items.length && binding !== q.binding) return error('任务关联已改变')
      if (insert && (q.paused || waiting || p.turn !== turn.seq ||
          !turn.seq || turn.outcome || session.status !== 'running' || ctx.denied(id, sid, 'interrupt')))
        return error('当前轮次已改变或正在等待处理')
      if (!q.items.length) {
        q.binding = binding
        delete q.afterSeq
        delete q.acceptedSeq
      }
      if (insert && item) {
        q.items.splice(index, 1)
        q.items.unshift(item)
      } else {
        const refs = p.attachments ?? []
        if (p.id !== undefined || !Array.isArray(refs) || (!refs.length && !content) ||
            refs.length > CHAT_ATTACHMENT_LIMITS.count || q.items.length >= 32) return error('消息无效或队列已满')
        const files = refs.map(ref => typeof ref?.id === 'string' ? attachments?.read(sid, ref.id)?.meta : undefined)
        if (files.some(f => !f || !(f.kind === 'image' ? session.attachmentCapabilities?.images : session.attachmentCapabilities?.files)) ||
            new Set(files.map(f => f?.id)).size !== files.length ||
            files.reduce((n, f) => n + (f?.size ?? 0), 0) > CHAT_ATTACHMENT_LIMITS.total) return error('附件不可用')
        const message = { id: randomUUID(), content, attachments: files.map(f => f!) }
        if (insert) q.items.unshift(message)
        else q.items.push(message)
      }
      if (insert) {
        q.insertSeq = turn.seq
        q.stopSeq = turn.seq
        queues.put(sid, q)
        active.add(sid)
        try {
          const result = await send(id, { sessionId: sid, content: '', interrupt: true })
          if (result.error) {
            delete q.insertSeq
            delete q.stopSeq
            q.paused = 'failed'
            queues.put(sid, q)
          }
        } catch {
          if (!closed) {
            q.paused = 'unknown'
            queues.put(sid, q)
          }
        } finally { active.delete(sid) }
        return reply()
      }
    } else return error('队列操作无效')
    if (!q.items.length) {
      delete q.paused
      delete q.insertSeq
    }
    queues.put(sid, q)
    return reply()
  }

  return { handle, dispose() { closed = true; clearInterval(timer) } }
}
