import type {
  AgentConfigOption,
  AgentEvent,
  AgentQuotaMode,
  AgentQuotaSnapshot,
  ForegroundProcessSnapshot,
  PermissionTier
} from '../../events/index.js'
import type { ResolvedChatAttachment, AgentKind, RequestId, Result, SessionId, WorkspaceId } from '../../primitives/index.js'
import type { HostedProcessInfo, IProcessHostClient } from './process-host-port.js'

export interface StructuredAgentSpawnOptions {
  /** Per-session input copies only. Never grant access to the attachment archive. */
  readonly attachmentDir?: string
  /** Set by the supervisor only for a bot's managed home, never its project sessions. */
  readonly isBotHome?: boolean
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly model?: string
  readonly effort?: string
  readonly safetyMode?: PermissionTier
  /**
   * Run in strict text/JSON reply-only isolation: disable tools, external MCPs, and
   * CLI session persistence; hard-deny and terminate on any tool or permission request.
   */
  readonly replyOnly?: boolean
  readonly initialPrompt?: string
  readonly resumeExternalSessionId?: string
  readonly resumeMode?: 'resume' | 'load'
  readonly env?: Readonly<Record<string, string>>
  readonly commandOverride?: string
  readonly argsOverride?: readonly string[]
  readonly processHost?: IProcessHostClient
}

export interface StructuredAgentAttachOptions {
  readonly processHost: IProcessHostClient
  readonly hostedProcess: HostedProcessInfo
  readonly cwd: string
  readonly workspaceId: WorkspaceId
}

export interface ExternalAgentSessionSummary {
  readonly externalSessionId: string
  readonly agentKind: AgentKind
  readonly cwd: string
  readonly title: string
  readonly updatedAtMs?: number
}

export interface IStructuredAgentSession {
  readonly sessionId: SessionId
  readonly agentKind: AgentKind
  sendTurn(content: string, options?: { readonly readOnly?: boolean; readonly interrupt?: boolean; readonly attachments?: readonly ResolvedChatAttachment[] }): Promise<Result<void>>
  resolveApproval(requestId: RequestId, decision: 'allow' | 'deny', reason?: string): Promise<Result<void>>
  setConfigOption?(configId: string, value: string): Promise<Result<readonly AgentConfigOption[]>>
  stop(): Promise<Result<void>>
  /** Detach the controller handle without terminating the underlying hosted process (hot handover). */
  detach?(): Promise<void>
  onEvent(listener: (event: AgentEvent) => void): () => void
}

export interface AgentAdapterManifest {
  readonly kind: AgentKind
  readonly displayName: string
  readonly descriptionZh?: string
  readonly description: string
  readonly defaultCommand: string
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly supportsResume?: boolean
  readonly supportsInterrupt?: boolean
  readonly modelInput?: 'text' | 'catalog'
  readonly supportsConfig?: boolean
  readonly supportsExternalDiscovery?: boolean
  readonly supportsQuota?: boolean
  readonly quotaMode?: AgentQuotaMode
  readonly installHint?: string
  readonly homepage?: string
  readonly source: 'builtin' | 'plugin'
}

export interface AgentCatalogEntry extends AgentAdapterManifest {
  readonly installed: boolean
  readonly resolvedBinaryPath: string | null
}

export interface AgentAdapterPlugin {
  readonly apiVersion: 1
  readonly manifest: Omit<AgentAdapterManifest, 'source'>
  createAdapter(): IAgentAdapter
}

export interface AgentQuotaQueryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly commandOverride?: string
  readonly signal?: AbortSignal
}

export interface IAgentAdapter {
  readonly kind: AgentKind
  readonly supportsStructured: boolean
  readonly manifest: AgentAdapterManifest
  listModels?(): Promise<readonly { name: string; levels: readonly string[] }[]>
  resolveBinary?(env?: Readonly<Record<string, string | undefined>>): Promise<string | null>
  getQuota?(options?: AgentQuotaQueryOptions): Promise<Result<AgentQuotaSnapshot>>
  spawnStructured(options: StructuredAgentSpawnOptions): Promise<Result<IStructuredAgentSession>>
  attachStructured?(options: StructuredAgentAttachOptions): Promise<Result<IStructuredAgentSession>>
  listExternalSessions?(options: {
    readonly cwd: string
    readonly env?: Readonly<Record<string, string>>
    readonly commandOverride?: string
  }): Promise<Result<readonly ExternalAgentSessionSummary[]>>
}

export interface AgentDetectionResult {
  readonly agentKind: AgentKind
  readonly confidence: number
  readonly detectedBy: 'process' | 'hook'
}

export interface IAgentDetector {
  detectFromProcess(snapshot: ForegroundProcessSnapshot): AgentDetectionResult | null
}

export interface AgentHookPayload {
  readonly sessionId: SessionId
  readonly agentKind: AgentKind
  readonly hookName: string
  readonly payload: unknown
}

export interface IHookBridge {
  parseHook(raw: AgentHookPayload): readonly AgentEvent[]
}

export interface IAgentRegistry {
  getAdapter(kind: AgentKind): IAgentAdapter | undefined
  listKinds(): readonly AgentKind[]
  listManifests(): readonly AgentAdapterManifest[]
  catalog(): Promise<readonly AgentCatalogEntry[]>
  register(adapter: IAgentAdapter): void
  unregister(kind: AgentKind): boolean
  readonly detector: IAgentDetector
  readonly hookBridge: IHookBridge
}
