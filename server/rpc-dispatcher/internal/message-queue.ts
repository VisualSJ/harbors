import { randomUUID } from 'node:crypto'
import {
  CHAT_ATTACHMENT_LIMITS,
  createHarborError,
  RPC_METHOD,
  type ChatAttachmentMeta,
  type RpcResponse,
  type SessionQueueSnapshot,
  type TraceContext
} from '@harbor/contracts'
import type { StoredQueue } from '@harbor/core'
import { endpoint } from './requests.js'
import {
  asNonEmptyString,
  resolveEffectiveSessionTier,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext
} from './rpc-helpers.js'

type Send = (id: string, params: Record<string, unknown>, beforeSend?: () => boolean) => Promise<RpcResponse>

export const MAX_QUEUE_ITEM_BYTES = 512 * 1024
export const MAX_QUEUE_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_QUEUE_ITEMS = 32
const MAX_DELIVERED_CLIENT_IDS = 32

export function createQueueHandler(ctx: DispatcherContext, send: Send) {
  const { queues, queueTurn, sessionService, attachments, admitBusiness } = ctx.deps
  let closed = false
  const active = new Set<string>()
  const scheduled = new Set<string>()
  const tracesByItem = new Map<string, TraceContext>()

  function target(id: string) {
    const session = sessionService.getSession(id)
    const parent = session?.createdBySessionId || id
    const waiting = [id, parent].some((key) => Boolean(ctx.deps.agentSupervisor.pendingApprovalCount(key)))
    return { session, blocked: waiting, waiting }
  }

  function snapshotOf(sid: string, q: StoredQueue = queues!.get(sid)): SessionQueueSnapshot {
    return {
      items: q.items,
      version: q.version,
      ...(q.paused ? { paused: q.paused } : {}),
      ...(q.sending ? { sending: q.sending } : {}),
      turn: queueTurn!(sid).seq
    }
  }

  function saveAndPublish(sid: string, q: StoredQueue): SessionQueueSnapshot {
    queues!.put(sid, q)
    const snapshot = snapshotOf(sid, q)
    ctx.deps.eventBus?.publish({
      kind: 'queue',
      payload: { type: 'queue.updated', sessionId: sid, queue: snapshot }
    })
    return snapshot
  }

  function publishSnapshot(sid: string): SessionQueueSnapshot | undefined {
    if (!queues || !queueTurn) return undefined
    const snapshot = snapshotOf(sid)
    ctx.deps.eventBus?.publish({
      kind: 'queue',
      payload: { type: 'queue.updated', sessionId: sid, queue: snapshot }
    })
    return snapshot
  }

  function scheduleDrain(id: string) {
    if (!queues || !queueTurn || closed || scheduled.has(id)) return
    scheduled.add(id)
    queueMicrotask(() => {
      scheduled.delete(id)
      if (closed) return
      void drain(id).catch(() => console.warn('Queue delivery failed', id))
    })
  }

  function hasClientMessageIdBeenDelivered(sid: string, q: StoredQueue, clientMessageId: string): boolean {
    if (q.items.some((it) => it.clientMessageId === clientMessageId)) return true
    if (q.deliveredClientIds?.includes(clientMessageId)) return true
    const listEvents = ctx.deps.agentSupervisor.listAgentEvents
    if (typeof listEvents === 'function') {
      const lastSeq = ctx.deps.agentSupervisor.lastAgentSeq?.(sid) ?? 0
      const fromSeq = Math.max(0, lastSeq - 64)
      const recentEvents = listEvents(sid, fromSeq)
      for (const env of recentEvents) {
        if (env.event.type === 'turn.started' && env.event.clientMessageId === clientMessageId) {
          const turnId = env.event.turnId
          const failedTurn = recentEvents.some(
            (later) =>
              later.seq > env.seq &&
              later.event.type === 'turn.finished' &&
              later.event.turnId === turnId &&
              later.event.outcome === 'failed'
          )
          if (!failedTurn) return true
        }
      }
    }
    return false
  }

  async function drain(id: string) {
    if (!queues || !queueTurn || closed || active.has(id)) return
    if (sessionService.isTransitioning?.(id)) return
    const q = queues.get(id)
    const item = q.items[0]
    if (!item || q.paused || q.sending) return
    const { session, blocked } = target(id)
    const turn = queueTurn(id)
    function pause(reason: StoredQueue['paused']) {
      q.paused = reason
      saveAndPublish(id, q)
    }
    if (!session || session.management === 'archived') return pause('changed')
    const canSendOnError = session.status === 'error' && Boolean(session.capabilities?.includes('send'))
    if (session.status === 'exited' || (session.status === 'error' && !canSendOnError)) return pause('failed')
    if (session.status === 'error' && q.acceptedSeq !== turn.seq) return pause('failed')
    if (blocked || !['idle', 'dormant', 'error'].includes(session.status)) return
    if (q.afterSeq !== undefined && turn.seq <= q.afterSeq) return pause('unknown')
    if (turn.seq && !turn.outcome && q.acceptedUnknownSeq !== turn.seq) return pause('unknown')
    if (
      turn.outcome &&
      turn.outcome !== 'completed' &&
      q.acceptedSeq !== turn.seq &&
      !(q.insertSeq === turn.seq && turn.outcome === 'interrupted')
    ) {
      return pause('failed')
    }

    const params: Record<string, unknown> = {
      sessionId: id,
      content: item.content,
      requestId: item.id,
      ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
      attachments: item.attachments.map(({ id: attId }) => ({ id: attId }))
    }
    active.add(id)
    q.sending = item.id
    saveAndPublish(id, q)
    const itemTrace = tracesByItem.get(item.id)
    let release: (() => void) | undefined
    let response: RpcResponse | undefined
    let transientTransitionRace = false
    try {
      release = admitBusiness?.(RPC_METHOD.AGENT_SEND_TURN, params)
      const invokeSend = () =>
        send(item.id, params, () => {
          if (closed) return false
          const now = target(id)
          return (
            !now.blocked &&
            now.session?.management !== 'archived' &&
            !!now.session &&
            (['idle', 'dormant'].includes(now.session.status) ||
              (now.session.status === 'error' && Boolean(now.session.capabilities?.includes('send')))) &&
            queueTurn(id).seq === turn.seq
          )
        })
      response =
        itemTrace && ctx.deps.diagnostics
          ? await ctx.deps.diagnostics.run(itemTrace, invokeSend)
          : await invokeSend()
      if (
        response?.error?.code === 'CONFLICT' &&
        response.error.message === 'Session archived or changing state' &&
        sessionService.getSession(id)?.management === 'active'
      ) {
        transientTransitionRace = true
      }
    } finally {
      release?.()
      active.delete(id)
      let shouldContinueDrain = false
      if (!closed && sessionService.getSession(id)) {
        const latest = queues.get(id)
        if (latest.sending === item.id) {
          delete latest.sending
          if (response && !response.error) {
            tracesByItem.delete(item.id)
            const sentIdx = latest.items.findIndex((it) => it.id === item.id)
            if (sentIdx !== -1) {
              latest.items.splice(sentIdx, 1)
            }
            if (item.clientMessageId) {
              const delivered = [...(latest.deliveredClientIds ?? []), item.clientMessageId]
              if (delivered.length > MAX_DELIVERED_CLIENT_IDS) {
                delivered.splice(0, delivered.length - MAX_DELIVERED_CLIENT_IDS)
              }
              latest.deliveredClientIds = delivered
            }
            latest.afterSeq = turn.seq
            delete latest.insertSeq
            delete latest.acceptedUnknownSeq
            if (!latest.items.length) {
              delete latest.paused
            } else if (!latest.paused) {
              shouldContinueDrain = true
            }
          } else if (!transientTransitionRace) {
            tracesByItem.delete(item.id)
            latest.paused =
              !response || ['OUTCOME_UNKNOWN', 'TIMEOUT'].includes(response.error?.code ?? '')
                ? 'unknown'
                : 'failed'
          }
          saveAndPublish(id, latest)
        }
      }
      if (shouldContinueDrain) {
        scheduleDrain(id)
      }
    }
  }

  const unsubEvents = ctx.deps.eventBus?.subscribe?.((event) => {
    if (closed || !queues) return
    if (event.kind === 'agent') {
      const evType = event.payload.event.type
      if (evType === 'approval.resolved') {
        for (const pendingId of queues.pending()) scheduleDrain(pendingId)
      } else if (evType === 'turn.finished' || evType === 'session.status') {
        scheduleDrain(event.payload.sessionId)
      }
    } else if (event.kind === 'session' && 'session' in event.payload) {
      scheduleDrain(event.payload.session.sessionId)
    }
  })

  const timer =
    queues &&
    setInterval(() => {
      for (const id of queues.pending()) {
        void drain(id).catch(() => console.warn('Queue delivery failed', id))
      }
    }, 600)
  timer?.unref()

  function readAttachmentMetas(
    sid: string,
    session: NonNullable<ReturnType<typeof sessionService.getSession>>,
    refs: unknown
  ): { ok: true; files: ChatAttachmentMeta[] } | { ok: false; message: string } {
    if (!Array.isArray(refs) || refs.length > CHAT_ATTACHMENT_LIMITS.count) {
      return { ok: false, message: '消息无效或附件数量超限' }
    }
    const files: ChatAttachmentMeta[] = []
    const seen = new Set<string>()
    let totalBytes = 0
    for (const ref of refs) {
      const attId = typeof (ref as { id?: unknown })?.id === 'string' ? (ref as { id: string }).id : undefined
      if (!attId || seen.has(attId)) {
        return { ok: false, message: '附件参数无效' }
      }
      seen.add(attId)
      const meta = attachments?.readMeta
        ? attachments.readMeta(sid, attId)
        : attachments?.read(sid, attId)?.meta
      if (!meta) {
        return { ok: false, message: '附件已过期或不存在，请重新上传后再发送' }
      }
      const allowed =
        meta.kind === 'image'
          ? session.attachmentCapabilities?.images
          : session.attachmentCapabilities?.files
      if (!allowed) {
        return { ok: false, message: `当前会话不支持该类型附件 (${meta.kind})` }
      }
      totalBytes += meta.size
      if (totalBytes > CHAT_ATTACHMENT_LIMITS.total) {
        return { ok: false, message: '附件总大小超过 20 MiB 限制' }
      }
      files.push(meta)
    }
    return { ok: true, files }
  }

  function enqueueMessage(input: {
    readonly id: string
    readonly sessionId: string
    readonly content: string
    readonly attachments: unknown
    readonly clientMessageId?: string
    readonly conn?: RpcCallContext['conn']
  }):
    | { readonly ok: true; readonly snapshot: SessionQueueSnapshot; readonly duplicate: boolean }
    | { readonly ok: false; readonly response: RpcResponse } {
    const { id, sessionId: sid, conn } = input
    const conflict = (message: string) => ({
      ok: false as const,
      response: rpcErr(id, createHarborError('CONFLICT', message))
    })
    if (!queues || !queueTurn) return conflict('Queue unavailable')
    const session = sessionService.getSession(sid)
    if (!session || session.agentMode !== 'structured' || session.management === 'archived') {
      return conflict('Session unavailable')
    }
    if (
      conn &&
      endpoint(conn) === 'device' &&
      !conn.fullTrust &&
      resolveEffectiveSessionTier(session, ctx.deps).tier === 'bypass'
    ) {
      return {
        ok: false,
        response: rpcErr(
          id,
          createHarborError('UNAUTHORIZED', 'Remote devices cannot send instructions to bypass sessions')
        )
      }
    }
    const sendableError = session.status === 'error' && Boolean(session.capabilities?.includes('send'))
    if (
      !['idle', 'running', 'waiting_input', 'waiting_approval', 'dormant'].includes(session.status) &&
      !sendableError
    ) {
      return conflict('Session unavailable')
    }

    const q = queues.get(sid)
    const clientMessageId = input.clientMessageId?.trim() || undefined
    if (clientMessageId && hasClientMessageIdBeenDelivered(sid, q, clientMessageId)) {
      return { ok: true, snapshot: snapshotOf(sid, q), duplicate: true }
    }

    const content = input.content.trim()
    const refs = input.attachments ?? []
    if ((!Array.isArray(refs) || refs.length === 0) && !content) {
      return conflict('消息无效或队列已满')
    }
    if (Buffer.byteLength(content) > MAX_QUEUE_ITEM_BYTES) {
      return conflict('消息过长')
    }
    if (q.items.length >= MAX_QUEUE_ITEMS) {
      return conflict('消息无效或队列已满')
    }
    if (
      Buffer.byteLength(JSON.stringify(q.items)) + Buffer.byteLength(JSON.stringify(content)) >
      MAX_QUEUE_TOTAL_BYTES
    ) {
      return conflict('队列内容过长')
    }

    const checkedFiles = readAttachmentMetas(sid, session, refs)
    if (!checkedFiles.ok) {
      return conflict(checkedFiles.message)
    }

    const turn = queueTurn(sid)
    if (!q.items.length) {
      delete q.afterSeq
      delete q.paused
      if (turn.seq && (turn.outcome || session.status === 'dormant' || sendableError)) {
        q.acceptedSeq = turn.seq
        if (!turn.outcome) {
          q.acceptedUnknownSeq = turn.seq
        } else {
          delete q.acceptedUnknownSeq
        }
      } else {
        delete q.acceptedSeq
        delete q.acceptedUnknownSeq
      }
    }

    const itemId = randomUUID()
    const currentTrace = ctx.deps.diagnostics?.current()
    if (currentTrace) {
      tracesByItem.set(itemId, currentTrace)
    }
    q.items.push({
      id: itemId,
      content,
      attachments: checkedFiles.files,
      ...(clientMessageId ? { clientMessageId } : {})
    })
    const snapshot = saveAndPublish(sid, q)
    scheduleDrain(sid)
    return { ok: true, snapshot, duplicate: false }
  }

  async function handle({ id, params: p, conn }: RpcCallContext) {
    const sid = p.sessionId
    const error = (message: string) => rpcErr(id, createHarborError('CONFLICT', message))
    if (
      !queues ||
      !queueTurn ||
      typeof sid !== 'string' ||
      conn.transport !== 'ws' ||
      !(conn.clientKind === 'frontend' || conn.clientKind === 'remote' || conn.multiHost)
    ) {
      return error('Queue unavailable')
    }
    const session = sessionService.getSession(sid)
    if (!session || session.agentMode !== 'structured' || session.management === 'archived') {
      return error('Session unavailable')
    }
    const q = queues.get(sid)
    const reply = (snap: SessionQueueSnapshot = snapshotOf(sid, q)) => rpcOk(id, snap)
    if (p.action === 'list') return reply()

    if (
      endpoint(conn) === 'device' &&
      !conn.fullTrust &&
      resolveEffectiveSessionTier(session, ctx.deps).tier === 'bypass'
    ) {
      return rpcErr(
        id,
        createHarborError('UNAUTHORIZED', 'Remote devices cannot send instructions to bypass sessions')
      )
    }

    const action = String(p.action)
    const clientMessageId = asNonEmptyString(p.clientMessageId)

    // Fast version-independent append path when adding a new queued message (allowed even while head is sending).
    if ((action === 'add' || action === 'submit') && p.id === undefined) {
      if (clientMessageId === undefined && p.version !== undefined && p.version !== q.version) {
        return error('队列已变化，请核对后重试')
      }
      const enqueued = enqueueMessage({
        id,
        sessionId: sid,
        content: typeof p.content === 'string' ? p.content : '',
        attachments: p.attachments,
        clientMessageId,
        conn
      })
      if (!enqueued.ok) return enqueued.response
      return rpcOk(id, enqueued.snapshot)
    }

    const sendableError = session.status === 'error' && Boolean(session.capabilities?.includes('send'))
    if (
      !['idle', 'running', 'waiting_input', 'waiting_approval', 'dormant'].includes(session.status) &&
      !sendableError &&
      ['add', 'insert', 'resume'].includes(action)
    ) {
      return error('Session unavailable')
    }

    const index = q.items.findIndex((it) => it.id === p.id)
    const item = q.items[index]
    const targetsSendingItem = Boolean(q.sending && item && item.id === q.sending)
    const movesAheadOfSending = action === 'move' && Boolean(q.sending) && p.to === 0
    const requiresIdleSender =
      targetsSendingItem ||
      movesAheadOfSending ||
      action === 'insert' ||
      action === 'pause' ||
      action === 'resume'

    if (requiresIdleSender && (q.sending || active.has(sid))) {
      return error('队列已变化，请核对后重试')
    }
    if (p.version !== q.version) {
      return error('队列已变化，请核对后重试')
    }

    const content = typeof p.content === 'string' ? p.content.trim() : ''
    const insert = action === 'insert'
    if (Buffer.byteLength(content) > MAX_QUEUE_ITEM_BYTES) return error('消息过长')
    if (
      (insert || action === 'edit') &&
      Buffer.byteLength(JSON.stringify(q.items)) +
        Buffer.byteLength(JSON.stringify(content)) -
        (action === 'edit' && item ? Buffer.byteLength(JSON.stringify(item.content)) : 0) >
        MAX_QUEUE_TOTAL_BYTES
    ) {
      return error('队列内容过长')
    }

    if (action === 'delete' && item) {
      q.items.splice(index, 1)
      tracesByItem.delete(item.id)
    } else if (action === 'edit' && item && (content || item.attachments.length)) {
      item.content = content
    } else if (
      action === 'move' &&
      item &&
      typeof p.to === 'number' &&
      Number.isInteger(p.to) &&
      p.to >= 0 &&
      p.to < q.items.length
    ) {
      q.items.splice(index, 1)
      q.items.splice(p.to, 0, item)
    } else if (action === 'resume' && q.paused && q.items.length) {
      const turn = queueTurn(sid)
      if (turn.outcome) q.acceptedSeq = turn.seq
      else if (turn.seq) q.acceptedUnknownSeq = turn.seq
      delete q.afterSeq
      delete q.paused
    } else if (action === 'pause') {
      q.paused = 'stopped'
    } else if (insert) {
      const { waiting } = target(sid)
      const turn = queueTurn(sid)
      if (
        q.paused ||
        waiting ||
        p.turn !== turn.seq ||
        !turn.seq ||
        turn.outcome ||
        session.status !== 'running' ||
        ctx.denied(id, sid, 'interrupt')
      ) {
        return error('当前轮次已改变或正在等待处理')
      }
      if (!q.items.length) {
        delete q.afterSeq
        delete q.acceptedSeq
        delete q.acceptedUnknownSeq
      }
      if (item) {
        q.items.splice(index, 1)
        q.items.unshift(item)
      } else {
        if (clientMessageId && hasClientMessageIdBeenDelivered(sid, q, clientMessageId)) {
          return reply()
        }
        const refs = p.attachments ?? []
        if (p.id !== undefined || (!Array.isArray(refs) || (!refs.length && !content)) || q.items.length >= MAX_QUEUE_ITEMS) {
          return error('消息无效或队列已满')
        }
        const checkedFiles = readAttachmentMetas(sid, session, refs)
        if (!checkedFiles.ok) return error(checkedFiles.message)
        const itemId = randomUUID()
        const currentTrace = ctx.deps.diagnostics?.current()
        if (currentTrace) tracesByItem.set(itemId, currentTrace)
        q.items.unshift({
          id: itemId,
          content,
          attachments: checkedFiles.files,
          ...(clientMessageId ? { clientMessageId } : {})
        })
      }
      q.insertSeq = turn.seq
      q.stopSeq = turn.seq
      saveAndPublish(sid, q)
      active.add(sid)
      try {
        const result = await send(id, { sessionId: sid, content: '', interrupt: true })
        if (result.error) {
          delete q.insertSeq
          delete q.stopSeq
          q.paused = 'failed'
          saveAndPublish(sid, q)
        }
      } catch {
        if (!closed) {
          q.paused = 'unknown'
          saveAndPublish(sid, q)
        }
      } finally {
        active.delete(sid)
      }
      scheduleDrain(sid)
      return reply(snapshotOf(sid))
    } else {
      return error('队列操作无效')
    }

    if (!q.items.length) {
      delete q.paused
      delete q.insertSeq
    }
    const snap = saveAndPublish(sid, q)
    if (action === 'resume' && !q.paused && q.items.length > 0) {
      scheduleDrain(sid)
    }
    return reply(snap)
  }

  return {
    handle,
    enqueueMessage,
    publishSnapshot,
    dispose() {
      closed = true
      unsubEvents?.()
      clearInterval(timer)
      tracesByItem.clear()
    }
  }
}
