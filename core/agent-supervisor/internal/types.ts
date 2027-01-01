import type { ResolvedChatAttachment } from '@harbor/contracts'
import path from 'node:path'
import type {
  AgentCatalogEntry,
  WorkerNotice,
  AgentConfigOption,
  AgentDetectionResult,
  AgentEvent,
  AgentEventEnvelope,
  AgentHistoryPage,
  AgentHistoryQuery,
  AgentHookPayload,
  AgentKind,
  AgentQuotaSnapshot,
  BotId,
  ExternalAgentSessionSummary,
  HostedProcessInfo,
  IAgentRegistry,
  IEventBus,
  IProcessHostClient,
  IPtyRuntime,
  ISessionStorage,
  IStructuredAgentSession,
  RequestId,
  Result,
  SessionDelegationOrigin,
  SessionId,
  SessionRecord,
  TraceContext,
  WorkspaceId
} from '@harbor/contracts'
import type { RuntimeDiagnostics } from '../../event-bus/index.js'
import type { ISessionService, UpdateAgentStateInput } from '../../session/index.js'
import type {
  AgentDispatchSummary,
  AgentTurnSummary,
  DispatchSummaryOptions
} from './history.js'

export type {
  AgentDispatchSummary,
  AgentTurnSummary,
  DispatchSummaryOptions
} from './history.js'

export interface RateLimitRetryOptions {
  readonly enabled?: boolean
  readonly maxAttempts?: number
  readonly backoffStepsMs?: readonly number[]
  readonly maxWaitMs?: number
  readonly explicitBufferMs?: number
  readonly jitterRange?: number
  readonly now?: () => number
  readonly random?: () => number
}

export const DEFAULT_IDLE_HIBERNATE_MS = 30 * 60 * 1000

export interface AgentSupervisorOptions {
  readonly attachmentDir?: (sessionId: SessionId) => string
  readonly defaults?: import('@harbor/contracts').DefaultsStore
  readonly diagnostics?: RuntimeDiagnostics
  readonly storage: ISessionStorage
  readonly eventBus: IEventBus
  readonly sessionService: ISessionService
  readonly ptyRuntime: IPtyRuntime
  readonly agentRegistry: IAgentRegistry
  readonly processHost?: IProcessHostClient
  readonly idleHibernateMs?: number
  readonly harborHome?: string
  readonly harborBinDir?: string
  readonly turnContext?: (sessionId: string, content: string) => string
  readonly beforeSessionSpawn?: (session: SessionRecord) => Promise<void>
  readonly resolveTaskId?: (session: {
    readonly sessionId: SessionId
    readonly createdBySessionId?: SessionId | null
  }) => string | undefined
  readonly hasQueuedWork?: (sessionId: SessionId) => boolean
  readonly rateLimitRetry?: RateLimitRetryOptions
}

export interface CreateStructuredAgentInput {
  readonly reservedSessionId?: SessionId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind: AgentKind
  readonly title?: string
  readonly model?: string
  readonly effort?: string
  readonly speed?: string
  readonly preResolvedModelConfig?: boolean
  readonly initialPrompt?: string
  readonly lazy?: boolean
  readonly botId?: BotId | null
  readonly createdBySessionId?: SessionId | null
  readonly createdByBotId?: BotId | null
  readonly sideOfSessionId?: SessionId | null
  readonly automated?: boolean
  readonly delegatedFrom?: SessionDelegationOrigin
  readonly managedWorktree?: import('@harbor/contracts').ManagedWorkerWorktree
  readonly defaultSafetyMode?: string
  readonly nativeLaunchMode?: { readonly agent: string; readonly value: string }
  readonly runtimeNativeMode?: { readonly agent: string; readonly value: string }
  readonly fallbackUnsupportedSafetyToDefault?: boolean
  readonly env?: Readonly<Record<string, string>>
  readonly commandOverride?: string
  readonly argsOverride?: readonly string[]
}

export interface ListExternalSessionsInput {
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind?: AgentKind
}

export interface ImportExternalSessionInput {
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly kind: AgentKind
  readonly externalSessionId: string
  readonly title?: string
}

