import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type AgentKind,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import rawGenericManifest from '../adapter.json' with { type: 'json' }

export function createGenericPtyAdapter(
  kindOrManifest: AgentKind | AgentAdapterManifest = 'generic'
): IAgentAdapter {
  const manifest: AgentAdapterManifest =
    typeof kindOrManifest === 'string'
      ? {
          kind: kindOrManifest,
          displayName:
            kindOrManifest === 'generic'
              ? rawGenericManifest.displayName
              : `${kindOrManifest} (Terminal)`,
          version: rawGenericManifest.version,
          adapterApiVersion: rawGenericManifest.adapterApiVersion ?? ADAPTER_API_VERSION,
          ...(rawGenericManifest.minHarborVersion
            ? { minHarborVersion: rawGenericManifest.minHarborVersion }
            : {}),
          driver: 'pty',
          descriptionZh: rawGenericManifest.descriptionZh,
          description: rawGenericManifest.description,
          defaultCommand:
            kindOrManifest === 'generic' ? rawGenericManifest.defaultCommand : kindOrManifest,
          supportsStructured: false,
          supportsPty: true,
          attachmentCapabilities: rawGenericManifest.attachmentCapabilities,
          icon: rawGenericManifest.icon,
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
