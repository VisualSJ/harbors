import type {
  AgentAdapterManifest,
  AgentCatalogEntry,
  AgentConfigOption,
  AgentEvent,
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
  readonly speed?: string
  readonly codexNetwork?: import('../../events/index.js').CodexNetwork
  readonly safetyMode?: PermissionTier
  /** An adapter-declared native mode to apply before the first turn. */
  readonly nativeLaunchMode?: string
  /**
   * Run in strict text/JSON reply-only isolation: disable tools, external MCPs, and
   * CLI session persistence; hard-deny and terminate on any tool or permission request.
   */
  readonly replyOnly?: boolean
  /** Supervisor-generated context only. Never populated from client parameters. */
  readonly systemContext?: string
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
  readonly env?: Readonly<Record<string, string>>
  readonly isBotHome?: boolean
}

export interface ExternalAgentSessionSummary {
  readonly externalSessionId: string
  readonly agentKind: AgentKind
  readonly cwd: string
  readonly title: string
  readonly updatedAtMs?: number
}

export interface AdapterSafetyCapabilities {
  readonly supportedModes: readonly PermissionTier[]
  readonly enforce: boolean
}

export interface IStructuredAgentSession {
  readonly sessionId: SessionId
  readonly agentKind: AgentKind
  readonly safetyCapabilities?: AdapterSafetyCapabilities
  sendTurn(
    content: string,
    options?: {
      readonly readOnly?: boolean
      readonly interrupt?: boolean
      readonly questionReply?: import('../../events/index.js').AgentQuestionReply
      readonly attachments?: readonly ResolvedChatAttachment[]
      readonly clientMessageId?: string
    }
  ): Promise<Result<void>>
  resolveApproval(requestId: RequestId, decision: 'allow' | 'deny', reason?: string): Promise<Result<void>>
  setConfigOption?(configId: string, value: string): Promise<Result<readonly AgentConfigOption[]>>
  stop(): Promise<Result<void>>
  /** Detach the controller handle without terminating the underlying hosted process (hot handover). */
  detach?(): Promise<void>
  onEvent(listener: (event: AgentEvent) => void): () => void
}

export interface AdapterHostContext {
  readonly apiVersion: string
  readonly harborVersion: string
  readonly pluginDir: string
  readonly dataDir: string
  createJsonlLineReader(
    onLine: (parsed: unknown) => void,
    onParseError?: (rawLine: string, err: unknown) => void
  ): ((chunk: Buffer | string) => void) & { flush(): void }
  readonly logger: {
    info(msg: string): void
    warn(msg: string): void
    error(msg: string): void
  }
}

export interface AgentAdapterPlugin {
  readonly apiVersion: 1 | string
  readonly manifest: Omit<AgentAdapterManifest, 'source'>
  createAdapter(ctx?: AdapterHostContext): IAgentAdapter
}

export interface AgentQuotaQueryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly commandOverride?: string
  readonly signal?: AbortSignal
}

export interface IAgentAdapter {
  readonly supportsSystemContext?: boolean
  readonly resumeWithLaunchConfig?: boolean
  readonly kind: AgentKind
  readonly supportsStructured: boolean
  readonly manifest: AgentAdapterManifest
  readonly safetyCapabilities?: AdapterSafetyCapabilities
  readonly speedLevels?: readonly string[]
  readonly effortLevels?: readonly string[]
  /** Native modes the adapter guarantees it can apply before the first turn. */
  readonly nativeLaunchModes?: readonly import('../../events/index.js').AgentConfigChoice[]
  readonly modelsOnDemand?: boolean
  /** Network-backed discovery requires an explicit request. Otherwise return local or cached data. */
  listModels?(discover?: boolean): Promise<readonly { name: string; levels: readonly string[]; speeds?: readonly string[] }[]>
  resolveBinary?(env?: Readonly<Record<string, string | undefined>>): Promise<string | null>
  getQuota?(options?: AgentQuotaQueryOptions): Promise<Result<AgentQuotaSnapshot>>
  spawnStructured(options: StructuredAgentSpawnOptions): Promise<Result<IStructuredAgentSession>>
  attachStructured?(options: StructuredAgentAttachOptions): Promise<Result<IStructuredAgentSession>>
  listExternalSessions?(options: {
    readonly cwd: string
    readonly env?: Readonly<Record<string, string>>
    readonly commandOverride?: string
  }): Promise<Result<readonly ExternalAgentSessionSummary[]>>
  dispose?(): Promise<void> | void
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

export interface AdapterChangeNotice {
  readonly kind: AgentKind
  readonly generation: number
  readonly reason: 'registered' | 'updated' | 'unregistered' | 'restored_builtin'
  readonly previousAdapter: IAgentAdapter | undefined
  readonly nextAdapter: IAgentAdapter | undefined
}

export interface IAgentRegistry {
  getAdapter(kind: AgentKind): IAgentAdapter | undefined
  getGeneration?(kind: AgentKind): number
  onAdapterChanged?(listener: (change: AdapterChangeNotice) => void): () => void
  listKinds(): readonly AgentKind[]
  listManifests(): readonly AgentAdapterManifest[]
  catalog(): Promise<readonly AgentCatalogEntry[]>
  register(adapter: IAgentAdapter): void
  unregister(kind: AgentKind): boolean
  readonly detector: IAgentDetector
  readonly hookBridge: IHookBridge
}
