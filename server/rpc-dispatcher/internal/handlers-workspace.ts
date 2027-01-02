import { canAuthorizeDirectory, recheckAuthorization } from './requests.js'
import { isTemporaryOrigin, createHarborError, isScopeIconKey, RPC_METHOD } from '@harbor/contracts'
import { listDirectories, searchWorkspaceFiles, workerDirectory } from '@harbor/core'
import {
  asNonEmptyString,
  asOptionalBoolean,
  asOptionalInt,
  asOptionalString,
  auditSubjectForConn,
  fromResult,
  rpcErr,
  rpcOk,
  rpcTry,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createWorkspaceHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { workspaceService, sessionService } = ctx.deps

  return {
    [RPC_METHOD.WORKSPACE_DIRECTORIES]: async ({ id, params }) =>
      fromResult(id, await listDirectories(params)),

    [RPC_METHOD.WORKSPACE_FILES]: async ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const workspaceId = asNonEmptyString(params.workspaceId)
      const query = asOptionalString(params.query) ?? ''
      const limit = asOptionalInt(params.limit)

      const session = sessionId ? sessionService.getSession(sessionId) : undefined
      const resolvedWsId =
        workspaceId && workspaceId !== '__harbor_bots__'
          ? workspaceId
          : session && session.workspaceId !== '__harbor_bots__'
            ? session.workspaceId
            : undefined
      if (!resolvedWsId) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'A registered project workspaceId or project sessionId is required')
        )
      }
      const ws = workspaceService.get(resolvedWsId)
      if (!ws) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Workspace not found: ${resolvedWsId}`))
      }
      let targetDir = ws.path
      if (session && session.workspaceId === resolvedWsId && session.cwd) {
        try {
          targetDir = await workerDirectory(ws.path, session.cwd)
        } catch {
          targetDir = ws.path
        }
      }
      return rpcTry(id, 'UNAVAILABLE', 'Workspace file search failed', async () => ({
        entries: await searchWorkspaceFiles(targetDir, {
          query,
          ...(limit !== undefined ? { limit } : {})
        })
      }))
    },

    [RPC_METHOD.WORKSPACE_LIST]: async ({ id, params }) => {
      const target = asNonEmptyString(params?.workspaceId)
      if (!target || !workspaceService.currentBranch) return rpcOk(id, workspaceService.list())
      // Project the live branch without changing ownership metadata used by worktree cleanup.
      const branch = await workspaceService.currentBranch(target)
      const ws = workspaceService.get(target)
      return rpcOk(id, ws && branch !== undefined ? [{ ...ws, branch }] : [])
    },

    [RPC_METHOD.WORKSPACE_REGISTER]: async ({ id, params, conn }) => {
      if (params.sessionId !== undefined || params.confirmRegistration !== undefined) {
        if (!canAuthorizeDirectory(conn) || params.confirmRegistration !== true ||
            Object.keys(params).some(key => key !== 'sessionId' && key !== 'confirmRegistration')) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', 'Confirm registration from the workbench'))
        }
        const sessionId = asNonEmptyString(params.sessionId)
        const session = sessionId && sessionService.getSession(sessionId)
        if (!session || !isTemporaryOrigin(session)) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Expected a temporary session'))
        }
        return fromResult(id, await workspaceService.registerExisting(session.cwd, undefined, null, {
          sessionId: session.sessionId,
          authorized: () => !recheckAuthorization(conn, RPC_METHOD.WORKSPACE_REGISTER, params, ctx.deps)
        }))
      }
      const repoPath = asNonEmptyString(params.repoPath)
      if (!repoPath) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'repoPath is required'))
      }
      const iconRaw = params.icon
      if (iconRaw !== undefined && iconRaw !== null && !isScopeIconKey(iconRaw)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid workspace icon'))
      }
      const name = asOptionalString(params.name)
      const res = await workspaceService.registerExisting(repoPath, name, iconRaw ?? null)
      return fromResult(id, res)
    },

    [RPC_METHOD.WORKSPACE_CREATE]: async ({ id, params }) => {
      const repoPath = asNonEmptyString(params.repoPath)
      const name = asNonEmptyString(params.name)
      if (!repoPath || !name) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'repoPath and name are required'))
      }
      const iconRaw = params.icon
      if (iconRaw !== undefined && iconRaw !== null && !isScopeIconKey(iconRaw)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid workspace icon'))
      }
      const baseRef = asOptionalString(params.baseRef)
      const res = await workspaceService.create({ repoPath, name, baseRef, ...(iconRaw !== undefined ? { icon: iconRaw } : {}) })
      return fromResult(id, res)
    },

    [RPC_METHOD.WORKSPACE_UPDATE]: async ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      if (!Object.hasOwn(params, 'icon') || (params.icon !== null && !isScopeIconKey(params.icon))) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'icon must be a valid icon key or null'))
      }
      const res = await workspaceService.update({ workspaceId, icon: params.icon as string | null })
      return fromResult(id, res)
    },

    [RPC_METHOD.WORKSPACE_REMOVE]: async ({ id, params, conn }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      const deleteBranch = asOptionalBoolean(params.deleteBranch)
      const force = asOptionalBoolean(params.force)
      const destroy = params.destroy === true
      const res = await workspaceService.remove({
        workspaceId,
        destroy,
        deleteBranch,
        force
      })
      void ctx.deps.securityAudit?.record({
        actionClass: 'informational',
        category: 'workspace',
        action: 'workspace.remove',
        outcome: res.ok ? 'allowed' : 'failed',
        subject: auditSubjectForConn(conn),
        target: `workspace:${workspaceId}`,
        ...(res.ok ? {} : { denialReason: res.error.message }),
        meta: { destroy, deleteBranch: Boolean(deleteBranch), force: Boolean(force) }
      })
      return fromResult(id, res, () => ({ workspaceId, removed: true }))
    }
  }
}
