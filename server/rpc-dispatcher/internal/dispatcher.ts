import {
  createHarborError,
  RPC_METHOD,
  type SessionRecord,
  type AgentKind,
  type DaemonPidMetadata,
  type HarborError,
  type IEventBus,
  type LanStatus,
  type IPtyRuntime,
  type IWorkspaceService,
  type Result,
  type RpcRequest,
  type RpcResponse,
  type SessionAction,
  type SessionId
} from '@harbor/contracts'
import { listDirectories, RuntimeDiagnostics, type IAgentSupervisor, type IBotService, type ISessionService } from '@harbor/core'
import type { RpcReceiver, TransportConnection, TransportListeners } from '../../transport-common/index.js'

import { createAgentSubscriptions } from './agent-history.js'
import { createDelivery } from './delivery.js'
import { endpoint, guardRequests } from './requests.js'
import { createTerminalControl } from './terminal-control.js'

export type DispatcherClientKind = TransportConnection['clientKind']
export type DispatcherConnection = TransportConnection
export type DispatcherTransportHandler = RpcReceiver<TransportConnection> & TransportListeners

export interface RpcDispatcherDeps {
  readonly diagnostics?: Readonly<RuntimeDiagnostics>
  readonly onLanRequest?: (method: string, params: Record<string, unknown>) => Promise<Result<LanStatus>>
  readonly ptyRuntime: IPtyRuntime
  readonly workspaceService: IWorkspaceService
  readonly sessionService: ISessionService
  readonly agentSupervisor: IAgentSupervisor
  readonly botService?: IBotService
  readonly eventBus: IEventBus
  readonly getMetadata: () => DaemonPidMetadata
  readonly onShutdown: () => void | Promise<void>
}

export interface RpcDispatcher {
  readonly handler: DispatcherTransportHandler
  dispose(): void
}

interface ConnectionState {
  readonly conn: DispatcherConnection
  readonly attachedPtySessions: Set<SessionId>
  readonly agentSubscriptions: ReturnType<typeof createAgentSubscriptions>
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asOptionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asOptionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((item) => typeof item === 'string')) return undefined
  return value as string[]
}

function asOptionalStringRecord(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') return undefined
    out[k] = v
  }
  return out
}

function rpcOk(id: string, result: unknown): RpcResponse {
  return { id, result }
}

function rpcErr(id: string, error: HarborError): RpcResponse {
  return { id, error }
}

function fromResult<T>(id: string, res: Result<T>, mapValue?: (value: T) => unknown): RpcResponse {
  if (!res.ok) {
    return rpcErr(id, res.error)
  }
  return rpcOk(id, mapValue ? mapValue(res.value) : res.value)
}

