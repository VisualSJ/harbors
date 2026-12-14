import {
  createHarborError,
  err,
  type AgentAdapterManifest,
  type AgentKind,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'

export function createGenericPtyAdapter(kind: AgentKind = 'generic'): IAgentAdapter {
  const manifest: AgentAdapterManifest = {
    kind,
    displayName: kind === 'generic' ? 'Generic Terminal CLI' : `${kind} (Terminal)`,
    descriptionZh: '在交互式终端中运行命令行编程工具',
    description: 'Run any command-line coding tool in an interactive terminal',
    defaultCommand: kind === 'generic' ? 'sh' : kind,
    supportsStructured: false,
    supportsPty: true,
    source: 'builtin'
  }

  return {
    kind,
    supportsStructured: false,
    manifest,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      return err(
        createHarborError(
          'UNAVAILABLE',
          `Agent adapter "${kind}" does not support structured mode; run session "${options.sessionId}" in PTY mode.`,
          {
            agentKind: kind,
            sessionId: options.sessionId,
            recommendedMode: 'pty'
          }
        )
      )
    }
  }
}
