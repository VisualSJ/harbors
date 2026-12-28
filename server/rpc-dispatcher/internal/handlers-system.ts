import { moduleStatus } from './workbench-reads.js'
import {
  WorkbenchReleaseRequest,
  DaemonAutostartParamsSchema,
  RPC_METHOD,
  createHarborError
} from '@harbor/contracts'
import { localAdmin } from './requests.js'
import { rpcOk, rpcErr, rpcTry, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

export function createSystemHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { sessionService, ptyRuntime, getMetadata, getProcessHostStatus, onShutdown } = ctx.deps

  return {
    [RPC_METHOD.DAEMON_PLUGINS]: async ({ id, conn, params }) => {
      const cli = conn.transport === 'unix' && conn.clientKind === 'cli'
      const trusted =
        conn.transport === 'ws' &&
        conn.trusted !== false &&
        !!conn.deviceId &&
        (conn.clientKind === 'remote' || conn.clientKind === 'frontend') &&
        !ctx.deps.securityAudit?.isDeviceRevoked(conn.deviceId)
      if (!ctx.deps.plugins || conn.managedAgent || conn.managedSessionId || (!cli && !trusted)) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Trusted workbench or local CLI required'))
      }
      if (conn.hostWorkbench) return moduleStatus(id, params, ctx.deps.plugins)
      if (!cli && !WorkbenchReleaseRequest.safeParse(params).success)
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid workbench plugin operation'))
      const plugins = ctx.deps.plugins
      return rpcTry(id, 'INVALID_ARGUMENT', 'Plugin update failed', () => plugins(params))
    },

    [RPC_METHOD.DAEMON_STATUS]: async ({ id, conn }) => {
      const metadata = getMetadata()
      const status = {
        running: true,
        protocolVersion: metadata.protocolVersion,
        startedAtMs: metadata.startedAtMs,
        activeSessions: sessionService.listSessions().filter((s) => s.management === 'active').length,
        activePtySessions: ptyRuntime.listSessionIds().length
      }
      // Never expose listener URLs, local paths or process details to a remote workbench.
      if (!localAdmin(conn)) return rpcOk(id, status)
      const processHost = getProcessHostStatus ? await getProcessHostStatus().catch(() => undefined) : undefined
      return rpcOk(id, { ...metadata, ...status, ...(processHost ? { processHost } : {}) })
    },

    [RPC_METHOD.DAEMON_AUTOSTART]: async ({ id, conn, params }) => {
      if (
        conn.trusted === false ||
        conn.clientKind === 'hook' ||
        conn.managedAgent ||
        conn.managedSessionId ||
        !ctx.deps.manageAutostart
      ) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', '当前连接或目标主机不支持管理开机自启'))
      }
      const parsed = DaemonAutostartParamsSchema.safeParse(params)
      if (!parsed.success) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', '无效的 autostart 操作参数'))
      }
      const manageAutostart = ctx.deps.manageAutostart
      return rpcTry(id, 'UNAVAILABLE', '开机自启状态更新失败', () =>
        manageAutostart(parsed.data.action)
      )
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
