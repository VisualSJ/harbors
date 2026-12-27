import {
  ADAPTER_API_VERSION,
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
import rawClaudeManifest from '../adapter.json' with { type: 'json' }
import { resolveClaudeBinary } from './binary.js'
import { discoverClaudeExternalSessions, type ClaudeDiscoveryLimits } from './discovery.js'
import { attachLegacyClaudeSession, spawnLegacyClaudeSession } from './drivers/legacy-stream/index.js'
import {
  attachModernClaudeSession,
  CLAUDE_EFFORT_LEVELS,
  spawnModernClaudeSession
} from './drivers/modern-stream/index.js'

export type ClaudeDriverProfileId = 'auto' | 'modern-stream' | 'legacy-stream'

export interface ClaudeAdapterOptions {
  /**
   * Anti-hang fallback timeout (ms) when a spawned Claude CLI stays alive silently
   * waiting for stdin input without emitting an initial stdout frame.
   */
  readonly startupFallbackTimeoutMs?: number
  readonly driverProfile?: ClaudeDriverProfileId
  readonly discovery?: ClaudeDiscoveryLimits
}

const DEFAULT_STARTUP_FALLBACK_TIMEOUT_MS = 60
// Cold CLIs can reject a flag well after spawn. Only the initial, pre-input
// compatibility probe can safely switch drivers. Never replay a sent turn.
const EFFORT_NEGOTIATION_TIMEOUT_MS = 1000

const CLAUDE_MANIFEST: AgentAdapterManifest = {
  kind: 'claude',
  displayName: rawClaudeManifest.displayName,
  version: rawClaudeManifest.version,
  adapterApiVersion: rawClaudeManifest.adapterApiVersion ?? ADAPTER_API_VERSION,
  ...(rawClaudeManifest.minHarborVersion
    ? { minHarborVersion: rawClaudeManifest.minHarborVersion }
    : {}),
  driver: 'custom',
  descriptionZh: rawClaudeManifest.descriptionZh,
  description: rawClaudeManifest.description,
  defaultCommand: rawClaudeManifest.defaultCommand,
  modelInput: 'text',
  speedLevels: ['standard', 'fast'],
  effortLevels: CLAUDE_EFFORT_LEVELS,
  supportsStructured: rawClaudeManifest.supportsStructured,
  supportsPty: rawClaudeManifest.supportsPty,
  supportsConfig: rawClaudeManifest.supportsConfig,
  supportsInterrupt: rawClaudeManifest.supportsInterrupt,
  supportsResume: rawClaudeManifest.supportsResume,
  supportsExternalDiscovery: rawClaudeManifest.supportsExternalDiscovery,
  supportsQuota: rawClaudeManifest.supportsQuota,
  quotaMode: 'passive',
  attachmentCapabilities: rawClaudeManifest.attachmentCapabilities,
  cliCompatibility: rawClaudeManifest.cliCompatibility,
  icon: rawClaudeManifest.icon,
  installHint: rawClaudeManifest.installHint,
  upgradeHint: rawClaudeManifest.upgradeHint,
  source: 'builtin'
}

export function createClaudeAdapter(adapterOptions: ClaudeAdapterOptions = {}): IAgentAdapter {
  const startupFallbackTimeoutMs = Math.max(
    1,
    Math.floor(adapterOptions.startupFallbackTimeoutMs ?? DEFAULT_STARTUP_FALLBACK_TIMEOUT_MS)
  )
  const forcedProfile = adapterOptions.driverProfile ?? 'auto'

  return {
    kind: 'claude',
    supportsStructured: true,
    speedLevels: CLAUDE_MANIFEST.speedLevels,
    nativeLaunchModes: [{ value: 'dontAsk', name: 'Don’t ask' }],
    effortLevels: CLAUDE_EFFORT_LEVELS,
    safetyCapabilities: {
      enforce: true,
      supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass']
    },
    manifest: CLAUDE_MANIFEST,
    supportsSystemContext: true,
    resumeWithLaunchConfig: true,
    resolveBinary: (env) => resolveClaudeBinary({ env }),

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const env = options.env ? { ...process.env, ...options.env } : process.env
      const resolvedBinary = options.commandOverride
        ? (await resolveClaudeBinary({ commandOverride: options.commandOverride, env })) ??
          options.commandOverride
        : (await resolveClaudeBinary({ env })) ?? 'claude'

      if (forcedProfile === 'legacy-stream') {
        return spawnLegacyClaudeSession(options, {
          resolvedCommand: resolvedBinary,
          startupFallbackTimeoutMs
        })
      }

      if (
        forcedProfile === 'auto' &&
        !options.argsOverride &&
        (!options.commandOverride || Boolean(options.effort))
      ) {
        const probedExecutable = await resolveClaudeBinary({
          commandOverride: options.commandOverride,
          env
        })
        if (probedExecutable) {
          const detectedVersion = await probeCliVersion(probedExecutable, { env })
          const matched = matchCliCompatibilityProfile(
            CLAUDE_MANIFEST.cliCompatibility,
            detectedVersion
          )
          if (matched?.id === 'legacy-stream') {
            return spawnLegacyClaudeSession(options, {
              resolvedCommand: resolvedBinary,
              startupFallbackTimeoutMs
            })
          }
        }
      }

      const modernRes = await spawnModernClaudeSession(options, {
        resolvedCommand: resolvedBinary,
        startupFallbackTimeoutMs,
        effortProbeTimeoutMs: adapterOptions.startupFallbackTimeoutMs === undefined
          ? EFFORT_NEGOTIATION_TIMEOUT_MS
          : startupFallbackTimeoutMs
      })
      if (modernRes.ok) {
        return ok(modernRes.value)
      }
      if (modernRes.fallbackToLegacy) {
        return spawnLegacyClaudeSession(options, {
          resolvedCommand: resolvedBinary,
          startupFallbackTimeoutMs
        })
      }
      return err(modernRes.error)
    },

    async attachStructured(
      options: StructuredAgentAttachOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const custom = asRecord(options.hostedProcess.meta.custom)
      if (custom?.driver === 'legacy-stream') {
        return attachLegacyClaudeSession(options)
      }
      return attachModernClaudeSession(options, startupFallbackTimeoutMs)
    },

    async listExternalSessions(listOpts: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
    }): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      const summaries = await discoverClaudeExternalSessions(listOpts.cwd, {
        env: listOpts.env,
        limits: adapterOptions.discovery
      })
      return ok(summaries)
    }
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createClaudeAdapter()
}
