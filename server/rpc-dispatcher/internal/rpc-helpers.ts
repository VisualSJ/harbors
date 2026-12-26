import {
  createHarborError,
  isEffortCompatibleWithModel,
  normalizePermissionTier,
  resolveDefaults,
  type AgentModelOptions,
  type AuthzPort,
  type DaemonPidMetadata,
  type DefaultsModelOptionShape,
  type HarborError,
  type IEventBus,
  type IPtyRuntime,
  type IWorkspaceService,
  type PermissionTier,
  type Result,
  type RpcResponse,
  type SecurityAuditPort,
  type SessionAction,
  type SessionId,
  type SessionRecord
} from '@harbor/contracts'
import type {
  IAgentSupervisor,
  IBotService,
  ISessionService,
  RuntimeDiagnostics
} from '@harbor/core'
import type { TransportConnection } from '../../transport-common/index.js'
import type { createAgentSubscriptions } from './agent-history.js'
import type { createTerminalControl } from './terminal-control.js'

export interface RpcDispatcherDeps {
  readonly authz?: AuthzPort
  readonly securityAudit?: SecurityAuditPort
  readonly readResource?: (params: import('@harbor/contracts').RequestParams<'resource.read'>) =>
    Promise<import('@harbor/contracts').RequestResults['resource.read']>
  readonly manageMemory?: (params: import('@harbor/contracts').RequestParams<'memory.manage'>) =>
    Promise<import('@harbor/contracts').RequestResults['memory.manage']>
  readonly queues?: ReturnType<typeof import('@harbor/core').createMessageQueues>
  readonly queueTurn?: (id: string) => { seq: number; outcome?: string }
  readonly attachments?: import('@harbor/core').ChatAttachmentStore
  readonly admitBusiness?: (method: string, params: Record<string, unknown>) => (() => void) | undefined
  readonly plugins?: (params: Record<string, unknown>) => Promise<unknown>
  readonly manageAutostart?: (
    action: import('@harbor/contracts').DaemonAutostartParams['action']
  ) => Promise<import('@harbor/contracts').DaemonAutostartResult>
  readonly defaults?: import('@harbor/contracts').DefaultsStore
  readonly modelOptions?: (kind?: string) => Promise<AgentModelOptions[]>
  readonly manageAgentPlugins?: (
    params: import('@harbor/contracts').AgentPluginsParams,
    canManageLocal: boolean
  ) => Promise<Result<import('@harbor/contracts').AgentPluginsResult>>
  readonly diagnostics?: Readonly<RuntimeDiagnostics>
  readonly onNodeDisconnect?: (id: string) => void
  readonly onNodeRequest?: (method: string, params: Record<string, unknown>, conn: TransportConnection) => Promise<unknown>
  readonly listPeerBots?: () => Promise<readonly {
    readonly hostId: string
    readonly hostName: string
    readonly online: boolean
    readonly bots: readonly { readonly botId: string; readonly name: string }[]
  }[]>
  readonly resolvePeerHost?: (host: string) => string
  readonly delegatePeer?: (
    targetHost: string,
    input: Omit<Extract<import('@harbor/contracts').NodeOperation, { op: 'delegate' }>, 'op'>
  ) => Promise<{ readonly hostId: string; readonly hostName?: string } & import('@harbor/contracts').NodeDelegateResult>
  readonly reconcileRemote?: (dispatchId?: string) => Promise<void>
  readonly onHubRequest?: (
    method: string,
    params: Record<string, unknown>,
    stillAuthorized?: () => boolean
  ) => Promise<Result<unknown>>
  readonly ptyRuntime: IPtyRuntime
  readonly workspaceService: IWorkspaceService
  readonly sessionService: ISessionService
  readonly agentSupervisor: IAgentSupervisor
  readonly workers?: import('@harbor/core').WorkerService
  readonly notifications?: {
    watch(worker: string, parent: string, after: number): void
    acknowledge(worker: string, parent: string, seq: number): void
  }
  readonly tasks?: ReturnType<typeof import('@harbor/core').createTaskService>
  readonly onTasksChanged?: () => void
  readonly getTaskSyncMeta?: () => {
    readonly nodeId: string
    readonly localName?: string
    readonly clockDrifts: readonly { readonly peerNodeId: string; readonly driftMs: number }[]
  }
  readonly disableTaskSyncPeer?: (peerNodeId: string) => void | Promise<void>
  readonly resolveTaskPeerName?: (hostId: string) => { readonly name: string; readonly online: boolean } | undefined
  readonly stopLocalTaskSessions?: (sessionIds: readonly string[]) => Promise<string[]>
  readonly readSessionPreview?: (sessionId: SessionId) => string | undefined
  readonly botService?: IBotService
  readonly evolution?: import('@harbor/core').EvolutionService
  readonly eventBus: IEventBus
  readonly getMetadata: () => DaemonPidMetadata
  readonly getProcessHostStatus?: () => Promise<Readonly<Record<string, unknown>>>
  readonly onShutdown: (options?: { readonly stopProcessHost?: boolean }) => void | Promise<void>
}

