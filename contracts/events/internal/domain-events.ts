import type { SessionAttachmentCapabilities, SessionQueueSnapshot } from '../../primitives/index.js'
import type { TraceContext } from '../../primitives/index.js'
import type { AgentKind, AgentMode, BotId, SessionId, WorkspaceId } from '../../primitives/index.js'
import type { AgentEventEnvelope, AgentStatus } from './agent-events.js'
import type { AgentQuotaEvent } from './quota.js'
import type { PermissionTier } from './defaults.js'

export interface ForegroundProcessSnapshot {
  readonly pid: number
  readonly fgPgid: number
  readonly processName: string
  readonly argv: readonly string[]
  readonly cwd: string
}

export interface TerminalControlState {
  readonly sessionId: SessionId
  readonly writable: boolean
  readonly remoteControlled: boolean
  readonly revision: number
}

export interface TerminalSnapshot {
  readonly control?: TerminalControlState
  readonly sessionId: SessionId
  readonly mode?: 'snapshot' | 'delta'
  readonly snapshotAnsi: string
  readonly deltaBase64?: string
  readonly seq: number
  readonly cols: number
  readonly rows: number
  readonly fgPgid: number
  readonly title: string
  readonly cwd: string
}

export interface TerminalExitEvent {
  readonly sessionId: SessionId
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface WorkspaceInfo {
  readonly workspaceId: WorkspaceId
  readonly repoPath: string
  readonly path: string
  readonly name: string
  readonly branch: string
  readonly isMainWorktree: boolean
  readonly icon?: string | null
  readonly createdAtMs: number
}

export type SessionKind = 'terminal' | 'agent'
export type RuntimeKind = 'pty' | 'structured'
export type SessionManagement = 'active' | 'archived'
export type RuntimeState = 'starting' | 'online' | 'dormant' | 'stopped' | 'exited' | 'failed'
export type SessionActivity = 'idle' | 'running' | 'waiting_approval' | 'waiting_input'
export type SessionAction =
  | 'rename' | 'archive' | 'restore' | 'delete' | 'stop' | 'hibernate'
  | 'interrupt' | 'send' | 'approve' | 'configure' | 'attach'

export interface SessionExecution {
  readonly status: AgentStatus
  readonly sessionId: SessionId
  readonly pendingApprovalCount: number
  /** Count of unfinished in-flight child Worker/Bot dispatches owned by this parent session. */
  readonly activeWorkerCount?: number
  /** Independent gates remain visible when a more urgent action takes priority. */
  readonly pendingWork: boolean
  readonly needsVerification: boolean
  readonly failedWork: boolean
  readonly reason?: 'worker' | 'report' | 'uncertain' | 'failure' | 'side'
}

export interface ManagedWorkerWorktree {
  readonly path: string
  readonly branch: string
  readonly repoPath: string
  readonly baseCommit: string
  /** Only branches created with this worktree may be removed. Legacy records keep their branch. */
  readonly branchCreated?: boolean
}

export interface SessionDelegationOrigin {
  readonly hostId?: string
  readonly hostName?: string
  readonly botId: BotId
  readonly botName?: string
  readonly sessionId: SessionId
}

export interface SessionRecord {
  /** Aggregate work for display and scheduling. status remains the local runtime state. */
  readonly execution?: SessionExecution
  readonly attachmentCapabilities?: SessionAttachmentCapabilities
  // Optional for v1 peers and legacy records. New service responses include all six.
  readonly sessionKind?: SessionKind
  readonly runtimeKind?: RuntimeKind
  readonly management?: SessionManagement
  readonly runtimeState?: RuntimeState
  readonly activity?: SessionActivity
  readonly pendingApprovalCount?: number
  readonly capabilities?: readonly SessionAction[]
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly title: string
  readonly agentMode: AgentMode
  readonly agentKind: AgentKind | null
  readonly status: AgentStatus
  readonly externalSessionId?: string | null
  readonly runConfig?: import('./run-config.js').AgentRunConfig
  readonly launch?: {
    /** Inactive native threads. Active fields remain at their v1 locations. */
    agentThreads?: readonly {
      kind: AgentKind
      externalSessionId?: string | null
      resumable?: boolean
      lastActiveSeq: number
      configSeq?: number
      model?: string
      effort?: string
      speed?: string
    }[]
    switchedAtSeq?: number
    previousParticipant?: AgentKind
    lastActiveSeq?: number
    configSeq?: number
    model?: string
    effort?: string
    speed?: string
    codexNetwork?: import('./defaults.js').CodexNetwork
    safetyMode?: PermissionTier
    nativeLaunchMode?: string
    runtimeNativeMode?: string
    automated?: boolean
    delegatedFrom?: SessionDelegationOrigin
    managedWorktree?: ManagedWorkerWorktree
  }
  readonly delegatedFrom?: SessionDelegationOrigin
  readonly dispatchStatus?: import('./worker.js').DispatchStatus
  readonly keepAlive?: boolean
  readonly resumable?: boolean
  readonly botId?: BotId | null
  readonly createdBySessionId?: SessionId | null
  readonly createdByBotId?: BotId | null
  readonly sideOfSessionId?: SessionId | null
  readonly cols: number
  readonly rows: number
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface BotRecord {
  readonly botId: BotId
  readonly name: string
  readonly purpose: string
  readonly icon?: string | null
  readonly agentKind: AgentKind
  readonly homePath: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface BotMemoryNoteSummary {
  readonly fileName: string
  readonly title: string
  readonly updatedAtMs: number
}

export interface BotMemorySnapshot {
  readonly botId: BotId
  readonly soulMarkdown: string
  readonly memoryMarkdown: string
  readonly soulHash: string
  readonly memoryHash: string
  readonly overriddenInstructionFiles: readonly string[]
  readonly noteFiles: readonly string[]
  readonly noteSummaries?: readonly BotMemoryNoteSummary[]
}

export type BotEvent =
  | { readonly type: 'bot.created'; readonly bot: BotRecord }
  | { readonly type: 'bot.updated'; readonly bot: BotRecord }
  | { readonly type: 'bot.removed'; readonly botId: BotId }

export type WorkspaceEvent =
  | { readonly type: 'workspace.created'; readonly workspace: WorkspaceInfo }
  | { readonly type: 'workspace.updated'; readonly workspace: WorkspaceInfo }
  | { readonly type: 'workspace.removed'; readonly workspaceId: WorkspaceId }

export type SessionLifecycleEvent =
  | { readonly type: 'session.created'; readonly session: SessionRecord }
  | { readonly type: 'session.updated'; readonly session: SessionRecord }
  | { readonly type: 'session.archived'; readonly session: SessionRecord }
  | { readonly type: 'session.restored'; readonly session: SessionRecord }
  | { readonly type: 'session.exited'; readonly sessionId: SessionId; readonly exitCode: number | null }
  | { readonly type: 'session.removed'; readonly sessionId: SessionId }

export interface SessionQueueEvent {
  readonly type: 'queue.updated'
  readonly sessionId: SessionId
  readonly queue: SessionQueueSnapshot
}

export type ServerEvent = { readonly trace?: TraceContext } & (
  | { readonly kind: 'settings'; readonly payload: { readonly type: 'settings.changed' } }
  | { readonly kind: 'node'; readonly payload: { readonly type: 'node.changed'; readonly host?: string; readonly topic?: 'tasks' | 'settings' | 'catalog' } }
  | { readonly kind: 'hub'; readonly payload: { readonly type: 'hub.changed' } }
  | { readonly kind: 'terminal'; readonly payload: TerminalControlState & { readonly type: 'terminal.control' } }
  | { readonly kind: 'agent'; readonly payload: AgentEventEnvelope }
  | { readonly kind: 'agent.historyGap'; readonly payload: { readonly sessionId: SessionId; readonly seq: number } }
  | { readonly kind: 'quota'; readonly payload: AgentQuotaEvent }
  | { readonly kind: 'workspace'; readonly payload: WorkspaceEvent }
  | { readonly kind: 'session'; readonly payload: SessionLifecycleEvent }
  | { readonly kind: 'queue'; readonly payload: SessionQueueEvent }
  | { readonly kind: 'bot'; readonly payload: BotEvent }
)
