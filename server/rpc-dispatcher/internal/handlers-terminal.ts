import { realpathSync } from 'node:fs'
import path from 'node:path'
import { createHarborError, RPC_METHOD } from '@harbor/contracts'
import { endpoint } from './requests.js'
import {
  asNonEmptyString,
  asOptionalInt,
  asOptionalString,
  asOptionalStringArray,
  asOptionalStringRecord,
  fromResult,
  rpcErr,
  rpcOk,
  type DispatcherContext,
  type RpcMethodTable
} from './rpc-helpers.js'

export function createTerminalHandlers(ctx: DispatcherContext): RpcMethodTable {
  const { workspaceService, sessionService } = ctx.deps
  const { connections, control, detach, releaseFlow } = ctx

  return {
    [RPC_METHOD.TERMINAL_CREATE]: async ({ id, params, conn }) => {
      const workspaceId = asNonEmptyString(params.workspaceId)
      if (!workspaceId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
      }
      const ws = workspaceService.get(workspaceId)
      if (!ws && (!asNonEmptyString(params.cwd) || endpoint(conn) === 'device')) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`))
      }
      let cwd = asNonEmptyString(params.cwd) ?? ws!.path

      // Remote terminal creation requires terminalControl and strictly bounds cwd to the registered workspace tree.
      // Note: cwd restriction does NOT constitute an OS filesystem sandbox.
      if (endpoint(conn) === 'device') {
        if (conn.deviceCapabilities?.terminalControl !== true) {
          return rpcErr(id, createHarborError('UNAUTHORIZED', 'Missing required capability: terminalControl'))
        }
        let realWs: string
        let realCwd: string
        try {
          realWs = realpathSync(ws!.path)
          realCwd = realpathSync(cwd)
        } catch {
          return rpcErr(
            id,
            createHarborError('INVALID_ARGUMENT', 'Remote terminal cwd does not exist or cannot be resolved')
          )
        }
        const prefix = realWs.endsWith(path.sep) ? realWs : realWs + path.sep
        if (realCwd !== realWs && !realCwd.startsWith(prefix)) {
          return rpcErr(
            id,
            createHarborError(
              'INVALID_ARGUMENT',
              'Remote terminal cwd must be within the registered workspace directory tree (note: not an OS sandbox)'
            )
          )
        }
        cwd = realCwd
      }

      const cols = asOptionalInt(params.cols)
      const rows = asOptionalInt(params.rows)
      const title = asOptionalString(params.title)
      const command = asNonEmptyString(params.command)
      const args = asOptionalStringArray(params.args)
      const env = asOptionalStringRecord(params.env)

      const res = await sessionService.createTerminalSession({
        workspaceId,
        cwd,
        cols,
        rows,
        title,
        command,
        args,
        env
      })
      return fromResult(id, res, (created) => ({
        ...created.snapshot,
        session: created.session,
        snapshot: created.snapshot
      }))
    },

    [RPC_METHOD.TERMINAL_ATTACH]: async ({ id, params, conn, state }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      const cols = asOptionalInt(params.cols)
      const rows = asOptionalInt(params.rows)
      const afterSeq = asOptionalInt(params.afterSeq)
      if (afterSeq !== undefined && afterSeq < 0) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'afterSeq must be a non-negative integer'))
      }

      const writable = control.canWrite(conn, sessionId)
      const res = await sessionService.attachTerminal(
        sessionId,
        writable ? cols : undefined,
        writable ? rows : undefined,
        afterSeq
      )
      if (!res.ok) return rpcErr(id, res.error)
      if (connections.get(conn.id) !== state) {
        sessionService.detachTerminal(sessionId)
        return rpcErr(id, createHarborError('UNAVAILABLE', 'Client disconnected'))
      }
      if (state.attachedPtySessions.has(sessionId)) sessionService.detachTerminal(sessionId)
      state.attachedPtySessions.add(sessionId)
      releaseFlow(sessionId)
      return rpcOk(id, { ...res.value, control: control.attach(conn, sessionId) })
    },

    [RPC_METHOD.TERMINAL_CONTROL]: ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const action = params.action
      if (!sessionId || (action !== 'take' && action !== 'release')) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'Expected sessionId and take or release')
        )
      }
      if (action === 'take' && endpoint(conn) === 'device' && conn.deviceCapabilities?.terminalControl !== true) {
        return rpcErr(id, createHarborError('UNAUTHORIZED', 'Missing required capability: terminalControl'))
      }
      const result = control.change(conn, sessionId, action)
      if (result.ok) releaseFlow(sessionId)
      return fromResult(id, result)
    },

    [RPC_METHOD.TERMINAL_DETACH]: ({ id, params, conn, state }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      if (state.attachedPtySessions.delete(sessionId)) {
        const res = detach(conn, sessionId)
        return fromResult(id, res, () => ({ sessionId, detached: true }))
      }
      if (!sessionService.getSession(sessionId)) {
        return rpcErr(id, createHarborError('NOT_FOUND', `Session not found: ${sessionId}`))
      }
      return rpcOk(id, { sessionId, detached: true })
    },

    [RPC_METHOD.TERMINAL_RESIZE]: ({ id, params, conn }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      const cols = asOptionalInt(params.cols)
      const rows = asOptionalInt(params.rows)
      if (!sessionId || cols === undefined || rows === undefined) {
        return rpcErr(
          id,
          createHarborError('INVALID_ARGUMENT', 'sessionId, cols, and rows are required')
        )
      }
      if (!control.canWrite(conn, sessionId)) {
        return rpcErr(
          id,
          createHarborError('CONFLICT', 'Take control before resizing a terminal')
        )
      }
      const res = sessionService.resizeTerminal(sessionId, cols, rows)
      return fromResult(id, res, () => ({ sessionId, cols, rows }))
    },

    [RPC_METHOD.TERMINAL_KILL]: async ({ id, params }) => {
      const sessionId = asNonEmptyString(params.sessionId)
      if (!sessionId) {
        return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
      }
      const signal = asNonEmptyString(params.signal)
      if (params.remove !== undefined && params.remove !== false) {
        return rpcErr(
          id,
          createHarborError('CONFLICT', 'Use session.archive then session.delete with confirmation')
        )
      }
      const res = await sessionService.stopSession(sessionId, signal)
      return fromResult(id, res, () => ({ sessionId, killed: true }))
    }
  }
}
