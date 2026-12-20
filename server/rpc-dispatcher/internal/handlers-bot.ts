import {
  createHarborError,
  isPermissionTier,
  isScopeIconKey,
  RPC_METHOD,
  type AgentKind,
  type BotRecord
} from '@harbor/contracts'
import { endpoint } from './requests.js'
import {
  asNonEmptyString,
  asOptionalString,
  auditSubjectForConn,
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
      const sideOfSessionId = asNonEmptyString(params.sideOfSessionId)
      if (params.sideOfSessionId !== undefined) {
        if (!sideOfSessionId) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid sideOfSessionId'))
        }
        const hostParent = ctx.deps.sessionService.getSession(sideOfSessionId)
        if (!hostParent || hostParent.management === 'archived') {
          return rpcErr(id, createHarborError('NOT_FOUND', 'Parent session not found for side chat'))
        }
        if (hostParent.sideOfSessionId) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Cannot create a nested side chat'))
        }
      }
      const agentKind = (asNonEmptyString(params.agentKind) ??
        asNonEmptyString(params.kind)) as AgentKind | undefined
      const model = asNonEmptyString(params.model)
      const effort = asNonEmptyString(params.effort)
      const options = sideOfSessionId
        ? {
            sideOfSessionId,
            ...(agentKind ? { agentKind } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            safetyMode: 'plan' as const
          }
        : undefined
      return fromResult(id, await botService.createSession(botId, title, options), withApprovals)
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
      const iconRaw = params.icon
      if (iconRaw !== undefined && iconRaw !== null && !isScopeIconKey(iconRaw)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot icon'))
      }
      const res = await botService.create({
        name,
        purpose,
        agentKind,
        model,
        ...(iconRaw !== undefined ? { icon: iconRaw } : {})
      })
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
      const { safetyMode, icon } = params
      if (icon !== undefined && icon !== null && !isScopeIconKey(icon)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot icon'))
      }
      const validBotSafety =
        safetyMode === undefined ||
        safetyMode === 'inherit' ||
        safetyMode === 'compat' ||
        isPermissionTier(safetyMode)
      if (!validBotSafety)
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot safety mode'))
      const existing = botService.get(botId)
      if (safetyMode === 'bypass') {
        if (endpoint(conn) === 'device' && !conn.fullTrust) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', 'Remote devices cannot enable bypass mode'))
        }
        if (params.confirmDangerousBypass !== true) {
          return rpcErr(
            id,
            createHarborError(
              'INVALID_ARGUMENT',
              'Switching to bypass mode requires explicit confirmDangerousBypass: true'
            )
          )
        }
      }
      if (safetyMode === 'bypass' && ctx.deps.securityAudit) {
        const auditRes = await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'bot',
          action: 'bot.update.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `bot:${botId}`,
          meta: { safetyMode }
        })
        if (!auditRes.ok) {
          return rpcErr(
            id,
            createHarborError(
              'UNAVAILABLE',
              `Security audit write failed; refusing to switch Bot to bypass mode: ${auditRes.error ?? 'audit write failed'}`
            )
          )
        }
      }
      const res = await botService.update({
        botId,
        name,
        purpose,
        ...(icon !== undefined ? { icon: icon as string | null } : {}),
        safetyMode: safetyMode as BotRecord['safetyMode'] | 'inherit' | undefined
      })
      if (existing?.safetyMode === 'bypass' && safetyMode !== 'bypass' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_reduction',
          category: 'bot',
          action: 'bot.update.mode',
          outcome: res.ok ? 'allowed' : 'failed',
          subject: auditSubjectForConn(conn),
          target: `bot:${botId}`,
          meta: { safetyMode: safetyMode ?? null }
        })
      }
      return fromResult(id, res)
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