export interface ConnectionState {
  readonly conn: TransportConnection
  readonly attachedPtySessions: Set<SessionId>
  readonly agentSubscriptions: ReturnType<typeof createAgentSubscriptions>
}

export interface RpcCallContext {
  readonly id: string
  readonly method: string
  readonly params: Record<string, unknown>
  readonly conn: TransportConnection
  readonly state: ConnectionState
  readonly remote: boolean
}

export type RpcMethodHandler = (call: RpcCallContext) => RpcResponse | Promise<RpcResponse>
export type RpcMethodTable = Readonly<Record<string, RpcMethodHandler>>

export interface DispatcherContext {
  readonly deps: RpcDispatcherDeps
  waitForRemoteStops?(ids: readonly string[]): Promise<void>
  readonly connections: ReadonlyMap<string, ConnectionState>
  readonly control: ReturnType<typeof createTerminalControl>
  withApprovals(session: SessionRecord): SessionRecord
  denied(id: string, sessionId: SessionId, action: SessionAction): RpcResponse | undefined
  releaseFlow(id: SessionId): void
  detach(conn: TransportConnection, id: SessionId): Result<void>
}

export function auditSubjectForConn(conn?: TransportConnection): string {
  if (!conn) return 'system:internal'
  if (conn.deviceId) return `device:${conn.deviceId.slice(0, 12)}`
  if (conn.managedSessionId) return `agent:${conn.managedSessionId.slice(0, 24)}`
  return `${conn.transport}:${conn.clientKind}`
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

export function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asOptionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

export function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

export function asOptionalStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every((item) => typeof item === 'string')) return undefined
  return value as string[]
}

export function asOptionalStringRecord(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v !== 'string') return undefined
    out[k] = v
  }
  return out
}

export function rpcOk(id: string, result: unknown): RpcResponse {
  return { id, result }
}

export function rpcErr(id: string, error: HarborError): RpcResponse {
  return { id, error }
}

export function rpcUnavailable(id: string, message: string): RpcResponse {
  return rpcErr(id, createHarborError('UNAVAILABLE', message))
}

export function withRequiredDep<T>(
  getDep: () => T | undefined,
  unavailableMessage: string,
  handler: (dep: T, call: RpcCallContext) => RpcResponse | Promise<RpcResponse>
): RpcMethodHandler {
  return (call) => {
    const dep = getDep()
    if (!dep) return rpcUnavailable(call.id, unavailableMessage)
    return handler(dep, call)
  }
}

export async function rpcTry<T>(
  id: string,
  code: HarborError['code'],
  fallbackMessage: string,
  fn: () => T | Promise<T>
): Promise<RpcResponse> {
  try {
    return rpcOk(id, await fn())
  } catch (error) {
    return rpcErr(
      id,
      createHarborError(code, error instanceof Error ? error.message : fallbackMessage)
    )
  }
}

export function fromResult<T>(
  id: string,
  res: Result<T>,
  mapValue?: (value: T) => unknown
): RpcResponse {
  if (!res.ok) {
    return rpcErr(id, res.error)
  }
  return rpcOk(id, mapValue ? mapValue(res.value) : res.value)
}

export function checkSessionAction(
  session: SessionRecord | undefined,
  id: string,
  action: SessionAction
): RpcResponse | undefined {
  if (!session) return rpcErr(id, createHarborError('NOT_FOUND', 'Session not found'))
  if (!session.capabilities?.includes(action)) {
    return rpcErr(id, createHarborError('CONFLICT', 'Session action unavailable: ' + action))
  }
  return undefined
}

export function resolveEffectiveSessionTier(
  session: SessionRecord | undefined,
  deps: Pick<RpcDispatcherDeps, 'agentSupervisor' | 'botService' | 'defaults'>,
  fallbackBotId?: string
): { readonly tier: PermissionTier; readonly hasExplicitPolicy: boolean } {
  const ownerBotId = session?.botId ?? session?.createdByBotId ?? fallbackBotId
  const ownerBot = ownerBotId ? deps.botService?.get(ownerBotId) : undefined
  const agentKind = session?.agentKind ?? ownerBot?.agentKind ?? undefined

  const liveModeVal = session && deps.agentSupervisor.hasLiveSession?.(session.sessionId)
    ? deps.agentSupervisor
        .readAgentHistory?.(session.sessionId, { limit: 1 }, true)
        ?.configOptions?.find((o) => o.id === 'mode')?.currentValue
    : undefined
  const liveTier = normalizePermissionTier(liveModeVal, agentKind)
  if (liveTier) return { tier: liveTier, hasExplicitPolicy: true }

  const launchTier = normalizePermissionTier(session?.launch?.safetyMode, agentKind)
  if (launchTier) return { tier: launchTier, hasExplicitPolicy: true }

  const resolved = resolveDefaults(deps.defaults?.list() ?? [], {
    botId: session?.botId ?? fallbackBotId,
    createdByBotId: session?.createdByBotId,
    botAgent: ownerBot?.agentKind,
    selected: agentKind
  })
  if (resolved.safetyMode) {
    return { tier: resolved.safetyMode, hasExplicitPolicy: true }
  }

  const fallback: PermissionTier = liveTier ?? 'default'
  return {
    tier: fallback,
    hasExplicitPolicy: false
  }
}