export interface IAgentSupervisor {
  refreshIdleTimer?(id:string):void
  hasPendingCreations(): boolean
  hasLiveSession(sessionId: SessionId): boolean
  supportsResume(kind: AgentKind, sessionId?: SessionId): boolean
  supportsInterrupt(kind: AgentKind, sessionId?: SessionId): boolean
  supportsConfigure(sessionId: SessionId, kind: AgentKind): boolean
  catalog(): Promise<readonly AgentCatalogEntry[]>
  queryQuotas?(input?: {
    readonly agentKind?: AgentKind
    readonly refresh?: boolean
  }): Promise<readonly AgentQuotaSnapshot[]>
  discoverCommands?(input: {
    readonly sessionId?: SessionId
    readonly agentKind?: AgentKind
    readonly cwd?: string
    readonly userHomeDir?: string
  }): Promise<readonly import('@harbor/contracts').AgentComposerCommand[]>
  createStructuredAgent(input: CreateStructuredAgentInput): Promise<Result<SessionRecord>>
  listExternalSessions(
    input: ListExternalSessionsInput
  ): Promise<Result<readonly ExternalAgentSessionSummary[]>>
  importExternalSession(input: ImportExternalSessionInput): Promise<Result<SessionRecord>>
  sendTurn(
    sessionId: SessionId,
    content: string,
    options?: {
      readonly attachments?: readonly ResolvedChatAttachment[]
      readonly clientMessageId?: string
      readonly readOnly?: boolean
      readonly beforeSend?: () => boolean
      readonly userMessage?: boolean
      readonly workerContext?:string
      readonly workerNotice?: WorkerNotice
      readonly interrupt?: boolean
      readonly questionReply?: import('@harbor/contracts').AgentQuestionReply
    }
  ): Promise<Result<void>>
  approve(
    sessionId: SessionId,
    requestId: RequestId,
    decision: 'allow' | 'deny',
    reason?: string
  ): Promise<Result<void>>
  setConfigOption(
    sessionId: SessionId,
    configId: string,
    value: string
  ): Promise<Result<readonly AgentConfigOption[]>>
  hibernate(sessionId: SessionId): Promise<Result<SessionRecord>>
  readLatestSummary(sessionId: SessionId, throughSeq?:number): Result<AgentTurnSummary>
  readDispatchSummary?(
    sessionId: SessionId,
    options: DispatchSummaryOptions
  ): Result<AgentDispatchSummary>
  waitForIdle(
    sessionId: SessionId,
    options?: { readonly afterSeq?: number; readonly timeoutMs?: number }
  ): Promise<Result<AgentTurnSummary>>
  abortExecution?(
    sessionId: SessionId,
    options?: {
      readonly outcome?: 'interrupted' | 'failed'
      readonly reason?: string
      readonly forceKill?: boolean
    }
  ): Promise<Result<void>>
  stop(sessionId: SessionId): Promise<Result<void>>
  probePtySession(sessionId: SessionId): Promise<Result<AgentDetectionResult | null>>
  ingestHook(payload: AgentHookPayload): Result<readonly AgentEventEnvelope[]>
  listAgentEvents(sessionId: SessionId, afterSeq?: number): readonly AgentEventEnvelope[]
  lastAgentSeq(sessionId: SessionId): number
  pendingApprovalCount(sessionId: SessionId): number
  getPendingApproval?(sessionId: SessionId, requestId: RequestId): AgentEventEnvelope | undefined
  readAgentHistory(
    sessionId: SessionId,
    query: AgentHistoryQuery,
    includeRuntime?: boolean
  ): AgentHistoryPage
  attachHostedSession?(info: HostedProcessInfo): Promise<Result<SessionRecord>>
  dispose(options?: { readonly preserveHosted?: boolean }): Promise<void>
}

export interface PendingApprovalEntry {
  localId: RequestId
  envelope: AgentEventEnvelope
  resolving: boolean
  submission?: TraceContext
  commitFailed?: boolean
}

export interface ActiveStructuredHandle {
  systemContextApplied?: boolean
  appliedMode?: string
  sending?: boolean
  draining?: boolean
  readonly adapterInstance?: import('@harbor/contracts').IAgentAdapter
  readonly adapterGeneration: number
  readonly supportsInterrupt: boolean
  readonly supportsResume: boolean
  readonly liveSession: IStructuredAgentSession
  readonly unsubscribe: () => void
  readonly approvals: Map<RequestId, PendingApprovalEntry>
  workerContext?: string
  notification?: { content: string; notice: WorkerNotice }
  nextTurn?: TraceContext
  turn?: { id: string; trace: TraceContext }
  stopping: boolean
}

