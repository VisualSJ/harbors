import { err, createHarborError } from '@harbor/contracts'
import {
  ADAPTER_API_VERSION,
  matchCliCompatibilityProfile,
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
import rawAntigravityManifest from '../adapter.json' with { type: 'json' }
import { resolveAntigravityBinary } from './binary.js'
import {
  attachLegacyAntigravitySession,
  listLegacyAntigravityExternalSessions,
  spawnLegacyAntigravitySession
} from './drivers/acp-legacy/index.js'
import {
  ANTIGRAVITY_EFFORT_LEVELS,
  attachModernAntigravitySession,
  listModernAntigravityExternalSessions,
  spawnModernAntigravitySession
} from './drivers/acp-modern/index.js'
import { createAgyModelReader } from './models.js'
import { buildEnhancedEnv } from './process.js'
import { queryAntigravityQuota } from './quota.js'

export type AntigravityDriverProfileId = 'auto' | 'acp-modern' | 'acp-legacy'

export interface AntigravityAdapterOptions {
  readonly driverProfile?: AntigravityDriverProfileId
  readonly commandOverride?: string
}

const ANTIGRAVITY_MANIFEST: AgentAdapterManifest = {
  kind: 'antigravity',
  displayName: rawAntigravityManifest.displayName,
  version: rawAntigravityManifest.version,
  adapterApiVersion: rawAntigravityManifest.adapterApiVersion ?? ADAPTER_API_VERSION,
  ...(rawAntigravityManifest.minHarborVersion
    ? { minHarborVersion: rawAntigravityManifest.minHarborVersion }
    : {}),
  driver: 'custom',
  descriptionZh: rawAntigravityManifest.descriptionZh,
  description: rawAntigravityManifest.description,
  defaultCommand: rawAntigravityManifest.defaultCommand,
  modelInput: 'catalog',
  effortLevels: ANTIGRAVITY_EFFORT_LEVELS,
  supportsStructured: rawAntigravityManifest.supportsStructured,
  supportsPty: rawAntigravityManifest.supportsPty,
  supportsConfig: rawAntigravityManifest.supportsConfig,
  supportsInterrupt: rawAntigravityManifest.supportsInterrupt,
  supportsResume: rawAntigravityManifest.supportsResume,
  supportsExternalDiscovery: rawAntigravityManifest.supportsExternalDiscovery,
  supportsQuota: rawAntigravityManifest.supportsQuota,
  quotaMode: 'active',
  attachmentCapabilities: rawAntigravityManifest.attachmentCapabilities,
  cliCompatibility: rawAntigravityManifest.cliCompatibility,
  icon: rawAntigravityManifest.icon,
  installHint: rawAntigravityManifest.installHint,
  upgradeHint: rawAntigravityManifest.upgradeHint,
  source: 'builtin'
}

export function createAntigravityAdapter(
  adapterOptions: AntigravityAdapterOptions = {}
): IAgentAdapter {
  const forcedProfile = adapterOptions.driverProfile ?? 'auto'

  async function selectProfile(
    commandOverride: string | undefined,
    env: Readonly<Record<string, string | undefined>> | undefined,
    skipVersionSubprocess: boolean
  ): Promise<{ readonly profile: 'acp-modern' | 'acp-legacy'; readonly resolvedBinary: string | null }> {
    const enhancedEnv = buildEnhancedEnv(env)
    const resolvedBinary = await resolveAntigravityBinary({
      commandOverride: commandOverride ?? adapterOptions.commandOverride,
      env: enhancedEnv
    })
    if (forcedProfile === 'acp-legacy') {
      return { profile: 'acp-legacy', resolvedBinary }
    }
    if (forcedProfile === 'acp-modern' || skipVersionSubprocess || !resolvedBinary) {
      return { profile: 'acp-modern', resolvedBinary }
    }
    const detectedVersion = await probeCliVersion(resolvedBinary, { env: enhancedEnv })
    const matched = matchCliCompatibilityProfile(
      ANTIGRAVITY_MANIFEST.cliCompatibility,
      detectedVersion
    )
    return {
      profile: matched?.id === 'acp-legacy' ? 'acp-legacy' : 'acp-modern',
      resolvedBinary
    }
  }

  return {
    kind: 'antigravity',
    supportsStructured: true,
    effortLevels: ANTIGRAVITY_EFFORT_LEVELS,
    safetyCapabilities: {
      enforce: true,
      supportedModes: ['plan', 'default', 'accept-edits', 'auto', 'bypass']
    },
    manifest: ANTIGRAVITY_MANIFEST,
    modelsOnDemand: true,
    listModels: createAgyModelReader({ commandOverride: adapterOptions.commandOverride }),
    resolveBinary: (env) =>
      resolveAntigravityBinary({ commandOverride: adapterOptions.commandOverride, env }),

    async spawnStructured(
      options: StructuredAgentSpawnOptions
    ): Promise<Result<IStructuredAgentSession>> {
      if (options.speed) return err(createHarborError('INVALID_ARGUMENT', 'Antigravity does not support speed selection'))
      const skipVersionProbe =
        Boolean(options.argsOverride) ||
        (Boolean(options.commandOverride) && !options.effort)
      const { profile, resolvedBinary } = await selectProfile(
        options.commandOverride,
        options.env,
        skipVersionProbe
      )
      if (profile === 'acp-legacy') {
        return spawnLegacyAntigravitySession(options, resolvedBinary)
      }
      return spawnModernAntigravitySession(options, resolvedBinary)
    },

    async attachStructured(
      options: StructuredAgentAttachOptions
    ): Promise<Result<IStructuredAgentSession>> {
      const custom = asRecord(options.hostedProcess.meta.custom)
      if (custom?.driver === 'acp-legacy') {
        return attachLegacyAntigravitySession(options)
      }
      return attachModernAntigravitySession(options)
    },

    async listExternalSessions(listOpts: {
      readonly cwd: string
      readonly env?: Readonly<Record<string, string>>
      readonly commandOverride?: string
    }): Promise<Result<readonly ExternalAgentSessionSummary[]>> {
      const { profile } = await selectProfile(
        listOpts.commandOverride,
        listOpts.env,
        Boolean(listOpts.commandOverride)
      )
      if (profile === 'acp-legacy') {
        return listLegacyAntigravityExternalSessions(listOpts)
      }
      return listModernAntigravityExternalSessions(listOpts)
    },

    getQuota: queryAntigravityQuota
  }
}

export function createAdapter(_ctx?: AdapterHostContext): IAgentAdapter {
  return createAntigravityAdapter()
}
