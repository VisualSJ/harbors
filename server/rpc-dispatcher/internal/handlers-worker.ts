import { createHarborError, RPC_METHOD } from '@harbor/contracts'
import {
  fromResult,
  asNonEmptyString,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createWorkerHandlers(ctx: DispatcherContext, agents: RpcMethodTable): RpcMethodTable {
  const { workers, agentSupervisor, sessionService } = ctx.deps
  async function handle(call: RpcCallContext) {
    const { params, id, method, conn } = call
    const invalid = (message: string) => rpcErr(id, createHarborError('INVALID_ARGUMENT', message))
    if (!workers) return invalid('Worker service unavailable')
    const source = asNonEmptyString(params.fromBotSession)
    if (source && (conn.transport !== 'unix' || conn.clientKind !== 'cli'))
      return invalid('Local Bot CLI required')
    const parent = source ?? asNonEmptyString(params.parentSessionId)
    const worker = asNonEmptyString(params.sessionId)
    const session = worker ? sessionService.getSession(worker) : undefined
    if (method === RPC_METHOD.WORKER_LIST) {
      const items = sessionService
        .listSessions(asNonEmptyString(params.workspaceId))
        .filter(
          (s) =>
            s.createdByBotId &&
            (!parent || s.createdBySessionId === parent) &&
            (!params.botId || s.createdByBotId === params.botId) &&
            s.management !== 'archived'
        )
        .map((s) => ({
          session: s,
          latest: params.taskId ? workers.list(s.sessionId).find((d) => d.taskId === params.taskId) : workers.latest(s.sessionId)
        }))
      return rpcOk(
        id,
        items.filter((s) => !params.taskId || s.latest)
      )
    }
    if (method === RPC_METHOD.WORKER_READ || method === RPC_METHOD.WORKER_WAIT) {
      let d = workers.get(asNonEmptyString(params.dispatchId) ?? '')
      if (!d || (worker && d.workerSessionId !== worker) || (parent && d.parentSessionId !== parent)) return invalid('Unknown dispatch')
      if (method === RPC_METHOD.WORKER_WAIT && !d.finishedAtMs && d.status !== 'uncertain') {
        const timeout = Number(params.timeoutMs ?? 180000)
        if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 180000)
          return invalid('timeoutMs must be 1..180000')
        const wait = await agentSupervisor.waitForIdle(d.workerSessionId, {
          afterSeq: d.beforeSeq,
          timeoutMs: timeout
        })
        if (!wait.ok) return rpcErr(id, wait.error)
        d = workers.get(d.dispatchId)
        if (!d) return invalid('Worker removed')
      }
      const consume =
        source || (params.acknowledge === true && conn.clientKind === 'frontend' && !call.remote)
      if (!d.startSeq) {
        if (consume && d.endSeq) workers.outbox.consume(d.dispatchId, d.endSeq)
        return rpcOk(id, { dispatch: d })
      }
      const result = agentSupervisor.readLatestSummary(d.workerSessionId, d.endSeq ?? undefined)
      if (!result.ok) return rpcErr(id, result.error)
      if (result.value.turnId !== d.turnId) return invalid('Read original turn in Agent history')
      if (consume) workers.outbox.consume(d.dispatchId, result.value.lastSeq)
      return rpcOk(id, { dispatch: d, summary: result.value })
    }
    if (method === RPC_METHOD.WORKER_START) {
      if (!parent || !asNonEmptyString(params.initialPrompt)) return invalid('Parent and prompt required')
      return agents[RPC_METHOD.AGENT_CREATE]!({
        ...call,
        params: { ...params, createdBySessionId: parent, mode: 'structured' }
      })
    }
    if (!worker || !session?.createdByBotId || (parent && session.createdBySessionId !== parent))
      return invalid('Unknown Worker')
    if (method === RPC_METHOD.WORKER_SET_KEEP_ALIVE) {
      if (typeof params.keepAlive !== 'boolean' || source) return invalid('User setting required')
      return fromResult(id, await sessionService.setKeepAlive(worker, params.keepAlive))
    }
    if (method === RPC_METHOD.WORKER_RESOLVE) {
      const d = workers.open(worker)
      if (
        !d ||
        d.dispatchId !== params.dispatchId ||
        source ||
        ((call.remote || conn.clientKind !== 'frontend') && !conn.multiHost) ||
        params.confirm !== true ||
        session.activity !== 'idle' ||
        !workers.resolve(d.dispatchId)
      )
        return invalid('Confirm an uncertain inactive dispatch')
      ctx.deps.eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session } })
      return rpcOk(id, workers.get(d.dispatchId))
    }
    if (method === RPC_METHOD.WORKER_GET) return rpcOk(id, { session, latest: workers.latest(worker) })
    if (method === RPC_METHOD.WORKER_DISPATCHES) return rpcOk(id, workers.list(worker))
    if (!session.createdBySessionId) return invalid('No originating conversation')
    return agents[RPC_METHOD.AGENT_SEND_TURN]!({
      ...call,
      params: method === RPC_METHOD.WORKER_STOP ? { ...params, interrupt: true, content: '' } : params
    })
  }
  return Object.fromEntries(
    [
      RPC_METHOD.WORKER_SET_KEEP_ALIVE,
      RPC_METHOD.WORKER_RESOLVE,
      RPC_METHOD.WORKER_START,
      RPC_METHOD.WORKER_SEND,
      RPC_METHOD.WORKER_STOP,
      RPC_METHOD.WORKER_GET,
      RPC_METHOD.WORKER_LIST,
      RPC_METHOD.WORKER_DISPATCHES,
      RPC_METHOD.WORKER_READ,
      RPC_METHOD.WORKER_WAIT
    ].map((method) => [method, handle])
  )
}
