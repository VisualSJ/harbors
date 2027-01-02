import { createHarborError, RPC_METHOD } from '@harbor/contracts'
import {
  asNonEmptyString,
  asOptionalString,
  auditSubjectForConn,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createSessionHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { sessionService } = ctx.deps
  const { withApprovals } = ctx

  const handleSessionMutationOrLookup = async ({ id, method, params, conn }: RpcCallContext) => {
    const sessionId = asNonEmptyString(params.sessionId)
    if (!sessionId) {
      return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
    }
    switch (method) {
      case RPC_METHOD.SESSION_RENAME:
        return fromResult(
          id,
          await sessionService.renameSession(sessionId, asOptionalString(params.title) ?? ''),
          withApprovals
        )
      case RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT:
        return fromResult(id, sessionService.promoteSideChat(sessionId), withApprovals)
      case RPC_METHOD.SESSION_STOP: {
        const target = sessionService.getSession(sessionId)
        const stopped = await sessionService.stopSession(sessionId)
        if (stopped.ok && target?.botId) {
          ctx.deps.tasks?.interruptSession(sessionId)
          ctx.deps.workers?.interruptByParent(sessionId)
        }
        return fromResult(id, stopped, withApprovals)
      }
      case RPC_METHOD.SESSION_ARCHIVE:
        return fromResult(id, await sessionService.archiveSession(sessionId), withApprovals)
      case RPC_METHOD.SESSION_RESTORE:
        return fromResult(id, await sessionService.restoreSession(sessionId), withApprovals)
      case RPC_METHOD.SESSION_DELETE: {
        const res = await sessionService.deleteSession(sessionId, params.confirm === true)
        void ctx.deps.securityAudit?.record({
          actionClass: 'informational',
          category: 'session',
          action: 'session.delete',
          outcome: res.ok ? 'allowed' : 'failed',
          subject: auditSubjectForConn(conn),
          target: `session:${sessionId}`,
          ...(res.ok ? {} : { denialReason: res.error.message }),
          meta: { confirm: params.confirm === true }
        })
        return fromResult(id, res, () => ({ sessionId }))
      }
      default: {
        const session = sessionService.getSession(sessionId)
        if (!session) return rpcErr(id, createHarborError('NOT_FOUND', 'Session not found'))
        const record = withApprovals(session)
        return rpcOk(id, method === RPC_METHOD.SESSION_GET ? record : record.capabilities)
      }
    }
  }

  return {
    [RPC_METHOD.SESSION_LIST]: ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      const sessions = sessionService.listSessions(workspaceId).map(withApprovals)
      return rpcOk(
        id,
        params.includeArchived === true
          ? sessions
          : sessions.filter((s) => s.management !== 'archived')
      )
    },
    [RPC_METHOD.SESSION_GET]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_CAPABILITIES]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_RENAME]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_ARCHIVE]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_RESTORE]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_STOP]: handleSessionMutationOrLookup,
    [RPC_METHOD.SESSION_DELETE]: handleSessionMutationOrLookup
  }
}
