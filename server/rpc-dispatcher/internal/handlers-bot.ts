import {
  createHarborError,
  isPermissionTier,
  isScopeIconKey,
  MAX_SESSION_TITLE_LENGTH,
  RPC_METHOD,
  type AgentKind,
  type RpcResponse
} from '@harbor/contracts'
import { recheckAuthorization } from './requests.js'
import {
  asNonEmptyString,
  asOptionalString,
  auditSubjectForConn,
  fromResult,
  rpcErr,
  rpcOk,
  withRequiredDep,
  type DispatcherContext,
  type RpcCallContext,
  type RpcMethodHandler,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createBotHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { botService } = ctx.deps
  const { withApprovals } = ctx
  const withBotService = (
    handler: (service: NonNullable<typeof botService>, call: RpcCallContext) => RpcResponse | Promise<RpcResponse>,
    unavailableMessage = 'Bot service is not configured'
  ): RpcMethodHandler => withRequiredDep(() => botService, unavailableMessage, handler)

  return {
    [RPC_METHOD.BOT_LIST]: ({ id }) => {
      if (!botService) {
        return rpcOk(id, [])
      }
      return rpcOk(id, botService.list())
    },

    [RPC_METHOD.BOT_CREATE_SESSION]: withBotService(async (service, { id, params, conn }) => {
      const botId = asNonEmptyString(params.botId)
      const title = asOptionalString(params.title)?.trim()
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      if (title && title.length > MAX_SESSION_TITLE_LENGTH) {
        return rpcErr(
          id,
          createHarborError(
            'INVALID_ARGUMENT',
            `Conversation title must not exceed ${MAX_SESSION_TITLE_LENGTH} characters`
          )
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

      if (sideOfSessionId) {
        if (
          (params.safetyMode !== undefined && params.safetyMode !== 'plan') ||
          params.nativeLaunchMode !== undefined
        ) {
          return rpcErr(
            id,
            createHarborError('CONFLICT', 'Side Q&A is locked to read-only Plan mode')
          )
        }
        return fromResult(
          id,
          await service.createSession(botId, title, {
            sideOfSessionId,
            ...(agentKind ? { agentKind } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            speed: asNonEmptyString(params.speed),
            safetyMode: 'plan' as const
          }),
          withApprovals
        )
      }

      if (params.safetyMode !== undefined && !isPermissionTier(params.safetyMode)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid safetyMode'))
      }
      const requestedSafety = params.safetyMode as import('@harbor/contracts').PermissionTier | undefined

      let requestedNative: { readonly agent: string; readonly value: string } | undefined
      if (params.nativeLaunchMode !== undefined) {
        if (
          requestedSafety ||
          !params.nativeLaunchMode ||
          typeof params.nativeLaunchMode !== 'object' ||
          Array.isArray(params.nativeLaunchMode)
        ) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid nativeLaunchMode'))
        }
        const rawNative = params.nativeLaunchMode as Record<string, unknown>
        const nativeAgent = asNonEmptyString(rawNative.agent)
        const nativeValue = asNonEmptyString(rawNative.value)
        if (!nativeAgent || !nativeValue) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid nativeLaunchMode'))
        }
        if (typeof ctx.deps.agentSupervisor.catalog === 'function') {
          const entry = (await ctx.deps.agentSupervisor.catalog()).find(
            (item) => item.kind === nativeAgent
          )
          if (
            entry &&
            !entry.nativeLaunchModes?.some((m) => m.value === nativeValue && !m.disabled)
          ) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', '该引擎未声明支持此启动模式，请在运行时选择')
            )
          }
        }
        requestedNative = { agent: nativeAgent, value: nativeValue }
      }

      if (requestedSafety === 'bypass' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'bot',
          action: 'bot.createSession.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `bot:${botId}`,
          meta: { safetyMode: requestedSafety }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.BOT_CREATE_SESSION, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }

      const options =
        requestedSafety || requestedNative
          ? {
              ...(requestedSafety ? { safetyMode: requestedSafety } : {}),
              ...(requestedNative ? { nativeLaunchMode: requestedNative } : {})
            }
          : undefined
      return fromResult(id, await service.createSession(botId, title, options), withApprovals)
    }, 'Bot service unavailable'),

    [RPC_METHOD.BOT_CREATE]: withBotService(async (service, { id, params, conn }) => {
      const name = asNonEmptyString(params.name)
      const agentKind = (asNonEmptyString(params.agentKind) ??
        asNonEmptyString(params.kind)) as AgentKind | undefined
      if (!name || !agentKind) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'name and agentKind are required'))
      }
      const purpose = asOptionalString(params.purpose)
      const model = asNonEmptyString(params.model)
      const effort = asNonEmptyString(params.effort)
      if (effort !== undefined && !/^[a-z_]{1,32}$/.test(effort)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid effort level'))
      }
      if (params.safetyMode !== undefined && !isPermissionTier(params.safetyMode)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot safety mode'))
      }
      const safetyMode = params.safetyMode as import('@harbor/contracts').PermissionTier | undefined

      let nativeLaunchMode: { readonly agent: string; readonly value: string } | undefined
      if (params.nativeLaunchMode !== undefined) {
        if (
          safetyMode ||
          !params.nativeLaunchMode ||
          typeof params.nativeLaunchMode !== 'object' ||
          Array.isArray(params.nativeLaunchMode)
        ) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid nativeLaunchMode'))
        }
        const rawNative = params.nativeLaunchMode as Record<string, unknown>
        const nativeAgent = asNonEmptyString(rawNative.agent)
        const nativeValue = asNonEmptyString(rawNative.value)
        if (!nativeAgent || !nativeValue || nativeAgent !== agentKind) {
          return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid nativeLaunchMode'))
        }
        if (typeof ctx.deps.agentSupervisor.catalog === 'function') {
          const entry = (await ctx.deps.agentSupervisor.catalog()).find(
            (item) => item.kind === nativeAgent
          )
          if (
            entry &&
            !entry.nativeLaunchModes?.some((m) => m.value === nativeValue && !m.disabled)
          ) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', '该引擎未声明支持此启动模式，请在运行时选择')
            )
          }
        }
        nativeLaunchMode = { agent: nativeAgent, value: nativeValue }
      }

      const iconRaw = params.icon
      if (iconRaw !== undefined && iconRaw !== null && !isScopeIconKey(iconRaw)) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot icon'))
      }
      if (safetyMode === 'bypass' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'bot',
          action: 'bot.create.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `bot:new:${name}`,
          meta: { safetyMode, agentKind }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.BOT_CREATE, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }
      const res = await service.create({
        name,
        purpose,
        agentKind,
        model,
        ...(effort ? { effort } : {}),
        speed: asNonEmptyString(params.speed),
        ...(safetyMode ? { safetyMode } : {}),
        ...(nativeLaunchMode ? { nativeLaunchMode } : {}),
        ...(iconRaw !== undefined ? { icon: iconRaw } : {})
      })
      return fromResult(id, res)
    }),

    [RPC_METHOD.BOT_UPDATE]: withBotService(async (service, { id, params, conn }) => {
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
        isPermissionTier(safetyMode)
      if (!validBotSafety)
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot safety mode'))
      const prevSafety = ctx.deps.defaults
        ?.list()
        .find((r) => r.scope === 'bot' && r.id === botId)?.values.safetyMode
      if (safetyMode === 'bypass' && ctx.deps.securityAudit) {
        await ctx.deps.securityAudit.record({
          actionClass: 'privilege_increase',
          category: 'bot',
          action: 'bot.update.bypass',
          outcome: 'allowed',
          subject: auditSubjectForConn(conn),
          target: `bot:${botId}`,
          meta: { safetyMode }
        })
        const denied = recheckAuthorization(conn, RPC_METHOD.BOT_UPDATE, params, ctx.deps)
        if (denied) return rpcErr(id, denied)
      }
      const res = await service.update({
        botId,
        name,
        purpose,
        ...(icon !== undefined ? { icon: icon as string | null } : {}),
        safetyMode: safetyMode as import('@harbor/contracts').PermissionTier | 'inherit' | undefined
      })
      if (
        safetyMode !== undefined &&
        prevSafety === 'bypass' &&
        safetyMode !== 'bypass' &&
        ctx.deps.securityAudit
      ) {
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
    }),

    [RPC_METHOD.BOT_REMOVE]: withBotService(async (service, { id, params }) => {
      const botId = asNonEmptyString(params.botId)
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      const res = await service.remove(botId)
      return fromResult(id, res, () => ({ botId, removed: true }))
    }),

    [RPC_METHOD.BOT_GET_MEMORY]: withBotService(async (service, { id, params }) => {
      const botId = asNonEmptyString(params.botId)
      if (!botId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
      }
      const res = await service.getMemory(botId)
      return fromResult(id, res)
    }),

    [RPC_METHOD.BOT_SET_MEMORY]: withBotService(async (service, { id, params }) => {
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
      const res = await service.setMemory({
        botId,
        soulMarkdown,
        memoryMarkdown,
        expectedSoulHash,
        expectedMemoryHash
      })
      return fromResult(id, res)
    })
  }
}
