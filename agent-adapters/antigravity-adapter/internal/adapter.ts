import type {
  AgentAdapterManifest,
  IAgentAdapter,
  IStructuredAgentSession,
  Result,
  StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAcpRpcTransport, performAcpHandshake } from './acp-client.js'
import { listAntigravityExternalSessions } from './external-discovery.js'
import { spawnAntigravityProcess } from './process.js'
import { createAntigravitySession } from './session.js'

const ANTIGRAVITY_MANIFEST: AgentAdapterManifest = {
  kind: 'antigravity',
  displayName: 'Antigravity (agy)',
  descriptionZh: 'Google 编程助手，支持多轮对话和工具审批',
  description: 'Interactive coding agent by Google with tool approvals and multi-turn chat',
  defaultCommand: 'agy',
  modelInput: 'text',
  supportsStructured: true,
  supportsPty: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsResume: true,
  supportsExternalDiscovery: true,
  installHint: 'Install Antigravity CLI (agy) and ensure ~/.local/bin is on PATH',
  source: 'builtin'
}

function buildAntigravityArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  return ['acp']
}

export function createAntigravityAdapter(): IAgentAdapter {
  return {
    kind: 'antigravity',
    supportsStructured: true,
    manifest: ANTIGRAVITY_MANIFEST,

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'agy'
      const spawned = spawnAntigravityProcess({
        command,
        args: buildAntigravityArgs(options),
        cwd: options.cwd,
        env: options.env,
        missingCommandHint: `Executable "${command}" was not found on PATH. Install Antigravity CLI (agy) or specify a command override.`,
        launchErrorPrefix: 'Failed to launch Antigravity CLI: '
      })
      if (!spawned.ok) {
        return spawned
      }

      const proc = spawned.value
      const transport = createAcpRpcTransport(proc)
      const spawnReady = await proc.waitForSpawn()
      if (!spawnReady.ok) {
        return spawnReady
      }
      const handshake = await performAcpHandshake(proc, transport, options)
      if (!handshake.ok) {
        return handshake
      }

      return createAntigravitySession(proc, transport, handshake.value, options)
    },

    listExternalSessions: listAntigravityExternalSessions
  }
}
