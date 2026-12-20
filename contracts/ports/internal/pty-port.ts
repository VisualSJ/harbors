import type {
  ForegroundProcessSnapshot,
  TerminalExitEvent,
  TerminalSnapshot
} from '../../events/index.js'
import type { Result, SessionId } from '../../primitives/index.js'
import type { HostedProcessInfo } from './process-host-port.js'

export interface PtyCreateOptions {
  readonly sessionId: SessionId
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface PtyDataChunk {
  readonly sessionId: SessionId
  readonly seq: number
  readonly fgPgid: number
  readonly data: Uint8Array
}

export interface IPtyRuntime {
  create(options: PtyCreateOptions): Promise<Result<TerminalSnapshot>>
  attach(
    sessionId: SessionId,
    cols?: number,
    rows?: number,
    afterSeq?: number
  ): Promise<Result<TerminalSnapshot>>
  attachHosted?(info: HostedProcessInfo): Promise<Result<TerminalSnapshot>>
  detach(sessionId: SessionId): void
  write(sessionId: SessionId, data: Uint8Array): Result<void>
  fencedWrite(sessionId: SessionId, expectedFgPgid: number, data: Uint8Array): Result<void>
  resize(sessionId: SessionId, cols: number, rows: number): Result<void>
  pause(sessionId: SessionId): Result<void>
  resume(sessionId: SessionId): Result<void>
  kill(sessionId: SessionId, signal?: string): Promise<Result<void>>
  inspectForeground(sessionId: SessionId): Promise<Result<ForegroundProcessSnapshot>>
  listSessionIds(): readonly SessionId[]
  onData(listener: (chunk: PtyDataChunk) => void): () => void
  onExit(listener: (event: TerminalExitEvent) => void): () => void
  dispose(options?: { readonly preserveHosted?: boolean }): Promise<void>
}
