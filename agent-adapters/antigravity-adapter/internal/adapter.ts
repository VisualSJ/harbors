import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  HARBOR_VERSION,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { createAgyModelReader } from './models.js'
import { createAcpRpcTransport, performAcpHandshake } from './acp-client.js'
import { listAntigravityExternalSessions } from './external-discovery.js'
import { attachAntigravityProcess, spawnAntigravityProcess } from './process.js'
import { queryAntigravityQuota } from './quota.js'
import { createAntigravitySession } from './session.js'

const ANTIGRAVITY_MANIFEST: AgentAdapterManifest = {
  kind: 'antigravity',
  displayName: 'Antigravity (agy)',
  version: HARBOR_VERSION,
  adapterApiVersion: ADAPTER_API_VERSION,
  driver: 'custom',
  descriptionZh: 'Google 编程助手，支持多轮对话和工具审批',
  description: 'Interactive coding agent by Google with tool approvals and multi-turn chat',
  defaultCommand: 'agy',
  modelInput: 'catalog',
  supportsStructured: true,
  supportsPty: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsResume: true,
  supportsExternalDiscovery: true,
  supportsQuota: true,
  quotaMode: 'active',
  attachmentCapabilities: { images: true, files: true },
  icon: 'sparkles',
  installHint: 'Install Antigravity CLI (agy) and ensure ~/.local/bin is on PATH',
  source: 'builtin'
}

function buildAntigravityArgs(options: StructuredAgentSpawnOptions): readonly string[] {
  if (options.argsOverride !== undefined) {
    return options.argsOverride
  }
  const args = ['acp']
  if (options.replyOnly) {
    return args
  }
  if (options.safetyMode === 'bypass') {
    args.push('--dangerously-skip-permissions')
  }
  if (options.attachmentDir) {
    args.push('--add-dir', options.attachmentDir)
  }
  return args
}

export function createAntigravityAdapter(): IAgentAdapter {
  return {
    kind: 'antigravity',
    supportsStructured: true,
    safetyCapabilities: { enforce: true, supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass'] },
    manifest: ANTIGRAVITY_MANIFEST,
    modelsOnDemand: true,
    listModels: createAgyModelReader(),

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const command = options.commandOverride ?? 'agy'
      const args = buildAntigravityArgs(options)
      const spawned = await spawnAntigravityProcess({
        sessionId: options.sessionId,
        command,
        args,
        cwd: options.cwd,
        env: options.env,
        processHost: options.processHost,
        meta: {
          kind: 'pipe',
          agentKind: 'antigravity',
          workspaceId: options.workspaceId,
          cwd: options.cwd,
          command,
          args
        },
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

      return createAntigravitySession(proc, transport, handshake.value, options, args)
    },

    async attachStructured(
      options: StructuredAgentAttachOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const acpSessionId = options.hostedProcess.meta.externalSessionId
      if (!acpSessionId) {
        return err(
          createHarborError(
            'INVALID_ARGUMENT',
            `Cannot reattach Antigravity session "${options.hostedProcess.sessionId}": missing externalSessionId metadata`
          )
        )
      }

      const attached = await options.processHost.attach(
        options.hostedProcess.sessionId,
        options.hostedProcess.meta.ackSeq ?? 0
      )
      if (!attached.ok) {
        return attached
      }

      const proc = attachAntigravityProcess(attached.value, options.processHost)
      const transport = createAcpRpcTransport(proc, { startInRuntimePhase: true })
      return createAntigravitySession(
        proc,
        transport,
        { acpSessionId, sessionNewResult: null },
        {
          sessionId: options.hostedProcess.sessionId,
          acpSessionId,
          sessionNewResult: null,
          reattachFrom: attached.value.info
        }
      )
    },

    listExternalSessions: listAntigravityExternalSessions,
    getQuota: queryAntigravityQuota
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createAntigravityAdapter()
}
