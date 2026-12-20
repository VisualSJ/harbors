import { DaemonAutostartParamsSchema, RPC_METHOD, createHarborError } from '@harbor/contracts'
import { rpcOk, rpcErr, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

export function createSystemHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { sessionService, ptyRuntime, getMetadata, getProcessHostStatus, onShutdown } = ctx.deps

  return {
    [RPC_METHOD.DAEMON_PLUGINS]: async ({ id, conn, params }) => {
      if (conn.transport !== 'unix' || conn.clientKind !== 'cli' || !ctx.deps.plugins)
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Local CLI required'))
      try { return rpcOk(id, await ctx.deps.plugins(params)) }
      catch (error) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', error instanceof Error ? error.message : 'Plugin update failed'))
      }
    },
    [RPC_METHOD.DAEMON_STATUS]: async ({ id }) => {
      const metadata = getMetadata()
      const processHost = getProcessHostStatus ? await getProcessHostStatus().catch(() => undefined) : undefined
      return rpcOk(id, {
        running: true,
        ...metadata,
        activeSessions: sessionService
          .listSessions()
          .filter((s) => s.management === 'active').length,
        activePtySessions: ptyRuntime.listSessionIds().length,
        ...(processHost ? { processHost } : {})
      })
    },

    [RPC_METHOD.DAEMON_AUTOSTART]: async ({ id, conn, params, remote }) => {
      if ((conn.clientKind === 'remote' && !conn.fullTrust) || conn.clientKind === 'hook' || !ctx.deps.manageAutostart) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', '仅限本机桌面端或本机 CLI 管理开机自启'))
      }
      const parsed = DaemonAutostartParamsSchema.safeParse(params)
      if (!parsed.success) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效的 autostart 操作参数'))
      }
      if (remote && !conn.fullTrust && parsed.data.action !== 'status') {
        return rpcErr(id, createHarborError('UNAUTHORIZED', '请在本机电脑管理开机自启开关'))
      }
      try {
        return rpcOk(id, await ctx.deps.manageAutostart(parsed.data.action))
      } catch (error) {
        return rpcErr(
          id,
          createHarborError('UNAVAILABLE', error instanceof Error ? error.message : '开机自启状态更新失败')
        )
      }
    },

    [RPC_METHOD.DAEMON_SHUTDOWN]: ({ id, params }) => {
      const raw = params as { readonly stopProcessHost?: unknown } | undefined
      const stopProcessHost = raw?.stopProcessHost === true
      const timer = setTimeout(() => {
        void Promise.resolve(onShutdown({ stopProcessHost })).catch(() => {})
      }, 15)
      timer.unref?.()
      return rpcOk(id, { shuttingDown: true, stopProcessHost })
    }
  }
}
