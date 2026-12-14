import type { AgentKind, Result, SessionId, WorkspaceId } from '../../primitives/index.js'

export type HostedProcessKind = 'pipe' | 'pty'

export type HostedProcessStream = 'stdout' | 'stderr' | 'pty'

export interface HostedProcessMetadata {
  readonly kind: HostedProcessKind
  readonly agentKind?: AgentKind
  readonly workspaceId?: WorkspaceId
  readonly cwd?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly externalSessionId?: string | null
  readonly turnId?: string | null
  readonly rpcIdCounter?: number
  readonly pendingApprovals?: Readonly<Record<string, unknown>>
  readonly configOptions?: readonly unknown[]
  readonly ackSeq?: number
  readonly custom?: Readonly<Record<string, unknown>>
}

export interface HostedProcessSpawnOptions {
  readonly sessionId: SessionId
  readonly kind: HostedProcessKind
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly cols?: number
  readonly rows?: number
  readonly meta?: Partial<HostedProcessMetadata>
}

export interface HostedProcessChunk {
  readonly seq: number
  readonly stream: HostedProcessStream
  readonly data: Uint8Array
}

export interface HostedProcessExit {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly exitedAtMs: number
}

export interface HostedProcessInfo {
  readonly sessionId: SessionId
  readonly pid: number
  readonly fgPgid?: number
  readonly kind: HostedProcessKind
  readonly running: boolean
  readonly exit: HostedProcessExit | null
  readonly headSeq: number
  readonly tailSeq: number
  readonly cols?: number
  readonly rows?: number
  readonly meta: HostedProcessMetadata
  readonly startedAtMs: number
}

export interface IHostedProcess {
  readonly sessionId: SessionId
  readonly info: HostedProcessInfo
  getFgPgid(): number
  write(data: Uint8Array | string): Promise<Result<void>>
  endStdin(): Promise<Result<void>>
  resize(cols: number, rows: number): Promise<Result<void>>
  updateMeta(patch: Partial<HostedProcessMetadata>, ackSeq?: number): Promise<Result<void>>
  kill(signal?: string): Promise<Result<void>>
  detach(): Promise<void>
  onData(listener: (chunk: HostedProcessChunk) => void): () => void
  onExit(listener: (exit: HostedProcessExit) => void): () => void
}

export interface IProcessHostClient {
  readonly isExternal: boolean
  list(): Promise<Result<readonly HostedProcessInfo[]>>
  spawn(options: HostedProcessSpawnOptions): Promise<Result<IHostedProcess>>
  attach(sessionId: SessionId, afterSeq?: number): Promise<Result<IHostedProcess>>
  kill(sessionId: SessionId, signal?: string): Promise<Result<void>>
  prepareHandover(): Promise<Result<void>>
  shutdown(): Promise<Result<void>>
  dispose(): Promise<void>
}
