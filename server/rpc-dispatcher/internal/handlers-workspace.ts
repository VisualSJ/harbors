import { createHarborError, RPC_METHOD } from '@harbor/contracts'
import { listDirectories } from '@harbor/core'
import {
  asNonEmptyString,
  asOptionalBoolean,
  asOptionalString,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createWorkspaceHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { workspaceService } = ctx.deps

  return {
    [RPC_METHOD.WORKSPACE_DIRECTORIES]: async ({ id, params }) =>
      fromResult(id, await listDirectories(params)),

    [RPC_METHOD.WORKSPACE_LIST]: ({ id }) => rpcOk(id, workspaceService.list()),

    [RPC_METHOD.WORKSPACE_REGISTER]: async ({ id, params }) => {
      const repoPath = asNonEmptyString(params.repoPath)
      if (!repoPath) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'repoPath is required'))
      }
      const name = asOptionalString(params.name)
      const res = await workspaceService.registerExisting(repoPath, name)
      return fromResult(id, res)
    },

    [RPC_METHOD.WORKSPACE_CREATE]: async ({ id, params }) => {
      const repoPath = asNonEmptyString(params.repoPath)
      const name = asNonEmptyString(params.name)
      if (!repoPath || !name) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'repoPath and name are required'))
      }
      const baseRef = asOptionalString(params.baseRef)
      const res = await workspaceService.create({ repoPath, name, baseRef })
      return fromResult(id, res)
    },

    [RPC_METHOD.WORKSPACE_REMOVE]: async ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      const deleteBranch = asOptionalBoolean(params.deleteBranch)
      const force = asOptionalBoolean(params.force)
      const res = await workspaceService.remove({
        workspaceId,
        destroy: params.destroy === true,
        deleteBranch,
        force
      })
      return fromResult(id, res, () => ({ workspaceId, removed: true }))
    },

    [RPC_METHOD.WORKSPACE_DIFF]: async ({ id, params }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      const res = await workspaceService.diff(workspaceId)
      return fromResult(id, res)
    }
  }
}
