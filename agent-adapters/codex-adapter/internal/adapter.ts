import {
  ADAPTER_API_VERSION,
  createHarborError,
  err,
  matchCliCompatibilityProfile,
  ok,
  type AdapterHostContext,
  type AgentAdapterManifest,
  type ExternalAgentSessionSummary,
  type IAgentAdapter,
  type IStructuredAgentSession,
  type Result,
  type StructuredAgentAttachOptions,
  type StructuredAgentSpawnOptions
} from '@harbor/contracts'
import { asRecord, probeCliVersion } from '../../event-normalizer/index.js'
import rawCodexManifest from '../adapter.json' with { type: 'json' }
import { resolveCodexBinary } from './binary.js'
import { createCodexModelReader } from './config.js'
import { discoverCodexRolloutSessions, type CodexDiscoveryLimits } from './discovery.js'
import { attachAppServerSession, createAppServerSession } from './drivers/app-server/index.js'
import { attachExecSession, createExecSession } from './drivers/legacy-exec/index.js'
import { queryCodexQuota } from './quota.js'
import { isCodexThreadId } from './thread-id.js'

export type { CodexDiscoveryLimits } from './discovery.js'

export type CodexDriverProfileId = 'auto' | 'app-server' | 'legacy-exec'

export interface CodexAdapterOptions {
  readonly discovery?: CodexDiscoveryLimits
  readonly driverProfile?: CodexDriverProfileId
}

const CODEX_MANIFEST: AgentAdapterManifest = {
  kind: 'codex',
  displayName: rawCodexManifest.displayName,
  version: rawCodexManifest.version,
  adapterApiVersion: rawCodexManifest.adapterApiVersion ?? ADAPTER_API_VERSION,
  ...(rawCodexManifest.minHarborVersion
    ? { minHarborVersion: rawCodexManifest.minHarborVersion }
    : {}),
  driver: 'custom',
  descriptionZh: rawCodexManifest.descriptionZh,
  description: rawCodexManifest.description,
  defaultCommand: rawCodexManifest.defaultCommand,
  modelInput: 'catalog',
  supportsStructured: rawCodexManifest.supportsStructured,
  supportsPty: rawCodexManifest.supportsPty,
  supportsResume: rawCodexManifest.supportsResume,
  supportsConfig: rawCodexManifest.supportsConfig,
  supportsInterrupt: rawCodexManifest.supportsInterrupt,
  supportsExternalDiscovery: rawCodexManifest.supportsExternalDiscovery,
  supportsQuota: rawCodexManifest.supportsQuota,
  quotaMode: 'active',
  attachmentCapabilities: rawCodexManifest.attachmentCapabilities,
  cliCompatibility: rawCodexManifest.cliCompatibility,
  icon: rawCodexManifest.icon,
  installHint: rawCodexManifest.installHint,
  upgradeHint: rawCodexManifest.upgradeHint,
  source: 'builtin'
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): IAgentAdapter {
  const listModels = createCodexModelReader({
    cliCompatibility: CODEX_MANIFEST.cliCompatibility
  })
  const forcedProfile = options.driverProfile ?? 'auto'

  return {
    kind: 'codex',
    supportsStructured: true,
    safetyCapabilities: {
      enforce: true,
      supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass']
    },
    manifest: CODEX_MANIFEST,
    listModels,
    resolveBinary: (env) => resolveCodexBinary({ env }),
    getQuota: queryCodexQuota,

    async spawnStructured(
      spawnOpts: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const resumeThread = spawnOpts.resumeExternalSessionId?.trim()
      if (
        resumeThread &&
        !spawnOpts.commandOverride &&
        !spawnOpts.argsOverride &&
        !isCodexThreadId(resumeThread)
      ) {
        return err(
          createHarborError('INVALID_ARGUMENT', 'Expected a Codex thread UUID to resume')
        )
      }

      if (spawnOpts.argsOverride || forcedProfile === 'legacy-exec') {
        return createExecSession(spawnOpts)
      }

      const env = { ...process.env, ...spawnOpts.env }
      const resolvedBinary = await resolveCodexBinary({
        commandOverride: spawnOpts.commandOverride,
        env
      })
      if (!resolvedBinary) {
        const missingCmd = spawnOpts.commandOverride ?? 'codex'
        return err(
          createHarborError(
            'UNAVAILABLE',
            `Executable "${missingCmd}" was not found on PATH. Install it or specify a command override.`
          )
        )
      }

      if (forcedProfile === 'app-server') {
        const appRes = await createAppServerSession(spawnOpts, resolvedBinary)
        if (appRes.ok) return ok(appRes.value)
        if (appRes.fallbackToLegacy) {
          return createExecSession(spawnOpts)
        }
        return err(appRes.error)
      }

      const detectedVersion = await probeCliVersion(resolvedBinary, { env })
      const matched = matchCliCompatibilityProfile(
        CODEX_MANIFEST.cliCompatibility,
        detectedVersion
      )

      if (matched?.id === 'legacy-exec') {
        return createExecSession(spawnOpts)
      }

      // Custom commandOverride shim scripts without a SemVer `--version` banner stay on legacy-exec.
      if (detectedVersion === null && spawnOpts.commandOverride) {
        return createExecSession(spawnOpts)
      }

      const appRes = await createAppServerSession(spawnOpts, resolvedBinary)
      if (appRes.ok) {
        return ok(appRes.value)
      }
      if (appRes.fallbackToLegacy) {
        return createExecSession(spawnOpts)
      }
      return err(appRes.error)
    },

    async attachStructured(
      attachOpts: StructuredAgentAttachOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const custom = asRecord(attachOpts.hostedProcess.meta.custom)
      const isAppServer =
        custom?.driver === 'app-server' ||
        attachOpts.hostedProcess.meta.args?.[0] === 'app-server'
      if (isAppServer) {
        return attachAppServerSession(attachOpts)
      }
      return attachExecSession(attachOpts)
    },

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
