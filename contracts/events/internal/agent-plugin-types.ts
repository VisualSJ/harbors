import type { AgentKind } from '../../primitives/index.js'
import type { AgentQuotaMode } from './quota.js'

export type AgentPluginDriver = 'custom' | 'acp' | 'pty'
export type AgentPluginSource = 'managed' | 'linked' | 'single-file'
export type AgentPluginRejectReason =
  | 'invalid_manifest'
  | 'incompatible_plugin_too_old'
  | 'incompatible_host_too_old'
  | 'load_error'

export interface AgentPluginDiagnostic {
  readonly id?: string
  readonly displayName?: string
  readonly version?: string
  readonly adapterApiVersion?: string
  readonly minHarborVersion?: string
  readonly pluginDir: string
  readonly pluginSource: AgentPluginSource
  readonly reason: AgentPluginRejectReason
  readonly message: string
  readonly detail?: string
  readonly upgradeHint?: string
}

export interface AgentCliCompatibilityProfile {
  readonly id: string
  readonly range: string
  readonly label: string
  readonly labelZh?: string
  readonly legacy?: boolean
}

export interface AgentCliCompatibility {
  readonly recommended?: string
  readonly profiles: readonly AgentCliCompatibilityProfile[]
}

export interface AgentAdapterManifest {
  readonly kind: AgentKind
  readonly displayName: string
  readonly version?: string
  readonly adapterApiVersion?: string
  readonly minHarborVersion?: string
  readonly driver?: AgentPluginDriver
  readonly descriptionZh?: string
  readonly description: string
  readonly defaultCommand: string
  readonly defaultArgs?: readonly string[]
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly supportsResume?: boolean
  readonly supportsInterrupt?: boolean
  readonly modelInput?: 'text' | 'catalog'
  readonly speedLevels?: readonly string[]
  readonly effortLevels?: readonly string[]
  readonly supportsConfig?: boolean
  readonly supportsExternalDiscovery?: boolean
  readonly supportsQuota?: boolean
  readonly quotaMode?: AgentQuotaMode
  readonly attachmentCapabilities?: import('../../primitives/index.js').SessionAttachmentCapabilities
  readonly cliCompatibility?: AgentCliCompatibility
  readonly icon?: string
  readonly installHint?: string
  readonly upgradeHint?: string
  readonly homepage?: string
  readonly source: 'builtin' | 'plugin'
  readonly pluginSource?: AgentPluginSource
  readonly pluginDir?: string
}

export interface AgentCatalogEntry extends AgentAdapterManifest {
  readonly installed: boolean
  readonly resolvedBinaryPath: string | null
  readonly detectedCliVersion?: string | null
  readonly matchedCliProfileId?: string | null
  readonly builtinVersion?: string
  readonly hasOverride?: boolean
  readonly supportedSafetyModes?: readonly import('./defaults.js').PermissionTier[]
  readonly nativeLaunchModes?: readonly import('./agent-events.js').AgentConfigChoice[]
}
