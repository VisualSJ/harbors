import { createQueueHandler } from './message-queue.js'
import { createInteractionHandlers, workCard } from './handlers-interaction.js'
import { createSettingsHandlers } from './handlers-settings.js'
import {
  createHarborError,
  TaskCommandSchema,
  TaskContextSchema,
  RPC_METHOD,
  type RpcRequest,
  type RpcResponse,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import { executionEvidence, taskState, RuntimeDiagnostics } from '@harbor/core'
import type {
  RpcReceiver,
  TransportConnection,
  TransportListeners
} from '../../transport-common/index.js'

import { createAgentSubscriptions } from './agent-history.js'
import { createDelivery } from './delivery.js'
import { createWorkerHandlers } from './handlers-worker.js'
import { createAgentHandlers } from './handlers-agent.js'
import { createBotHandlers } from './handlers-bot.js'
import { createSessionHandlers } from './handlers-session.js'
import { createSystemHandlers } from './handlers-system.js'
import { createTerminalHandlers } from './handlers-terminal.js'
import { createWorkspaceHandlers } from './handlers-workspace.js'
import { endpoint, guardRequests } from './requests.js'
import {
  asRecord,
  checkSessionAction,
  fromResult,
  rpcOk,
  rpcErr,
  type ConnectionState,
  type DispatcherContext,
  type RpcDispatcherDeps,
  type RpcMethodTable
} from './rpc-helpers.js'
import { createTerminalControl } from './terminal-control.js'

export type DispatcherClientKind = TransportConnection['clientKind']
export type DispatcherConnection = TransportConnection
export type DispatcherTransportHandler = RpcReceiver<TransportConnection> & TransportListeners
export type { RpcDispatcherDeps }

export interface RpcDispatcher {
  readonly handler: DispatcherTransportHandler
  dispose(): void
}

export function createRpcDispatcher(deps: RpcDispatcherDeps): RpcDispatcher {
  const { ptyRuntime, sessionService, agentSupervisor, eventBus } = deps

  function withApprovals(session: SessionRecord): SessionRecord {
    const count =
      session.agentMode === 'structured' && session.management !== 'archived'
        ? agentSupervisor.pendingApprovalCount(session.sessionId)
        : 0
    const latest=session.createdByBotId?deps.workers?.latest(session.sessionId):undefined
    const linked = session.botId && session.management !== 'archived'
      ? deps.tasks?.list().find(t => t.linked?.includes(session.sessionId)) : undefined
    const execution = session.botId && session.management !== 'archived'
      ? deps.workers?.execution(session, id => agentSupervisor.pendingApprovalCount(id),
          linked && executionEvidence(linked))
      : undefined
    const interaction = session.management !== 'archived'
      ? deps.interactions?.pending(session.sessionId) ?? workCard(linked, session.sessionId) : undefined
    const capabilities = interaction || count || execution?.pendingWork
      ? session.capabilities?.filter(action => action !== 'archive')
      : session.capabilities
    return { ...session, capabilities, interaction, execution, pendingApprovalCount: count, ...(latest?{dispatchStatus:latest.status}:{}) }
  }

  const connections = new Map<string, ConnectionState>()
  const diagnostics = deps.diagnostics ?? new RuntimeDiagnostics()
  // Polling diagnostics must not repeatedly project every session's capabilities.
  let sessionCount: number | undefined
  const runtime = () => ({
    connections: connections.size,
    sessions: (sessionCount ??= sessionService.listSessions().length),
    subscriptions: [...connections.values()].reduce(
      (sum, state) => sum + state.agentSubscriptions.size() + state.attachedPtySessions.size,
      0
    )
  })
  const delivery = createDelivery(diagnostics)
  const control = createTerminalControl(delivery.send)
  const paused = new Map<SessionId, DispatcherConnection>()

  function acceptsPtyInput(conn: DispatcherConnection, sessionId: SessionId) {
    if (!control.canWrite(conn, sessionId) || !sessionService.acceptsRuntimeInput(sessionId)) return false
    const parent = sessionService.getSession(sessionId)?.createdBySessionId
    return !parent || (!deps.tasks?.readOnly(parent) && !deps.interactions?.pending(parent))
  }

  function releaseFlow(id: SessionId) {
    if (paused.delete(id)) ptyRuntime.resume(id)
  }

  function detach(conn: DispatcherConnection, id: SessionId) {
    if (paused.get(id) === conn) releaseFlow(id)
    control.detach(conn, id)
    return sessionService.detachTerminal(id)
  }

  const ctx: DispatcherContext = {
    deps,
    connections,
    control,
    withApprovals,
    denied: (id, sessionId, action) =>
      checkSessionAction(sessionService.getSession(sessionId), id, action),
    releaseFlow,
    detach
  }

  const { methods: agents, queued } = createAgentHandlers(ctx)
  const queue = createQueueHandler(ctx, queued)
  const methods: RpcMethodTable = {
    [RPC_METHOD.AGENT_QUEUE]: queue.handle,
    ...createSettingsHandlers(ctx),
    ...createSystemHandlers(ctx),
    ...createWorkspaceHandlers(ctx),
    ...createSessionHandlers(ctx),
    ...createTerminalHandlers(ctx),
    ...agents, ...createWorkerHandlers(ctx,agents), ...createInteractionHandlers(ctx, agents),
    [RPC_METHOD.MEMORY]: async ({id,params}) => {
      if (!deps.manageMemory) return rpcErr(id, createHarborError('UNAVAILABLE', 'Memory unavailable'))
      try {
        return rpcOk(id, await deps.manageMemory(params as import('@harbor/contracts').RequestParams<'memory.manage'>))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Memory error'))
      }
    },
    [RPC_METHOD.TASK_CONTEXT]: ({ id, params, conn }) => {
      const parsed = TaskContextSchema.safeParse(params)
      if (!deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效会话参数'))
      const input = parsed.data
      const session = sessionService.getSession(input.session)
      if (!session?.botId || session.management === 'archived' || (input.author && session.botId !== input.author))
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '需要有效的负责人会话'))
      try {
        if (input.action === 'confirm' && (conn.transport !== 'ws' ||
            !['frontend', 'remote'].includes(conn.clientKind) || input.author || !input.proposalId))
          throw Error('请由用户在原会话确认创建')
        if (input.action === 'suggest' && (conn.transport !== 'unix' || conn.clientKind !== 'cli'))
          throw Error('请由 Bot 在原会话提出建议')
        return rpcOk(id, deps.tasks.context(input, session.botId))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '操作失败'))
      }
    },
    [RPC_METHOD.RESOURCE_READ]: async ({id, params, conn}) => {
      if (!deps.readResource || conn.transport !== 'ws' ||
          (conn.clientKind !== 'frontend' && conn.clientKind !== 'remote'))
        return rpcErr(id, createHarborError('UNAUTHORIZED', '此设备无权查看资源'))
      try {
        return rpcOk(id, await deps.readResource(params as import('@harbor/contracts').RequestParams<'resource.read'>))
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
        return rpcErr(id, createHarborError(missing ? 'NOT_FOUND' : 'UNAVAILABLE',
          missing ? '原文件不存在，且没有留存副本' : error instanceof Error && error.name === 'ResourceError'
            ? error.message : '资源不可用或不在允许读取的范围内'))
      }
    },
    [RPC_METHOD.TASK_ASSET]: ({ id, params }) => {
      try {
        if (typeof params.id !== 'number' || typeof params.ref !== 'string') throw Error()
        const asset = deps.tasks?.asset(params.id, params.ref, typeof params.version === 'number' ? params.version : undefined)
        if (!asset || params.offset === undefined) return rpcOk(id, asset)
        const offset = params.offset
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= asset.data.length) throw Error()
        return rpcOk(id, {mime: asset.mime, size: asset.data.length, data: asset.data.slice(offset, offset + 256 * 1024)})
      } catch {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '附件不可用'))
      }
    },
    [RPC_METHOD.TASK_MATERIAL]: ({ id, params }) => {
      try {
        if (typeof params.id !== 'number') throw Error()
        return rpcOk(id, deps.tasks?.material(params.id,typeof params.file === 'string' ? params.file : undefined,typeof params.version === 'number' ? params.version : undefined, typeof params.dispatch === 'string' ? params.dispatch : undefined) ?? null)
      } catch {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无法核实交付版本，请查看关联会话'))
      }
    },
    [RPC_METHOD.TASK_LIST]: ({ id,params }) => rpcOk(id, (ctx.deps.tasks?.list() ?? []).map(t => {
      const workerRuns = deps.workers?.taskRuns(executionEvidence(t))
      t = { ...t, ...taskState(t, key => {
        const session = sessionService.getSession(key)
        return session && withApprovals(session)
      }) }
      const lastRun = t.runs.at(-1)
      if (lastRun?.sending || lastRun?.uncertain)
        t = { ...t, sending: lastRun.sending, uncertain: lastRun.uncertain }
      if (workerRuns?.length) t = { ...t, workerProjects: [...new Set(workerRuns.flatMap(run => {
        const workspace = sessionService.getSession(run.worker)?.workspaceId
        return workspace && workspace !== '__harbor_bots__' ? [workspace] : []
      }))] }
      if (params.compact === true && params.selected !== t.id) {
        const summary = t.attention === 'failed' ? t.runs.at(-1)?.error
          : t.attention === 'review' ? t.delivery?.summary : undefined
        return { ...t, description: '', acceptance: '', history: [], runs: [], delivery: undefined,
          attentionSummary: summary?.slice(0, 320) }
      }
      if (t.phase === 'processing' && params.selected === t.id)
        t = { ...t, processingReply: deps.tasks?.processingReply(t) }
      if(workerRuns?.length)t={...t,workerRuns}
      if (!t.delivery?.change) return t
      const { change: _, ...delivery } = t.delivery
      return { ...t, delivery }
    })),
    [RPC_METHOD.TASK_CHANGE]: async (call) => {
      const { id, params, conn } = call
      if (!ctx.deps.tasks) return rpcErr(id, createHarborError('UNAVAILABLE', 'Tasks unavailable'))
      const parsed = TaskCommandSchema.safeParse(params)
      if (!parsed.success) return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效任务参数'))
      try {
        const input = parsed.data
        if (input.action === 'delegate') {
          if (!input.fields?.bot || !deps.botService?.get(input.fields.bot)) throw Error('请选择当前主机的 Bot')
        }
        if (input.action === 'archive') {
          const task = deps.tasks?.list().find(t => t.id === input.id)
          if (task?.linked?.some(s => deps.interactions?.pending(s) || agentSupervisor.pendingApprovalCount(s)))
            throw Error('请先处理关联会话的待办')
        }
        if (['accept', 'reject'].includes(input.action) && input.version === undefined)
          throw Error('请先查看 task get，再用 --task-version 指定核对过的任务版本')
        if (input.action === 'update' && input.event === 'resolved' && !input.author &&
          (conn.transport !== 'ws' || (conn.clientKind !== 'frontend' && !conn.multiHost)))
          throw Error('请由用户在原会话确认')
        if (['answer', 'ask', 'discuss'].includes(input.action) && (conn.transport !== 'ws' || (conn.clientKind !== 'frontend' && !conn.multiHost) || input.author !== undefined))
          throw Error('请由用户在任务中心确认方案')
        if (input.action === 'ask') {
          const sessionId = ctx.deps.tasks.discussionSession(input)
          const response = await agents[RPC_METHOD.AGENT_SEND_TURN]!({
            ...call, params: { sessionId, content: input.note!.trim(), discussionOnly: true }
          })
          if (response.error) return response
          return rpcOk(id, ctx.deps.tasks.list().find(t => t.id === input.id))
        }
        if (input.action === 'acceptMerge' && (conn.transport !== 'ws' || input.author))
          throw Error('请由用户在任务中心确认合入')
        if (input.session && ['track','link'].includes(input.action) && deps.interactions?.pending(input.session))
          throw Error('请先处理原会话中的请求')
        ctx.deps.tasks.validateActor(input, id => sessionService.getSession(id))
        return rpcOk(id, ctx.deps.tasks.command(input))
      } catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : '任务操作失败'))
      }
    },
    ...createBotHandlers(ctx)
  }

  const unsubPtyData = ptyRuntime.onData((chunk) => {
    for (const state of connections.values()) {
      if (state.attachedPtySessions.has(chunk.sessionId)) {
        delivery.pty(state.conn, chunk.sessionId, chunk.seq, () =>
          state.conn.sendPtyData(chunk.sessionId, chunk.seq, chunk.fgPgid, chunk.data)
        )
      }
    }
  })

  const unsubEventBus = eventBus.subscribe((event) => {
    if (event.kind === 'lan' || event.kind === 'node') {
      for (const { conn } of connections.values()) {
        if (conn.clientKind !== 'hook' && (endpoint(conn) !== 'device' ||
            (event.kind === 'node' && conn.multiHost && conn.clientKind === 'remote'))) delivery.send(conn, event)
      }
      return
    }
    if (event.kind === 'session') {
      const fact = event.payload
      if (fact.type === 'session.created' || fact.type === 'session.removed') {
        sessionCount = undefined
      }
      if (
        fact.type === 'session.removed' ||
        fact.type === 'session.exited' ||
        fact.type === 'session.archived'
      ) {
        if (fact.type === 'session.removed') deps.interactions?.remove(fact.sessionId)
        const id = fact.type === 'session.archived' ? fact.session.sessionId : fact.sessionId
        control.clear(id)
        paused.delete(id)
      }
    }
    if (event.kind === 'session' && 'session' in event.payload) {
      event = {
        ...event,
        payload: { ...event.payload, session: withApprovals(event.payload.session) }
      }
    }
    if (event.kind === 'settings' || event.kind === 'workspace' || event.kind === 'session' || event.kind === 'bot') {
      for (const state of connections.values()) {
        if (event.kind === 'session') {
          const fact = event.payload
          if (fact.type === 'session.removed' || fact.type === 'session.exited') {
            state.attachedPtySessions.delete(fact.sessionId)
            if (fact.type === 'session.removed') state.agentSubscriptions.remove(fact.sessionId)
          } else if (fact.type === 'session.archived') {
            state.attachedPtySessions.delete(fact.session.sessionId)
          }
        }
        delivery.send(state.conn, event)
      }
      return
    }

    if (event.kind === 'agent') {
      const { sessionId } = event.payload
      let oversized: boolean | undefined
      for (const state of connections.values()) {
        if (!state.agentSubscriptions.includes(sessionId)) continue
        if (oversized === undefined) {
          try {
            oversized = Buffer.byteLength(JSON.stringify(event)) > 2 * 1024 * 1024
          } catch {
            oversized = true
          }
        }
        delivery.send(state.conn, event, oversized)
      }
    }
  })

  const getOrCreateState = (conn: DispatcherConnection): ConnectionState => {
    let state = connections.get(conn.id)
    if (!state) {
      state = {
        conn,
        attachedPtySessions: new Set<SessionId>(),
        agentSubscriptions: createAgentSubscriptions(agentSupervisor, sessionService)
      }
      connections.set(conn.id, state)
    }
    return state
  }

  const handler: DispatcherTransportHandler = {
    onConnect(conn: DispatcherConnection): void {
      getOrCreateState(conn)
    },

    onDisconnect(conn: DispatcherConnection): void {
      const state = connections.get(conn.id)
      if (!state) return
      connections.delete(conn.id)
      deps.onNodeDisconnect?.(conn.id)

      for (const sessionId of state.attachedPtySessions) {
        detach(conn, sessionId)
      }
      state.attachedPtySessions.clear()
    },

    onRpcDelivery(conn, method, { trace, id, code, sent }) {
      if (method === RPC_METHOD.DIAGNOSTICS_READ) return
      diagnostics.record({
        trace,
        name: method,
        rpcId: id,
        connectionId: conn.id,
        source: 'transport',
        target: endpoint(conn),
        phase: sent ? 'sent' : 'dropped',
        code: sent ? code : 'UNAVAILABLE',
        outcome: !sent || code === 'OUTCOME_UNKNOWN' ? 'unknown' : code ? 'error' : 'ok'
      })
    },

    async onRpcRequest(conn: DispatcherConnection, request: RpcRequest): Promise<RpcResponse> {
      const { id, method } = request
      const params = asRecord(request.params)
      const state = getOrCreateState(conn)
      const remote = conn.deviceId !== undefined || conn.clientKind === 'remote'

      if (method.startsWith('node.') && deps.onNodeRequest) {
        if ((remote && (!conn.multiHost || method === 'node.manage')) || conn.clientKind === 'hook') return rpcErr(id, createHarborError('INVALID_ARGUMENT', '仅限本机'))
        try {
          return rpcOk(id, await deps.onNodeRequest(method, params, conn))
        } catch (error) {
          return rpcErr(id, createHarborError('UNAVAILABLE', error instanceof Error ? error.message : '节点请求失败'))
        }
      }

      if (method.startsWith('lan.') && deps.onLanRequest) {
        return fromResult(id, await deps.onLanRequest(method, params))
      }

      const routeHandler = Object.prototype.hasOwnProperty.call(methods, method)
        ? methods[method]
        : undefined
      if (!routeHandler) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Unknown RPC method: ${method}`))
      }

      let release: (() => void) | undefined
      try { release = deps.admitBusiness?.(method, params) }
      catch (error) {
        return rpcErr(id, createHarborError('UNAVAILABLE', error instanceof Error ? error.message : 'Plugin unavailable'))
      }
      try { return await routeHandler({ id, method, params, conn, state, remote }) }
      finally { release?.() }
    },

    onPtyWrite(conn: DispatcherConnection, sessionId: SessionId, data: Uint8Array): void {
      if (!acceptsPtyInput(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.write',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      ptyRuntime.write(sessionId, data)
    },

    onPtyFencedWrite(
      conn: DispatcherConnection,
      sessionId: SessionId,
      expectedFgPgid: number,
      data: Uint8Array
    ): void {
      if (!acceptsPtyInput(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.fencedWrite',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      ptyRuntime.fencedWrite(sessionId, expectedFgPgid, data)
    },

    onPtyFlow(conn: DispatcherConnection, sessionId: SessionId, action: 'pause' | 'resume'): void {
      if (!control.canWrite(conn, sessionId)) return
      diagnostics.record({
        name: 'pty.flow',
        source: endpoint(conn),
        target: 'service',
        connectionId: conn.id,
        sessionId,
        phase: 'stream'
      })
      if (action === 'pause') {
        if (ptyRuntime.pause(sessionId).ok) paused.set(sessionId, conn)
      } else releaseFlow(sessionId)
    }
  }

  return {
    handler: {
      ...handler,
      onRpcRequest: guardRequests(diagnostics, runtime, handler.onRpcRequest)
    },
    dispose(): void {
      queue.dispose()
      unsubPtyData()
      unsubEventBus()
      connections.clear()
      if (!deps.diagnostics) diagnostics.dispose()
    }
  }
}
