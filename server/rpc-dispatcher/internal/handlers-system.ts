import { RPC_METHOD } from '@harbor/contracts'
import { rpcOk, type DispatcherContext, type RpcMethodTable } from './rpc-helpers.js'

export function createSystemHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { sessionService, ptyRuntime, getMetadata, onShutdown } = ctx.deps

  return {
    [RPC_METHOD.DAEMON_STATUS]: ({ id }) => {
      const metadata = getMetadata()
      return rpcOk(id, {
        running: true,
        ...metadata,
        activeSessions: sessionService
          .listSessions()
          .filter((s) => s.management === 'active').length,
        activePtySessions: ptyRuntime.listSessionIds().length
      })
    },

    [RPC_METHOD.DAEMON_SHUTDOWN]: ({ id }) => {
      const timer = setTimeout(() => {
        void Promise.resolve(onShutdown()).catch(() => {})
      }, 15)
      timer.unref?.()
      return rpcOk(id, { shuttingDown: true })
    }
  }
}
