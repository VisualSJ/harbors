export interface SpawnPtyOptions {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly env?: Readonly<Record<string, string>>
  readonly preferFallbackPipe?: boolean
  readonly pythonBinary?: string
}

export interface ProcessExitInfo {
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface SpawnedPtyProcess {
  readonly pid: number
  readonly isPty: boolean
  write(data: Uint8Array): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  getFgPgid(): number
  onData(listener: (chunk: Uint8Array) => void): () => void
  onExit(listener: (info: ProcessExitInfo) => void): () => void
}