export interface RecordEventOptions {
  readonly switchPatch?: UpdateAgentStateInput
  readonly permanentExit?: boolean
  readonly localId?: RequestId
  readonly detectedKind?: AgentKind
  readonly bypassRetry?: boolean
}

export function isGenericDefaultTitle(title: string, agentKind: AgentKind | null): boolean {
  const normalized = title.trim().toLowerCase()
  if (normalized === '' || normalized === 'agent' || normalized === 'new chat' || normalized === '新对话') return true
  if (/^#\d+$/.test(normalized)) return true
  if (agentKind && normalized === `${agentKind.toLowerCase()} agent`) return true
  return false
}

export function summarizePromptTitle(prompt: string, maxLength = 42): string | null {
  const firstLine = prompt
    .split('\n')
    .map((line) => line.replace(/^[#>*\-\s`]+/, '').trim())
    .find((line) => line.length > 0)
  if (!firstLine) return null
  if (firstLine.length <= maxLength) return firstLine
  return `${firstLine.slice(0, maxLength - 1).trimEnd()}…`
}

export function deriveSessionPatch(
  event: AgentEvent,
  currentSession?: SessionRecord
): UpdateAgentStateInput | null {
  switch (event.type) {
    case 'agent.detected':
      return { agentMode: event.mode, agentKind: event.agentKind, attachmentCapabilities: event.attachmentCapabilities }
    case 'agent.session_bound':
      return {
        externalSessionId: event.externalSessionId,
        resumable: event.resumable,
        ...(event.title &&
        event.title.trim().length > 0 &&
        (!currentSession || isGenericDefaultTitle(currentSession.title, currentSession.agentKind))
          ? { title: event.title.trim() }
          : {})
      }
    case 'session.status':
      return { status: event.status }
    case 'turn.started': {
      const autoTitle =
        event.userPrompt &&
        currentSession &&
        isGenericDefaultTitle(currentSession.title, currentSession.agentKind)
          ? summarizePromptTitle(event.userPrompt)
          : null
      return {
        status: 'running',
        ...(autoTitle ? { title: autoTitle } : {})
      }
    }
    case 'approval.requested':
      return { status: 'waiting_approval' }
    case 'approval.resolved':
      return { status: 'running' }
    case 'turn.finished':
      return { status: event.outcome === 'failed' ? 'error' : 'idle' }
    case 'agent.exited':
      return event.confirmed ? { status: 'exited' } : null
    case 'message.delta':
    case 'tool.started':
    case 'tool.finished':
    case 'config.updated':
    case 'commands.updated':
    case 'quota.updated':
      return null
  }
}

export function buildSessionEnv(
  sessionId: SessionId,
  baseEnv: Readonly<Record<string, string>> | undefined,
  botId: BotId | null | undefined,
  harborHome: string | undefined,
  harborBinDir: string | undefined,
  worker?: string | null,
  delegatedBy?: string | null,
  taskId?: string | null
): Readonly<Record<string, string>> | undefined {
  const merged: Record<string, string> = {
    ...baseEnv,
    HARBOR_SESSION_ID: sessionId,
    HARBOR_MANAGED_AGENT: '1'
  }
  if (!botId && worker) merged.HARBOR_WORKER_OWNER = worker
  if (botId) {
    merged.HARBOR_BOT_SESSION_ID = sessionId
    merged.HARBOR_BOT_ID = botId
    if (delegatedBy || worker) {
      merged.HARBOR_DELEGATED_BY = delegatedBy || worker || '1'
    }
  }
  if (taskId && !merged.HARBOR_TASK_ID) {
    merged.HARBOR_TASK_ID = taskId
  }
  if (harborHome) {
    merged.HARBOR_HOME = harborHome
  }
  if (harborBinDir) {
    const existingPath = merged.PATH ?? process.env.PATH ?? ''
    merged.PATH = existingPath
      ? `${harborBinDir}${path.delimiter}${existingPath}`
      : harborBinDir
  }
  return merged
}