export function createRpcDispatcher(deps: RpcDispatcherDeps): RpcDispatcher {
  const {
    ptyRuntime,
    workspaceService,
    sessionService,
    agentSupervisor,
    botService,
    eventBus,
    getMetadata,
    onShutdown
  } = deps

  function withApprovals(session: SessionRecord): SessionRecord {
    const count = session.agentMode === 'structured' && session.management !== 'archived'
      ? agentSupervisor.pendingApprovalCount(session.sessionId) : 0
    return { ...session, pendingApprovalCount: count }
  }

  const connections = new Map<string, ConnectionState>()
  const diagnostics = deps.diagnostics ?? new RuntimeDiagnostics()
  // Polling diagnostics must not repeatedly project every session's capabilities.
  let sessionCount: number | undefined
  const runtime = () => ({
    connections: connections.size,
    sessions: sessionCount ??= sessionService.listSessions().length,
    subscriptions: [...connections.values()].reduce((sum, state) =>
      sum + state.agentSubscriptions.size() + state.attachedPtySessions.size, 0)
  })
  const delivery = createDelivery(diagnostics)
  const control = createTerminalControl(delivery.send)
  const paused = new Map<SessionId, DispatcherConnection>()
  function releaseFlow(id: SessionId) {
    if (paused.delete(id)) ptyRuntime.resume(id)
  }
  function detach(conn: DispatcherConnection, id: SessionId) {
    if (paused.get(id) === conn) releaseFlow(id)
    control.detach(conn, id)
    return sessionService.detachTerminal(id)
  }

  const unsubPtyData = ptyRuntime.onData((chunk) => {
    for (const state of connections.values()) {
      if (state.attachedPtySessions.has(chunk.sessionId)) {
        delivery.pty(state.conn, chunk.sessionId, chunk.seq, () =>
          state.conn.sendPtyData(chunk.sessionId, chunk.seq, chunk.fgPgid, chunk.data))
      }
    }
  })

  const unsubEventBus = eventBus.subscribe((event) => {
    if (event.kind === 'lan') {
      for (const { conn } of connections.values()) {
        if (endpoint(conn) !== 'device' && conn.clientKind !== 'hook') delivery.send(conn, event)
      }
      return
    }
    if (event.kind === 'session') {
      const fact = event.payload
      if (fact.type === 'session.created' || fact.type === 'session.removed') sessionCount = undefined
      if (fact.type === 'session.removed' || fact.type === 'session.exited' || fact.type === 'session.archived') {
        const id = fact.type === 'session.archived' ? fact.session.sessionId : fact.sessionId
        control.clear(id)
        paused.delete(id)
      }
    }
    if (event.kind === 'session' && 'session' in event.payload) {
      event = { ...event, payload: { ...event.payload, session: withApprovals(event.payload.session) } }
    }
    if (event.kind === 'workspace' || event.kind === 'session' || event.kind === 'bot') {
      for (const state of connections.values()) {
        if (event.kind === 'session') {
          const fact = event.payload
          if (fact.type === 'session.removed' || fact.type === 'session.exited') {
            state.attachedPtySessions.delete(fact.sessionId)
            if (fact.type === 'session.removed') state.agentSubscriptions.remove(fact.sessionId)
          } else if (fact.type === 'session.archived') {
            state.attachedPtySessions.delete(fact.session.sessionId)
          }
        }
        delivery.send(state.conn, event)
      }
      return
    }

    if (event.kind === 'agent') {
      const { sessionId } = event.payload
      let oversized: boolean | undefined
      for (const state of connections.values()) {
        if (!state.agentSubscriptions.includes(sessionId)) continue
        if (oversized === undefined) {
          try {
            oversized = Buffer.byteLength(JSON.stringify(event)) > 2 * 1024 * 1024
          } catch {
            oversized = true
          }
        }
        delivery.send(state.conn, event, oversized)
      }
    }
  })

  const getOrCreateState = (conn: DispatcherConnection): ConnectionState => {
    let state = connections.get(conn.id)
    if (!state) {
      state = {
        conn,
        attachedPtySessions: new Set<SessionId>(),
        agentSubscriptions: createAgentSubscriptions(agentSupervisor, sessionService)
      }
      connections.set(conn.id, state)
    }
    return state
  }

  const handler: DispatcherTransportHandler = {
    onConnect(conn: DispatcherConnection): void {
      getOrCreateState(conn)
    },

    onDisconnect(conn: DispatcherConnection): void {
      const state = connections.get(conn.id)
      if (!state) return
      connections.delete(conn.id)

      for (const sessionId of state.attachedPtySessions) {
        detach(conn, sessionId)
      }
      state.attachedPtySessions.clear()
    },

    onRpcDelivery(conn, method, { trace, id, code, sent }) {
      if (method === RPC_METHOD.DIAGNOSTICS_READ) return
      diagnostics.record({
        trace, name: method, rpcId: id, connectionId: conn.id,
        source: 'transport', target: endpoint(conn), phase: sent ? 'sent' : 'dropped',
        code: sent ? code : 'UNAVAILABLE',
        outcome: !sent || code === 'OUTCOME_UNKNOWN' ? 'unknown' : code ? 'error' : 'ok'
      })
    },

    async onRpcRequest(conn: DispatcherConnection, request: RpcRequest): Promise<RpcResponse> {
      const { id, method } = request
      const params = asRecord(request.params)
      const state = getOrCreateState(conn)
      const remote = conn.deviceId !== undefined || conn.clientKind === 'remote'
      if (method.startsWith('lan.') && deps.onLanRequest) {
        return fromResult(id, await deps.onLanRequest(method, params))
      }

      function denied(sessionId: SessionId, action: SessionAction) {
        const session = sessionService.getSession(sessionId)
        if (!session) return rpcErr(id, createHarborError('NOT_FOUND', 'Session not found'))
        if (!session.capabilities?.includes(action)) {
          return rpcErr(id, createHarborError('CONFLICT', 'Session action unavailable: ' + action))
        }
      }

      switch (method) {
        case RPC_METHOD.DAEMON_STATUS: {
          const metadata = getMetadata()
          return rpcOk(id, {
            running: true,
            ...metadata,
            activeSessions: sessionService.listSessions().filter(s => s.management === 'active').length,
            activePtySessions: ptyRuntime.listSessionIds().length
          })
        }

        case RPC_METHOD.DAEMON_SHUTDOWN: {
          const timer = setTimeout(() => {
            void Promise.resolve(onShutdown()).catch(() => {})
          }, 15)
          timer.unref?.()
          return rpcOk(id, { shuttingDown: true })
        }

        case RPC_METHOD.WORKSPACE_DIRECTORIES:
          return fromResult(id, await listDirectories(params))

        case RPC_METHOD.WORKSPACE_LIST: {
          return rpcOk(id, workspaceService.list())
        }

        case RPC_METHOD.WORKSPACE_REGISTER: {
          const repoPath = asNonEmptyString(params.repoPath)
          if (!repoPath) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'repoPath is required'))
          }
          const name = asOptionalString(params.name)
          const res = await workspaceService.registerExisting(repoPath, name)
          return fromResult(id, res)
        }

        case RPC_METHOD.WORKSPACE_CREATE: {
          const repoPath = asNonEmptyString(params.repoPath)
          const name = asNonEmptyString(params.name)
          if (!repoPath || !name) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'repoPath and name are required')
            )
          }
          const baseRef = asOptionalString(params.baseRef)
          const res = await workspaceService.create({ repoPath, name, baseRef })
          return fromResult(id, res)
        }

        case RPC_METHOD.WORKSPACE_REMOVE: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          if (!workspaceId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
          }
          const deleteBranch = asOptionalBoolean(params.deleteBranch)
          const force = asOptionalBoolean(params.force)
          const res = await workspaceService.remove({ workspaceId, destroy: params.destroy === true, deleteBranch, force })
          return fromResult(id, res, () => ({ workspaceId, removed: true }))
        }

        case RPC_METHOD.WORKSPACE_DIFF: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          if (!workspaceId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
          }
          const res = await workspaceService.diff(workspaceId)
          return fromResult(id, res)
        }

        case RPC_METHOD.SESSION_LIST: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          const sessions = sessionService.listSessions(workspaceId).map(withApprovals)
          return rpcOk(id, params.includeArchived === true ? sessions : sessions.filter(s => s.management !== 'archived'))
        }

        case RPC_METHOD.SESSION_GET:
        case RPC_METHOD.SESSION_CAPABILITIES:
        case RPC_METHOD.SESSION_RENAME:
        case RPC_METHOD.SESSION_ARCHIVE:
        case RPC_METHOD.SESSION_RESTORE:
        case RPC_METHOD.SESSION_STOP:
        case RPC_METHOD.SESSION_DELETE: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          switch (method) {
            case RPC_METHOD.SESSION_RENAME:
              return fromResult(id, await sessionService.renameSession(sessionId, asOptionalString(params.title) ?? ''), withApprovals)
            case RPC_METHOD.SESSION_STOP:
              return fromResult(id, await sessionService.stopSession(sessionId), withApprovals)
            case RPC_METHOD.SESSION_ARCHIVE:
              return fromResult(id, await sessionService.archiveSession(sessionId), withApprovals)
            case RPC_METHOD.SESSION_RESTORE:
              return fromResult(id, await sessionService.restoreSession(sessionId), withApprovals)
            case RPC_METHOD.SESSION_DELETE:
              return fromResult(id, await sessionService.deleteSession(sessionId, params.confirm === true), () => ({ sessionId }))
            default: {
              const session = sessionService.getSession(sessionId)
              if (!session) return rpcErr(id, createHarborError('NOT_FOUND', 'Session not found'))
              return rpcOk(id, method === RPC_METHOD.SESSION_GET ? withApprovals(session) : session.capabilities)
            }
          }
        }

        case RPC_METHOD.TERMINAL_CREATE: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          if (!workspaceId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
          }
          let cwd = asNonEmptyString(params.cwd)
          if (!cwd) {
            const ws = workspaceService.get(workspaceId)
            if (!ws) {
              return rpcErr(
                id,
                createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`)
              )
            }
            cwd = ws.path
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
        }

        case RPC_METHOD.TERMINAL_ATTACH: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          }
          const cols = asOptionalInt(params.cols)
          const rows = asOptionalInt(params.rows)

          const writable = control.canWrite(conn, sessionId)
          const res = await sessionService.attachTerminal(sessionId,
            writable ? cols : undefined, writable ? rows : undefined)
          if (!res.ok) return rpcErr(id, res.error)
          if (connections.get(conn.id) !== state) {
            sessionService.detachTerminal(sessionId)
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Client disconnected'))
          }
          if (state.attachedPtySessions.has(sessionId)) sessionService.detachTerminal(sessionId)
          state.attachedPtySessions.add(sessionId)
          return rpcOk(id, { ...res.value, control: control.attach(conn, sessionId) })
        }

        case RPC_METHOD.TERMINAL_CONTROL: {
          const sessionId = asNonEmptyString(params.sessionId)
          const action = params.action
          if (!sessionId || (action !== 'take' && action !== 'release')) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Expected sessionId and take or release'))
          }
          const result = control.change(conn, sessionId, action)
          if (result.ok) releaseFlow(sessionId)
          return fromResult(id, result)
        }

        case RPC_METHOD.TERMINAL_DETACH: {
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
        }

        case RPC_METHOD.TERMINAL_RESIZE: {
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
            return rpcErr(id, createHarborError('CONFLICT', 'Take control before resizing a terminal'))
          }
          const res = sessionService.resizeTerminal(sessionId, cols, rows)
          return fromResult(id, res, () => ({ sessionId, cols, rows }))
        }

        case RPC_METHOD.TERMINAL_KILL: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          }
          const signal = asNonEmptyString(params.signal)
          if (params.remove !== undefined && params.remove !== false) {
            return rpcErr(id, createHarborError('CONFLICT', 'Use session.archive then session.delete with confirmation'))
          }
          const res = await sessionService.stopSession(sessionId, signal)
          return fromResult(id, res, () => ({ sessionId, killed: true }))
        }

        case RPC_METHOD.AGENT_CATALOG: {
          return rpcOk(id, await agentSupervisor.catalog())
        }

        case RPC_METHOD.AGENT_CREATE: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          const kind = (asNonEmptyString(params.agentKind) ??
            asNonEmptyString(params.kind)) as AgentKind | undefined
          if (!workspaceId || !kind) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'workspaceId and agentKind are required')
            )
          }

          const mode = params.mode === 'pty' ? 'pty' : params.mode === undefined || params.mode === 'structured' ? 'structured' : null
          if (mode === null) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'mode must be "structured" or "pty"')
            )
          }

          let cwd = asNonEmptyString(params.cwd)
          if (!cwd) {
            const ws = workspaceService.get(workspaceId)
            if (!ws) {
              return rpcErr(
                id,
                createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`)
              )
            }
            cwd = ws.path
          }

          const title = asOptionalString(params.title)
          const model = asNonEmptyString(params.model)
          const initialPrompt = asOptionalString(params.initialPrompt)
          const createdBySessionId = asNonEmptyString(params.createdBySessionId)
          const parent = createdBySessionId ? sessionService.getSession(createdBySessionId) : undefined
          const createdByBotId = asNonEmptyString(params.createdByBotId) ?? parent?.botId ?? undefined
          if (params.createdBySessionId !== undefined) {
            const project = workspaceService.get(workspaceId)
            if (!parent?.botId || parent.botId !== createdByBotId || parent.management !== 'active' ||
                !botService?.get(parent.botId) || !project || project.path !== cwd) {
              return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Worker origin or project'))
            }
          }
          const defaultSafetyMode = asNonEmptyString(params.defaultSafetyMode)
          const env = asOptionalStringRecord(params.env)
          const commandOverride = asNonEmptyString(params.commandOverride)
          const argsOverride = asOptionalStringArray(params.argsOverride)

          if (mode === 'pty') {
            let ptyCommand = commandOverride
            if (!ptyCommand) {
              const catalog = await agentSupervisor.catalog()
              const entry = catalog.find((item) => item.kind === kind)
              ptyCommand = entry?.resolvedBinaryPath ?? entry?.defaultCommand ?? kind
            }
            const termRes = await sessionService.createTerminalSession({
              workspaceId,
              cwd,
              title: title ?? `${kind} (pty)`,
              command: ptyCommand,
              agentKind: kind,
              createdBySessionId, createdByBotId,
              args: argsOverride,
              env
            })
            if (!termRes.ok) {
              return rpcErr(id, termRes.error)
            }
            return rpcOk(id, withApprovals(termRes.value.session))
          }

          const res = await agentSupervisor.createStructuredAgent({
            workspaceId,
            cwd,
            kind,
            title,
            model,
            initialPrompt,
            createdBySessionId, createdByBotId,
            defaultSafetyMode,
            env,
            commandOverride,
            argsOverride
          })
          return fromResult(id, res, withApprovals)
        }

        case RPC_METHOD.AGENT_SEND_TURN: {
          const sessionId = asNonEmptyString(params.sessionId)
          const content = asOptionalString(params.content)
          if (!sessionId || content === undefined) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'sessionId and content are required')
            )
          }
          const interrupt = asOptionalBoolean(params.interrupt)
          const rejected = denied(sessionId, interrupt ? 'interrupt' : 'send')
          if (rejected) return rejected
          const beforeSeq = agentSupervisor.lastAgentSeq(sessionId)
          const res = await agentSupervisor.sendTurn(
            sessionId,
            content,
            interrupt !== undefined ? { interrupt } : undefined
          )
          return fromResult(id, res, () => ({ sessionId, sent: true, beforeSeq }))
        }

        case RPC_METHOD.AGENT_APPROVE: {
          const sessionId = asNonEmptyString(params.sessionId)
          const requestId = asNonEmptyString(params.requestId)
          const decision = params.decision
          if (
            !sessionId ||
            !requestId ||
            (decision !== 'allow' && decision !== 'deny')
          ) {
            return rpcErr(
              id,
              createHarborError(
                'INVALID_ARGUMENT',
                'sessionId, requestId, and decision ("allow" | "deny") are required'
              )
            )
          }
          const reason = asOptionalString(params.reason)
          const rejected = denied(sessionId, 'approve')
          if (rejected) return rejected
          const res = await agentSupervisor.approve(sessionId, requestId, decision, reason)
          return fromResult(id, res, () => ({ sessionId, requestId, decision }))
        }

        case RPC_METHOD.AGENT_SET_CONFIG: {
          const sessionId = asNonEmptyString(params.sessionId)
          const configId = asNonEmptyString(params.configId)
          const value = asNonEmptyString(params.value)
          if (!sessionId || !configId || !value) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'sessionId, configId, and value are required')
            )
          }
          const rejected = denied(sessionId, 'configure')
          if (rejected) return rejected
          const res = await agentSupervisor.setConfigOption(sessionId, configId, value)
          return fromResult(id, res, (options) => ({ sessionId, options }))
        }

        case RPC_METHOD.AGENT_HIBERNATE: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          }
          const res = await sessionService.hibernateSession(sessionId)
          return fromResult(id, res, (session) => ({ session: withApprovals(session) }))
        }

        case RPC_METHOD.AGENT_READ_SUMMARY: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          }
          return fromResult(id, agentSupervisor.readLatestSummary(sessionId))
        }

        case RPC_METHOD.AGENT_WAIT_TURN: {
          const sessionId = asNonEmptyString(params.sessionId)
          if (!sessionId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'sessionId is required'))
          }
          const afterSeq = asOptionalInt(params.afterSeq)
          const timeoutMs = asOptionalInt(params.timeoutMs)
          const res = await agentSupervisor.waitForIdle(sessionId, {
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {})
          })
          return fromResult(id, res)
        }

        case RPC_METHOD.BOT_LIST: {
          if (!botService) {
            return rpcOk(id, [])
          }
          return rpcOk(id, botService.list())
        }

        case RPC_METHOD.BOT_CREATE_SESSION: {
          const botId = asNonEmptyString(params.botId)
          const title = asOptionalString(params.title)
          if (!botService) return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service unavailable'))
          if (!botId || (title && title.length > 120)) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'Invalid Bot or conversation title'))
          }
          return fromResult(id, await botService.createSession(botId, title), withApprovals)
        }

        case RPC_METHOD.BOT_CREATE: {
          if (!botService) {
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
          }
          const name = asNonEmptyString(params.name)
          const agentKind = (asNonEmptyString(params.agentKind) ??
            asNonEmptyString(params.kind)) as AgentKind | undefined
          if (!name || !agentKind) {
            return rpcErr(
              id,
              createHarborError('INVALID_ARGUMENT', 'name and agentKind are required')
            )
          }
          const purpose = asOptionalString(params.purpose)
          const model = asNonEmptyString(params.model)
          const res = await botService.create({
            name,
            purpose,
            agentKind,
            model
          })
          return fromResult(id, res)
        }

        case RPC_METHOD.BOT_UPDATE: {
          if (!botService) {
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
          }
          const botId = asNonEmptyString(params.botId)
          const name = asNonEmptyString(params.name)
          const purpose = asOptionalString(params.purpose)
          if (!botId || !name || purpose === undefined) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId, name and purpose are required'))
          }
          return fromResult(id, await botService.update({ botId, name, purpose }))
        }

        case RPC_METHOD.BOT_REMOVE: {
          if (!botService) {
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
          }
          const botId = asNonEmptyString(params.botId)
          if (!botId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
          }
          const res = await botService.remove(botId)
          return fromResult(id, res, () => ({ botId, removed: true }))
        }

        case RPC_METHOD.BOT_GET_MEMORY: {
          if (!botService) {
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
          }
          const botId = asNonEmptyString(params.botId)
          if (!botId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
          }
          const res = await botService.getMemory(botId)
          return fromResult(id, res)
        }

        case RPC_METHOD.BOT_SET_MEMORY: {
          if (!botService) {
            return rpcErr(id, createHarborError('UNAVAILABLE', 'Bot service is not configured'))
          }
          const botId = asNonEmptyString(params.botId)
          if (!botId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'botId is required'))
          }
          const soulMarkdown = asOptionalString(params.soulMarkdown)
          const memoryMarkdown = asOptionalString(params.memoryMarkdown)
          const res = await botService.setMemory({
            botId,
            soulMarkdown,
            memoryMarkdown
          })
          return fromResult(id, res)
        }

        case RPC_METHOD.AGENT_LIST_EXTERNAL: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          if (!workspaceId) {
            return rpcErr(id, createHarborError('INVALID_ARGUMENT', 'workspaceId is required'))
          }
          const ws = workspaceService.get(workspaceId)
          if (!ws) {
            return rpcErr(
              id,
              createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`)
            )
          }
          const kind = asNonEmptyString(params.agentKind) as AgentKind | undefined
          const res = await agentSupervisor.listExternalSessions({
            workspaceId,
            cwd: ws.path,
            kind
          })
          return fromResult(id, res, (sessions) => ({ sessions }))
        }

        case RPC_METHOD.AGENT_IMPORT_EXTERNAL: {
          const workspaceId = asNonEmptyString(params.workspaceId)
          const kind = asNonEmptyString(params.agentKind) as AgentKind | undefined
          const externalSessionId = asNonEmptyString(params.externalSessionId)
          if (!workspaceId || !kind || !externalSessionId) {
            return rpcErr(
              id,
              createHarborError(
                'INVALID_ARGUMENT',
                'workspaceId, agentKind, and externalSessionId are required'
              )
            )
          }
          const ws = workspaceService.get(workspaceId)
          if (!ws) {
            return rpcErr(
              id,
              createHarborError('NOT_FOUND', `Workspace not found: ${workspaceId}`)
            )
          }
          const title = asOptionalString(params.title)
          const res = await agentSupervisor.importExternalSession({
            workspaceId,
            cwd: ws.path,
            kind,
            externalSessionId,
            title
          })
          return fromResult(id, res, withApprovals)
        }

        case RPC_METHOD.AGENT_SUBSCRIBE:
        case RPC_METHOD.AGENT_UNSUBSCRIBE:
        case RPC_METHOD.AGENT_HISTORY:
          return state.agentSubscriptions.handle(id, method, params, remote)

        case RPC_METHOD.AGENT_HOOK: {
          const sessionId = asNonEmptyString(params.sessionId)
          const agentKind = asNonEmptyString(params.agentKind) as AgentKind | undefined
          const hookName = asNonEmptyString(params.hookName)
          if (!sessionId || !agentKind || !hookName) {
            return rpcErr(
              id,
              createHarborError(
                'INVALID_ARGUMENT',
                'sessionId, agentKind, and hookName are required'
              )
            )
          }
          const res = agentSupervisor.ingestHook({
            sessionId,
            agentKind,
            hookName,
            payload: params.payload
          })
          return fromResult(id, res)
        }

        default: {
          return rpcErr(id, createHarborError('NOT_FOUND', `Unknown RPC method: ${method}`))
        }
      }
    },

    onPtyWrite(conn: DispatcherConnection, sessionId: SessionId, data: Uint8Array): void {
      if (!control.canWrite(conn, sessionId) || !sessionService.acceptsRuntimeInput(sessionId)) return
      diagnostics.record({ name: 'pty.write', source: endpoint(conn), target: 'service', connectionId: conn.id, sessionId, phase: 'stream' })
      ptyRuntime.write(sessionId, data)
    },

    onPtyFencedWrite(
      conn: DispatcherConnection,
      sessionId: SessionId,
      expectedFgPgid: number,
      data: Uint8Array
    ): void {
      if (!control.canWrite(conn, sessionId) || !sessionService.acceptsRuntimeInput(sessionId)) return
      diagnostics.record({ name: 'pty.fencedWrite', source: endpoint(conn), target: 'service', connectionId: conn.id, sessionId, phase: 'stream' })
      ptyRuntime.fencedWrite(sessionId, expectedFgPgid, data)
    },

    onPtyFlow(conn: DispatcherConnection, sessionId: SessionId, action: 'pause' | 'resume'): void {
      if (!control.canWrite(conn, sessionId)) return
      diagnostics.record({ name: 'pty.flow', source: endpoint(conn), target: 'service', connectionId: conn.id, sessionId, phase: 'stream' })
      if (action === 'pause') {
        if (ptyRuntime.pause(sessionId).ok) paused.set(sessionId, conn)
      } else releaseFlow(sessionId)
    }
  }

  return {
    handler: { ...handler, onRpcRequest: guardRequests(diagnostics, runtime, handler.onRpcRequest) },
    dispose(): void {
      unsubPtyData()
      unsubEventBus()
      connections.clear()
      if (!deps.diagnostics) diagnostics.dispose()
    }
  }
}
