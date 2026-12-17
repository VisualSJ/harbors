import { createHarborError, RPC_METHOD, type AgentKind } from '@harbor/contracts'
import {
  asNonEmptyString,
  asOptionalString,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createBotHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { botService } = ctx.deps
  const { withApprovals } = ctx

  return {
    [RPC_METHOD.BOT_LIST]: ({ id }) => {
      if (!botService) {
        return rpcOk(id, [])
      }
      return rpcOk(id, botService.list())
    },

    [RPC_METHOD.BOT_CREATE_SESSION]: async ({ id, params }) => {
      const botId = asNonEmptyString(params.botId)
      const title = asOptionalString(params.title)
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service unavailable'))
      }
      if (!botId || (title && title.length > 120)) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'Invalid Bot or conversation title')
        )
      }
      return fromResult(id, await botService.createSession(botId, title), withApprovals)
    },

    [RPC_METHOD.BOT_CREATE]: async ({ id, params }) => {
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
      }
      const name = asNonEmptyString(params.name)
      const agentKind = (asNonEmptyString(params.agentKind) ??
        asNonEmptyString(params.kind)) as AgentKind | undefined
      if (!name || !agentKind) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'name and agentKind are required'))
      }
      const purpose = asOptionalString(params.purpose)
      const model = asNonEmptyString(params.model)
      const res = await botService.create({ name, purpose, agentKind, model })
      return fromResult(id, res)
    },

    [RPC_METHOD.BOT_UPDATE]: async ({ id, params, conn }) => {
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
      }
      const botId = asNonEmptyString(params.botId)
      const name = asNonEmptyString(params.name)
      const purpose = asOptionalString(params.purpose)
      if (!botId || !name || purpose === undefined) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'botId, name and purpose are required')
        )
      }
      const { safetyMode, workerSafetyMode } = params
      if ((safetyMode !== undefined || workerSafetyMode !== undefined) &&
          (conn.transport !== 'ws' || (conn.clientKind !== 'frontend' && !conn.multiHost)))
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '请在工作台修改执行权限'))
      if ((safetyMode !== undefined && safetyMode !== 'compat' && safetyMode !== 'default' && safetyMode !== 'auto') ||
          (workerSafetyMode !== undefined && workerSafetyMode !== 'inherit' && workerSafetyMode !== 'default' && workerSafetyMode !== 'auto'))
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot or Worker safety mode'))
      return fromResult(id, await botService.update({ botId, name, purpose, safetyMode, workerSafetyMode }))
    },

    [RPC_METHOD.BOT_REMOVE]: async ({ id, params }) => {
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
      }
      const botId = asNonEmptyString(params.botId)
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      const res = await botService.remove(botId)
      return fromResult(id, res, () => ({ botId, removed: true }))
    },

    [RPC_METHOD.BOT_GET_MEMORY]: async ({ id, params }) => {
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
      }
      const botId = asNonEmptyString(params.botId)
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      const res = await botService.getMemory(botId)
      return fromResult(id, res)
    },

    [RPC_METHOD.BOT_SET_MEMORY]: async ({ id, params }) => {
      if (!botService) {
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
      }
      const botId = asNonEmptyString(params.botId)
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      const soulMarkdown = asOptionalString(params.soulMarkdown)
      const memoryMarkdown = asOptionalString(params.memoryMarkdown)
      const expectedSoulHash =
        params.expectedSoulHash === undefined ? undefined : asNonEmptyString(params.expectedSoulHash)
      if (params.expectedSoulHash !== undefined && !expectedSoulHash) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'expectedSoulHash must be a non-empty string')
        )
      }
      const expectedMemoryHash =
        params.expectedMemoryHash === undefined
          ? undefined
          : asNonEmptyString(params.expectedMemoryHash)
      if (params.expectedMemoryHash !== undefined && !expectedMemoryHash) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'expectedMemoryHash must be a non-empty string')
        )
      }
      const res = await botService.setMemory({
        botId,
        soulMarkdown,
        memoryMarkdown,
        expectedSoulHash,
        expectedMemoryHash
      })
      return fromResult(id, res)
    }
  }
}
