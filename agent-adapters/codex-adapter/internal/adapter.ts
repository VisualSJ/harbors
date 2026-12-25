import { codexConfig } from './config.js'
import {
  ADAPTER_API_VERSION,
  HARBOR_VERSION,
  ok,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type ExternalAgentSessionSummary,
  type IAgentAdapter,
  type Result
} from '@harbor/contracts'
import { resolveCodexBinary } from './binary.js'
import { discoverCodexRolloutSessions, type CodexDiscoveryLimits } from './discovery.js'
import { attachExecSession, createExecSession } from './exec-session.js'
import { queryCodexQuota } from './quota.js'

export type { CodexDiscoveryLimits } from './discovery.js'

export interface CodexAdapterOptions {
  readonly discovery?: CodexDiscoveryLimits
}

const CODEX_MANIFEST: AgentAdapterManifest = {
  kind: 'codex',
  displayName: 'Codex CLI',
  version: HARBOR_VERSION,
  adapterApiVersion: ADAPTER_API_VERSION,
  driver: 'custom',
  descriptionZh: 'OpenAI 编程助手，可编辑代码并执行终端命令',
  description: 'OpenAI coding agent for autonomous code edits and shell commands',
  defaultCommand: 'codex',
  modelInput: 'catalog',
  supportsStructured: true,
  supportsPty: true,
  supportsResume: true,
  supportsConfig: true,
  supportsInterrupt: true,
  supportsExternalDiscovery: true,
  supportsQuota: true,
  quotaMode: 'active',
  attachmentCapabilities: { images: true, files: true },
  icon: 'code',
  installHint: 'npm install -g @openai/codex',
  source: 'builtin'
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): IAgentAdapter {
  return {
    kind: 'codex',
    supportsStructured: true,
    safetyCapabilities: { enforce: true, supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass'] },
    manifest: CODEX_MANIFEST,
    listModels: async () => (await codexConfig(process.env.CODEX_HOME))?.catalog ?? [],
    resolveBinary: (env) => resolveCodexBinary({ env }),
    getQuota: queryCodexQuota,

    spawnStructured: createExecSession,
    attachStructured: attachExecSession,

    async listExternalSessions(listOpts: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
    }): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      const codexHome = listOpts.env?.CODEX_HOME
      const sessions = await discoverCodexRolloutSessions(
        listOpts.cwd,
        codexHome,
        options.discovery
      )
      return ok(sessions)
    }
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createCodexAdapter()
}
