import type { HarborError } from '@harbor/contracts'

export interface AgentCommandInput {
  readonly worker?: boolean
  readonly relation?: 'child' | 'dispatch'
  readonly subcommand?: string
  readonly positionals: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
  readonly json: boolean
  readonly harborHome?: string
  readonly stdout?: (line: string) => void
  readonly importModule?: (moduleUrl: string) => Promise<Record<string, unknown>>
  readonly esbuildLoader?: () => Promise<unknown>
}

export interface AgentCommandResult {
  readonly exitCode: number
  readonly data?: unknown
  readonly text?: string
  readonly error?: HarborError
  readonly streamed?: boolean
}
