import type { SessionAttachmentCapabilities, ChatAttachmentMeta } from '../../primitives/index.js'
import type { AgentKind, RequestId, SessionId, TurnId, WorkspaceId } from '../../primitives/index.js'
import type { AgentQuotaSnapshot } from './quota.js'

export interface SubagentUpdate {
  readonly id: string
  readonly name?: string
  readonly task?: string
  readonly status?: 'starting' | 'running' | 'waiting_input' | 'waiting_approval' | 'completed' | 'failed' | 'interrupted' | 'unknown'
  readonly message?: string
}

export interface WorkerNoticeItem {
  readonly dispatchId?: string
  readonly worker: SessionId
  readonly title: string
  readonly seq: number
  readonly outcome: 'completed' | 'failed' | 'waiting_input' | 'interrupted'
}

export interface WorkerNotice extends WorkerNoticeItem {
  readonly batch?: readonly WorkerNoticeItem[]
}

export type AgentStatus =
  | 'idle'
  | 'dormant'
  | 'running'
  | 'waiting_approval'
  | 'waiting_input'
  | 'error'
  | 'exited'

export interface AgentConfigChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly disabled?: boolean
}

export interface AgentConfigOption {
  readonly id: string
  readonly name: string
  readonly category?: string
  readonly type: 'select'
  readonly currentValue: string
  readonly options: readonly AgentConfigChoice[]
  readonly description?: string
}

export interface AgentComposerCommand {
  readonly name: string
  readonly trigger: '/' | '$'
  readonly kind: 'command' | 'skill' | 'prompt'
  readonly description?: string
  readonly argumentHint?: string
  readonly template?: string
  readonly source?: 'protocol' | 'workspace' | 'user'
}

export interface WorkspaceMentionEntry {
  readonly path: string
  readonly kind: 'file' | 'directory'
}

export interface AgentTurnRetryInfo {
  readonly turnId: TurnId
  readonly attempt: number
  readonly maxAttempts: number
  readonly delayMs: number
  readonly retryAtMs: number
  readonly reason?: string
}

export type AgentEvent =
  | {
      readonly type: 'agent.detected'
      readonly attachmentCapabilities?: SessionAttachmentCapabilities
      readonly agentKind: AgentKind
      readonly mode: 'structured' | 'pty'
      readonly confidence: number
      readonly detectedBy: 'adapter' | 'process' | 'hook'
    }
  | {
      readonly type: 'agent.exited'
      readonly agentKind: AgentKind
      readonly exitCode: number | null
      readonly confirmed: boolean
    }
  | {
      readonly type: 'session.status'
      readonly agentSwitch?: { readonly from: AgentKind; readonly to: AgentKind }
      readonly status: AgentStatus
      readonly reason?: string
      readonly retry?: AgentTurnRetryInfo
    }
  | {
      readonly type: 'turn.started'
      readonly attachments?: readonly ChatAttachmentMeta[]
      readonly turnId: TurnId
      readonly clientMessageId?: string
      readonly userPrompt?: string
      readonly workerNotice?: WorkerNotice
      readonly decisionMessage?: string
      readonly decisionScope?: readonly string[]
    }
  | {
      readonly type: 'message.delta'
      readonly card?: AgentQuestionCard
      readonly answered?: string
      readonly turnId: TurnId
      readonly messageId: string
      readonly role: 'assistant' | 'thinking' | 'system'
      readonly delta: string
    }
  | {
      readonly type: 'tool.started'
      readonly turnId: TurnId
      readonly toolCallId: string
      readonly toolName: string
      readonly toolKind?: string
      readonly input: unknown
    }
  | {
      readonly type: 'tool.finished'
      readonly turnId: TurnId
      readonly toolCallId: string
      readonly ok: boolean
      readonly outputSummary: string
      readonly subagents?: readonly SubagentUpdate[]
      readonly durationMs?: number
    }
  | {
      readonly type: 'approval.requested'
      readonly requestId: RequestId
      readonly turnId?: TurnId
      readonly action: string
      readonly title: string
      readonly detail: unknown
    }
  | {
      readonly type: 'approval.resolved'
      readonly requestId: RequestId
      readonly decision: 'allow' | 'deny'
      readonly resolvedBy: 'user' | 'policy' | 'timeout'
    }
  | {
      readonly type: 'turn.finished'
      readonly turnId: TurnId
      readonly outcome: 'completed' | 'interrupted' | 'failed'
      readonly errorMessage?: string
      readonly suggestedPrompt?: string
      readonly usage?: {
        readonly inputTokens: number
        readonly outputTokens: number
        readonly cacheReadTokens?: number
      }
    }
  | {
      readonly type: 'config.updated'
      readonly options: readonly AgentConfigOption[]
    }
  | {
      readonly type: 'commands.updated'
      readonly commands: readonly AgentComposerCommand[]
    }
  | {
      readonly type: 'agent.session_bound'
      readonly externalSessionId: string
      readonly resumable: boolean
      readonly title?: string
    }
  | {
      readonly type: 'quota.updated'
      readonly snapshot: AgentQuotaSnapshot
      readonly mergeWindows?: boolean
    }

export interface AgentEventEnvelope {
  readonly seq: number
  readonly timestampMs: number
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly event: AgentEvent
}

export interface AgentQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly multiSelect?: boolean
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
}

export interface AgentQuestionCard {
  readonly requestId: string
  readonly delivery: 'sync' | 'async'
  readonly questions: readonly AgentQuestion[]
}

export interface AgentQuestionReply {
  readonly requestId: string
  readonly turnId: string
  readonly delivery: 'sync' | 'async'
  readonly answers: readonly (readonly string[])[]
}
