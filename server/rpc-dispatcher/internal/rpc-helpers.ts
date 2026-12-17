import {
  createHarborError,
  type AgentModelOptions,
  type DaemonPidMetadata,
  type HarborError,
  type IEventBus,
  type IPtyRuntime,
  type IWorkspaceService,
  type LanStatus,
  type Result,
  type RpcResponse,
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
  readonly interactions?: ReturnType<typeof import('@harbor/core').createInteractions>
  readonly readResource?: (params: import('@harbor/contracts').RequestParams<'resource.read'>) =>
    Promise<import('@harbor/contracts').RequestResults['resource.read']>
  readonly manageMemory?: (params: import('@harbor/contracts').RequestParams<'memory.manage'>) =>
    Promise<import('@harbor/contracts').RequestResults['memory.manage']>
  readonly queues?: ReturnType<typeof import('@harbor/core').createMessageQueues>
  readonly queueTurn?: (id: string) => { seq: number; outcome?: string }
  readonly attachments?: import('@harbor/core').ChatAttachmentStore
  readonly admitBusiness?: (method: string, params: Record<string, unknown>) => (() => void) | undefined
  readonly plugins?: (params: Record<string, unknown>) => Promise<unknown>
  readonly defaults?: import('@harbor/contracts').DefaultsStore
  readonly modelOptions?: (kind?: string) => Promise<AgentModelOptions[]>
  readonly diagnostics?: Readonly<RuntimeDiagnostics>
  readonly onNodeDisconnect?: (id: string) => void
  readonly onNodeRequest?: (method: string, params: Record<string, unknown>, conn: TransportConnection) => Promise<unknown>
  readonly onLanRequest?: (
    method: string,
    params: Record<string, unknown>
  ) => Promise<Result<LanStatus>>
  readonly ptyRuntime: IPtyRuntime
  readonly workspaceService: IWorkspaceService
  readonly sessionService: ISessionService
  readonly agentSupervisor: IAgentSupervisor
  readonly workers?: import('@harbor/core').WorkerService
  readonly notifications?: {
    watch(worker: string, parent: string, after: number): void
    acknowledge(worker: string, parent: string, seq: number): void
  }
  readonly guardWorker?: (command: string, args: readonly string[], workspace: string) => [string, readonly string[]]
  readonly tasks?: ReturnType<typeof import('@harbor/core').createTaskService>
  readonly botService?: IBotService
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
  readonly interactionReply?: boolean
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
  readonly connections: ReadonlyMap<string, ConnectionState>
  readonly control: ReturnType<typeof createTerminalControl>
  withApprovals(session: SessionRecord): SessionRecord
  denied(id: string, sessionId: SessionId, action: SessionAction): RpcResponse | undefined
  releaseFlow(id: SessionId): void
  detach(conn: TransportConnection, id: SessionId): Result<void>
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