export interface EffectiveSessionConfig {
  readonly agentKind?: import('@harbor/contracts').AgentKind
  readonly model?: string
  readonly effort?: string
  readonly safetyMode: PermissionTier
  readonly hasExplicitSafety: boolean
  readonly nativeMode?: string
}

type ModelSelection = Pick<EffectiveSessionConfig, 'model' | 'effort'>

export function resolveWorkerModel(
  base: ModelSelection,
  override: ModelSelection,
  agentKind?: string,
  modelOptions?: readonly DefaultsModelOptionShape[]
) {
  const model = override.model ?? base.model
  const canKeepBaseEffort =
    !override.model ||
    override.model === base.model ||
    (Boolean(modelOptions) &&
      isEffortCompatibleWithModel(base.effort, agentKind, model, modelOptions))
  const effort = override.effort ?? (canKeepBaseEffort ? base.effort : undefined)
  return { model, effort }
}

export function resolveEffectiveSessionConfig(
  session: SessionRecord | undefined,
  deps: Pick<RpcDispatcherDeps, 'agentSupervisor' | 'botService' | 'defaults'>,
  fallbackBotId?: string
): EffectiveSessionConfig {
  const ownerBotId = session?.botId ?? session?.createdByBotId ?? fallbackBotId
  const ownerBot = ownerBotId ? deps.botService?.get(ownerBotId) : undefined
  const resolved = resolveDefaults(deps.defaults?.list() ?? [], {
    botId: session?.botId ?? fallbackBotId,
    createdByBotId: session?.createdByBotId,
    botAgent: ownerBot?.agentKind,
    selected: session?.agentKind ?? undefined
  })
  const agentKind = (session?.agentKind ?? ownerBot?.agentKind ?? resolved.agent) as
    | import('@harbor/contracts').AgentKind
    | undefined

  const liveOptions =
    session && deps.agentSupervisor.hasLiveSession?.(session.sessionId)
      ? deps.agentSupervisor.readAgentHistory?.(session.sessionId, { limit: 1 }, true)
          ?.configOptions
      : undefined
  const liveModelOpt = liveOptions?.find((o) => o.id === 'model')?.currentValue
  const liveEffortOpt = liveOptions?.find((o) => o.id === 'thought_level')?.currentValue
  const liveModeOpt = liveOptions?.find((o) => o.id === 'mode')?.currentValue

  // When a parent session record exists, its launch snapshot already captured initial defaults;
  // an omitted launch.model / launch.effort (or 'cli-default' live option) means CLI default
  // and MUST NOT be reverse-overwritten back to resolved Bot/plugin defaults.
  const model =
    liveModelOpt !== undefined
      ? liveModelOpt === 'cli-default' || !liveModelOpt.trim()
        ? undefined
        : liveModelOpt.trim()
      : session
        ? session.launch?.model
        : resolved.model

  const effort =
    liveEffortOpt !== undefined
      ? liveEffortOpt === 'cli-default' || !liveEffortOpt.trim()
        ? undefined
        : liveEffortOpt.trim()
      : session
        ? session.launch?.effort
        : (!model || model === resolved.model ? resolved.effort : undefined)

  const safety = resolveEffectiveSessionTier(session, deps, fallbackBotId)
  const liveModeIsStandardTier =
    liveModeOpt !== undefined && Boolean(normalizePermissionTier(liveModeOpt, agentKind))
  const nativeMode = liveModeIsStandardTier
    ? undefined
    : liveModeOpt?.trim()
      ? liveModeOpt.trim()
      : session
        ? (session.launch?.runtimeNativeMode ?? session.launch?.nativeLaunchMode)
        : resolved.nativeLaunchMode
  return {
    ...(agentKind ? { agentKind } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    safetyMode: safety.tier,
    hasExplicitSafety: safety.hasExplicitPolicy,
    ...(nativeMode ? { nativeMode } : {})
  }
}
