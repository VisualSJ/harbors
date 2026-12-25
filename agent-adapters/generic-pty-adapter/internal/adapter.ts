import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  HARBOR_VERSION,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentKind,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'

export function createGenericPtyAdapter(
  kindOrManifest: AgentKind | AgentAdapterManifest = 'generic'
): IAgentAdapter {
  const manifest: AgentAdapterManifest =
    typeof kindOrManifest === 'string'
      ? {
          kind: kindOrManifest,
          displayName:
            kindOrManifest === 'generic' ? 'Generic Terminal CLI' : `${kindOrManifest} (Terminal)`,
          version: HARBOR_VERSION,
          adapterApiVersion: ADAPTER_API_VERSION,
          driver: 'pty',
          descriptionZh: '在交互式终端中运行命令行编程工具',
          description: 'Run any command-line coding tool in an interactive terminal',
          defaultCommand: kindOrManifest === 'generic' ? 'sh' : kindOrManifest,
          supportsStructured: false,
          supportsPty: true,
          attachmentCapabilities: { images: false, files: false },
          icon: 'terminal',
          source: 'builtin'
        }
      : {
          ...kindOrManifest,
          supportsStructured: false,
          supportsPty: true
        }
  const kind = manifest.kind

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

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createGenericPtyAdapter('generic')
}
