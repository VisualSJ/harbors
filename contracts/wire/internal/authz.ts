import { z } from 'zod'
import { RPC_METHOD } from './rpc-schema.js'

// ---------------------------------------------------------------------------
// 1. 11 Atomic Device Capabilities (frozen contract per docs/security/permission-matrix.md)
// ---------------------------------------------------------------------------

export const DEVICE_CAPABILITIES = [
  'workspaceRead',
  'agentChat',
  'taskRead',
  'taskWrite',
  'taskExecute',
  'approvalStandard',
  'approvalHighRisk',
  'terminalRead',
  'terminalControl',
  'adminSettings',
  'multiHost'
] as const

export type DeviceCapability = (typeof DEVICE_CAPABILITIES)[number]
export type DeviceCapabilities = Readonly<Record<DeviceCapability, boolean>>

export const DeviceCapabilitiesSchema = z
  .object({
    workspaceRead: z.boolean(),
    agentChat: z.boolean(),
    taskRead: z.boolean(),
    taskWrite: z.boolean(),
    taskExecute: z.boolean(),
    approvalStandard: z.boolean(),
    approvalHighRisk: z.boolean(),
    terminalRead: z.boolean(),
    terminalControl: z.boolean(),
    adminSettings: z.boolean(),
    multiHost: z.boolean()
  })
  .strict()

/**
 * Default capabilities granted to newly paired standard remote devices:
 * 5 allowed (workspaceRead, agentChat, taskRead, taskWrite, approvalStandard),
 * 6 denied (taskExecute, approvalHighRisk, terminalRead, terminalControl, adminSettings, multiHost).
 */
export const DEFAULT_DEVICE_CAPABILITIES: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: true,
  taskWrite: true,
  taskExecute: false,
  approvalStandard: true,
  approvalHighRisk: false,
  terminalRead: false,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Read-only device capabilities preset: only workspaceRead and taskRead enabled.
 */
export const READ_ONLY_DEVICE_CAPABILITIES: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: false,
  taskRead: true,
  taskWrite: false,
  taskExecute: false,
  approvalStandard: false,
  approvalHighRisk: false,
  terminalRead: false,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Fail-closed zero-capability preset.
 */
export const DENY_ALL_DEVICE_CAPABILITIES: DeviceCapabilities = Object.freeze({
  workspaceRead: false,
  agentChat: false,
  taskRead: false,
  taskWrite: false,
  taskExecute: false,
  approvalStandard: false,
  approvalHighRisk: false,
  terminalRead: false,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Full-capability ceiling preset (used only as explicit upper bounds on local host policies).
 */
export const FULL_DEVICE_CAPABILITIES: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: true,
  taskWrite: true,
  taskExecute: true,
  approvalStandard: true,
  approvalHighRisk: true,
  terminalRead: true,
  terminalControl: true,
  adminSettings: true,
  multiHost: true
})

/**
 * Normalize an arbitrary/partial capability object into a strict frozen DeviceCapabilities.
 * Any missing, undefined, null, or non-true value evaluates to false (fail-closed).
 */
export function normalizeDeviceCapabilities(
  input?: Partial<Record<DeviceCapability, boolean>> | null
): DeviceCapabilities {
  if (!input || typeof input !== 'object') {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  const out = {} as Record<DeviceCapability, boolean>
  for (const cap of DEVICE_CAPABILITIES) {
    out[cap] = input[cap] === true
  }
  return Object.freeze(out)
}

/**
 * Strictly monotonic intersection of two capability sets.
 * Missing/undefined/null on either side evaluates to false for every capability.
 */
export function intersectDeviceCapabilities(
  a?: Partial<Record<DeviceCapability, boolean>> | null,
  b?: Partial<Record<DeviceCapability, boolean>> | null
): DeviceCapabilities {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  const out = {} as Record<DeviceCapability, boolean>
  for (const cap of DEVICE_CAPABILITIES) {
    out[cap] = a[cap] === true && b[cap] === true
  }
  return Object.freeze(out)
}

// ---------------------------------------------------------------------------
// 2. Peer Effective Grant & Four-Layer Intersection
// ---------------------------------------------------------------------------

export const PeerGrantLevelSchema = z.enum(['none', 'read', 'write'])

export const PeerEffectiveGrantSchema = z
  .object({
    grant: PeerGrantLevelSchema,
    taskRead: z.boolean(),
    taskWrite: z.boolean(),
    taskExecute: z.boolean(),
    syncTasks: z.boolean(),
    workbench: z.boolean(),
    delegatedCapCeiling: DeviceCapabilitiesSchema
  })
  .strict()

export type PeerEffectiveGrant = z.infer<typeof PeerEffectiveGrantSchema>

export const DENY_PEER_EFFECTIVE_GRANT: PeerEffectiveGrant = Object.freeze({
  grant: 'none',
  taskRead: false,
  taskWrite: false,
  taskExecute: false,
  syncTasks: false,
  workbench: false,
  delegatedCapCeiling: DENY_ALL_DEVICE_CAPABILITIES
})

export const READ_ONLY_PEER_CAP_CEILING: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: false,
  taskRead: true,
  taskWrite: false,
  taskExecute: false,
  approvalStandard: false,
  approvalHighRisk: false,
  terminalRead: false,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Conservative capability ceiling applied when migrating legacy v2 peers or
 * handling v2 peers lacking explicit delegatedCapCeiling / task flags.
 * Never grants any write, taskExecute, terminalControl, adminSettings, or multiHost capability.
 */
export const PEER_V2_LEGACY_UPGRADE_CAP_CEILING: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: false,
  taskRead: false,
  taskWrite: false,
  taskExecute: false,
  approvalStandard: false,
  approvalHighRisk: false,
  terminalRead: false,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Least-privilege default capability ceiling when a local admin grants write access
 * to a peer without specifying an explicit delegatedCapCeiling.
 */
export const DEFAULT_PEER_WRITE_CAP_CEILING: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: false,
  taskWrite: false,
  taskExecute: false,
  approvalStandard: true,
  approvalHighRisk: false,
  terminalRead: true,
  terminalControl: false,
  adminSettings: false,
  multiHost: false
})

/**
 * Default outbound forwarding policy on a source host (never forwards transitive multiHost).
 */
export const PEER_SOURCE_FORWARD_POLICY: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: true,
  taskWrite: true,
  taskExecute: true,
  approvalStandard: true,
  approvalHighRisk: true,
  terminalRead: true,
  terminalControl: true,
  adminSettings: true,
  multiHost: false
})

/**
 * Target host resource policy for direct peer-to-peer requests (no transitive multiHost).
 */
export const PEER_TARGET_RESOURCE_POLICY_DIRECT: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: true,
  taskWrite: true,
  taskExecute: true,
  approvalStandard: true,
  approvalHighRisk: true,
  terminalRead: true,
  terminalControl: true,
  adminSettings: true,
  multiHost: false
})

/**
 * Target host resource policy for requests proxied via a remote/phone device (blocks adminSettings and multiHost).
 */
export const PEER_TARGET_RESOURCE_POLICY_VIA_PHONE: DeviceCapabilities = Object.freeze({
  workspaceRead: true,
  agentChat: true,
  taskRead: true,
  taskWrite: true,
  taskExecute: true,
  approvalStandard: true,
  approvalHighRisk: true,
  terminalRead: true,
  terminalControl: true,
  adminSettings: false,
  multiHost: false
})

/**
 * Derive a fail-closed capability ceiling from a PeerEffectiveGrant.
 * Always disables transitive multiHost forwarding on inbound peer grants.
 */
export function peerGrantToCapabilities(
  peerGrant?: Partial<PeerEffectiveGrant> | null
): DeviceCapabilities {
  if (!peerGrant || typeof peerGrant !== 'object') {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  if (peerGrant.grant !== 'read' && peerGrant.grant !== 'write') {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  const ceiling = normalizeDeviceCapabilities(peerGrant.delegatedCapCeiling)
  const canWrite = peerGrant.grant === 'write'
  const workbench = peerGrant.workbench === true
  return Object.freeze({
    workspaceRead: workbench && ceiling.workspaceRead,
    agentChat: workbench && canWrite && ceiling.agentChat,
    taskRead: peerGrant.taskRead === true && ceiling.taskRead,
    taskWrite: canWrite && peerGrant.taskWrite === true && ceiling.taskWrite,
    taskExecute: canWrite && peerGrant.taskExecute === true && ceiling.taskExecute,
    approvalStandard: workbench && canWrite && ceiling.approvalStandard,
    approvalHighRisk: workbench && canWrite && ceiling.approvalHighRisk,
    terminalRead: workbench && ceiling.terminalRead,
    terminalControl: workbench && canWrite && ceiling.terminalControl,
    adminSettings: workbench && canWrite && ceiling.adminSettings,
    // Transitive multi-hop proxy is always denied for inbound peer links.
    multiHost: false
  })
}

export interface FourLayerCapabilitiesInput {
  readonly deviceGrant?: Partial<Record<DeviceCapability, boolean>> | null
  readonly sourceForwardPolicy?: Partial<Record<DeviceCapability, boolean>> | null
  readonly targetPeerGrant?: Partial<Record<DeviceCapability, boolean>> | null
  readonly targetResourcePolicy?: Partial<Record<DeviceCapability, boolean>> | null
}

/**
 * Four-layer monotonic intersection pure function:
 *   DeviceGrant ∩ SourceForwardPolicy ∩ TargetPeerGrant ∩ TargetResourcePolicy
 *
 * If ANY of the four layers is missing/undefined/null, returns DENY_ALL_DEVICE_CAPABILITIES
 * (fail-closed, denying all write and privileged operations).
 */
export function computeEffectiveCapabilities(
  input: FourLayerCapabilitiesInput
): DeviceCapabilities {
  if (
    !input ||
    !input.deviceGrant ||
    !input.sourceForwardPolicy ||
    !input.targetPeerGrant ||
    !input.targetResourcePolicy
  ) {
    return DENY_ALL_DEVICE_CAPABILITIES
  }
  const ab = intersectDeviceCapabilities(input.deviceGrant, input.sourceForwardPolicy)
  const cd = intersectDeviceCapabilities(input.targetPeerGrant, input.targetResourcePolicy)
  return intersectDeviceCapabilities(ab, cd)
}

// ---------------------------------------------------------------------------
// 3. Authz Subject, Resource, Context, Decision, Port
// ---------------------------------------------------------------------------

export type AuthzResourceKind =
  | 'workspace'
  | 'bot'
  | 'session'
  | 'terminal'
  | 'task'
  | 'memory'
  | 'plugin'
  | 'system'

export interface AuthzResource {
  readonly kind: AuthzResourceKind
  readonly id?: string
  readonly safetyMode?: string
  readonly owner?: string
  readonly isMainWorktree?: boolean
  readonly createdBySessionId?: string
  readonly approvalRisk?: 'standard' | 'low' | 'medium' | 'high' | 'unknown'
  readonly targetHostId?: string
}

export type AuthzSubject =
  | {
      readonly kind: 'local_admin'
      readonly clientKind?: 'cli' | 'frontend' | 'hook'
      readonly confirmDangerousBypass?: boolean
    }
  | {
      readonly kind: 'managed_agent'
      readonly sessionId?: string
      readonly botId?: string
      readonly workerOwner?: string
      readonly isGenuineBotCaller?: boolean
      readonly isLeafWorker?: boolean
      readonly isSideChat?: boolean
      readonly targetSessionCreatedBy?: string
      readonly targetWorkspaceIsMain?: boolean
    }
  | {
      readonly kind: 'remote_device'
      readonly deviceId: string
      readonly fullTrust?: boolean
      readonly capabilities?: Partial<Record<DeviceCapability, boolean>> | null
      readonly multiHost?: boolean
    }
  | {
      readonly kind: 'peer_node'
      readonly fullTrust?: boolean
      readonly nodeId: string
      readonly peerGrant?: Partial<PeerEffectiveGrant> | null
      readonly delegatedCapabilities?: Partial<Record<DeviceCapability, boolean>> | null
      readonly sourceForwardPolicy?: Partial<Record<DeviceCapability, boolean>> | null
      readonly targetResourcePolicy?: Partial<Record<DeviceCapability, boolean>> | null
      readonly pairingVersion?: number
      readonly viaPhone?: boolean
      readonly confirmDangerousBypass?: boolean
    }

export interface AuthzContext {
  readonly subject: AuthzSubject
  readonly action: string
  readonly params?: Readonly<Record<string, unknown>>
  readonly resource?: AuthzResource
  readonly viaPhone?: boolean
  readonly confirmDangerousBypass?: boolean
  readonly localHostId?: string
}

export type AuthzDecisionCode =
  | 'ALLOWED'
  | 'POLICY_MISSING'
  | 'CAPABILITY_DENIED'
  | 'LOCAL_ONLY'
  | 'BYPASS_DENIED'
  | 'PEER_DENIED'
  | 'MANAGED_AGENT_DENIED'
  | 'INVALID_SUB_ACTION'
  | 'MULTI_HOST_DENIED'

export interface AuthzDecision {
  readonly allowed: boolean
  readonly reason: string
  readonly code: AuthzDecisionCode
  readonly requiredCapability?: DeviceCapability | 'local_only' | 'syncTasks' | 'bypass'
}

export interface AuthzPort {
  authorize(ctx: AuthzContext): AuthzDecision
  canSwitchBypass?(input: {
    readonly subject: AuthzSubject
    readonly targetSafetyMode?: string
    readonly confirmDangerousBypass?: boolean
  }): AuthzDecision
}

// ---------------------------------------------------------------------------
// 4. Non-RPC Authz Actions & Action Rules
// ---------------------------------------------------------------------------

export const NON_RPC_AUTHZ_ACTIONS = {
  ATTACHMENT_UPLOAD: 'attachment.upload',
  ATTACHMENT_READ: 'attachment.read',
  PTY_READ: 'pty.read',
  PTY_WRITE: 'pty.write',
  PTY_FENCED_WRITE: 'pty.fencedWrite',
  PTY_FLOW: 'pty.flow',
  EVENT_SUBSCRIBE: 'event.subscribe',
  PTY_DATA: 'pty.data',
  HTTP_LOCAL_IMAGE: 'http.localImage',
  HTTP_PLUGIN_ASSET: 'http.pluginAsset'
} as const

export type NonRpcAuthzAction =
  (typeof NON_RPC_AUTHZ_ACTIONS)[keyof typeof NON_RPC_AUTHZ_ACTIONS]

export const COMPOSITE_RPC_METHODS = [
  RPC_METHOD.TASK_CHANGE,
  RPC_METHOD.MEMORY,
  RPC_METHOD.AGENT_CREATE,
  RPC_METHOD.AGENT_SET_CONFIG,
  RPC_METHOD.NODE_CALL,
  RPC_METHOD.AGENT_PLUGINS
] as const

export type CompositeRpcMethod = (typeof COMPOSITE_RPC_METHODS)[number]

export type AuthzRuleAccess = 'local_only' | 'capability' | 'sync_tasks' | 'composite'

export interface AuthzActionRule {
  readonly access: AuthzRuleAccess
  readonly capability?: DeviceCapability
  readonly anyOfCapabilities?: readonly DeviceCapability[]
  readonly allOfCapabilities?: readonly DeviceCapability[]
  readonly isWrite: boolean
  readonly requestsBypass?: boolean
  readonly resourceKind?: AuthzResourceKind
  readonly compositeId?: CompositeRpcMethod
  readonly subActions?: Readonly<Record<string, AuthzActionRule>>
}

const capRule = (
  capability: DeviceCapability,
  isWrite: boolean,
  resourceKind: AuthzResourceKind,
  extras?: Pick<AuthzActionRule, 'anyOfCapabilities' | 'allOfCapabilities' | 'requestsBypass'>
): AuthzActionRule =>
  Object.freeze({
    access: 'capability' as const,
    capability,
    isWrite,
    resourceKind,
    ...(extras?.anyOfCapabilities ? { anyOfCapabilities: Object.freeze([...extras.anyOfCapabilities]) } : {}),
    ...(extras?.allOfCapabilities ? { allOfCapabilities: Object.freeze([...extras.allOfCapabilities]) } : {}),
    ...(extras?.requestsBypass ? { requestsBypass: true } : {})
  })

const localOnlyRule = (
  isWrite: boolean,
  resourceKind: AuthzResourceKind = 'system'
): AuthzActionRule =>
  Object.freeze({
    access: 'local_only' as const,
    isWrite,
    resourceKind
  })

const syncTasksRule = (): AuthzActionRule =>
  Object.freeze({
    access: 'sync_tasks' as const,
    isWrite: true,
    resourceKind: 'task' as const
  })

export const NON_RPC_AUTHZ_RULES: Readonly<Record<NonRpcAuthzAction, AuthzActionRule>> =
  Object.freeze({
    [NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_UPLOAD]: capRule('agentChat', true, 'session'),
    [NON_RPC_AUTHZ_ACTIONS.ATTACHMENT_READ]: capRule('workspaceRead', false, 'session', {
      anyOfCapabilities: ['workspaceRead', 'agentChat']
    }),
    [NON_RPC_AUTHZ_ACTIONS.PTY_READ]: capRule('terminalRead', false, 'terminal', {
      anyOfCapabilities: ['terminalRead', 'terminalControl']
    }),
    [NON_RPC_AUTHZ_ACTIONS.PTY_WRITE]: capRule('terminalControl', true, 'terminal'),
    [NON_RPC_AUTHZ_ACTIONS.PTY_FENCED_WRITE]: capRule('terminalControl', true, 'terminal'),
    [NON_RPC_AUTHZ_ACTIONS.PTY_FLOW]: capRule('terminalRead', false, 'terminal', {
      anyOfCapabilities: ['terminalRead', 'terminalControl']
    }),
    [NON_RPC_AUTHZ_ACTIONS.EVENT_SUBSCRIBE]: capRule('workspaceRead', false, 'system'),
    [NON_RPC_AUTHZ_ACTIONS.PTY_DATA]: capRule('terminalRead', false, 'terminal', {
      anyOfCapabilities: ['terminalRead', 'terminalControl']
    }),
    [NON_RPC_AUTHZ_ACTIONS.HTTP_LOCAL_IMAGE]: localOnlyRule(false, 'workspace'),
    [NON_RPC_AUTHZ_ACTIONS.HTTP_PLUGIN_ASSET]: localOnlyRule(false, 'plugin')
  })

// ---------------------------------------------------------------------------
// 5. Composite RPC Sub-Action Tables & Exact Resolver (fail-closed -> null)
// ---------------------------------------------------------------------------

const VALID_SAFETY_MODES: ReadonlySet<string> = new Set([
  'plan',
  'default',
  'accept-edits',
  'auto',
  'bypass'
])

const KNOWN_CONFIG_OPTION_IDS: ReadonlySet<string> = new Set([
  'agent',
  'model',
  'effort',
  'thought_level',
  'reasoning',
  'reasoning_effort',
  'thinking',
  'thinking_level'
])

export const COMPOSITE_SUB_ACTION_RULES: Readonly<
  Record<CompositeRpcMethod, Readonly<Record<string, AuthzActionRule>>>
> = Object.freeze({
  [RPC_METHOD.TASK_CHANGE]: Object.freeze({
    create: capRule('taskWrite', true, 'task'),
    edit: capRule('taskWrite', true, 'task'),
    take: capRule('taskWrite', true, 'task'),
    backlog: capRule('taskWrite', true, 'task'),
    reopen: capRule('taskWrite', true, 'task'),
    complete: capRule('taskWrite', true, 'task'),
    cancel: capRule('taskWrite', true, 'task'),
    comment: capRule('taskWrite', true, 'task'),
    link: capRule('taskWrite', true, 'task'),
    unlink: capRule('taskWrite', true, 'task'),
    unschedule: capRule('taskWrite', true, 'task'),
    pause: capRule('taskWrite', true, 'task'),
    archive: capRule('taskWrite', true, 'task'),
    restore: capRule('taskWrite', true, 'task'),
    delete: capRule('taskWrite', true, 'task'),
    start: capRule('taskExecute', true, 'task'),
    runNow: capRule('taskExecute', true, 'task'),
    confirmMissedRun: capRule('taskExecute', true, 'task'),
    schedule: capRule('taskExecute', true, 'task'),
    resume: capRule('taskExecute', true, 'task')
  }),
  [RPC_METHOD.MEMORY]: Object.freeze({
    read: capRule('workspaceRead', false, 'memory'),
    search: capRule('workspaceRead', false, 'memory'),
    save: capRule('adminSettings', true, 'memory'),
    delete: capRule('adminSettings', true, 'memory')
  }),
  [RPC_METHOD.AGENT_CREATE]: Object.freeze({
    standard: capRule('agentChat', true, 'session'),
    side: capRule('agentChat', true, 'session'),
    worker: capRule('taskExecute', true, 'session'),
    bypass: capRule('agentChat', true, 'session', { requestsBypass: true })
  }),
  [RPC_METHOD.AGENT_SET_CONFIG]: Object.freeze({
    mode: capRule('agentChat', true, 'session'),
    option: capRule('agentChat', true, 'session'),
    bypass: capRule('agentChat', true, 'session', { requestsBypass: true })
  }),
  [RPC_METHOD.NODE_CALL]: Object.freeze({
    list: capRule('multiHost', false, 'system', { allOfCapabilities: ['multiHost', 'workspaceRead'] }),
    progress: capRule('multiHost', false, 'session', { allOfCapabilities: ['multiHost', 'workspaceRead'] }),
    send: capRule('multiHost', true, 'session', { allOfCapabilities: ['multiHost', 'agentChat'] }),
    delegate: capRule('multiHost', true, 'session', { allOfCapabilities: ['multiHost', 'taskExecute'] }),
    task: capRule('multiHost', true, 'task', { allOfCapabilities: ['multiHost', 'taskWrite'] }),
    taskSync: syncTasksRule(),
    workbench: capRule('multiHost', true, 'system', { allOfCapabilities: ['multiHost'] })
  }),
  [RPC_METHOD.AGENT_PLUGINS]: Object.freeze({
    list: capRule('workspaceRead', false, 'plugin'),
    reload: capRule('adminSettings', true, 'plugin'),
    installLink: localOnlyRule(true, 'plugin'),
    installPackage: localOnlyRule(true, 'plugin'),
    uninstall: localOnlyRule(true, 'plugin'),
    checkUpdates: localOnlyRule(true, 'plugin'),
    installOnline: localOnlyRule(true, 'plugin')
  })
})

export interface ResolvedCompositeSubAction {
  readonly subAction: string
  readonly rule: AuthzActionRule
}

function asRecordParam(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readOptionalSafetyMode(params: Record<string, unknown>, key: string): string | undefined | null {
  if (!(key in params) || params[key] === undefined || params[key] === null) return undefined
  if (typeof params[key] !== 'string') return null
  const val = params[key]
  if (!VALID_SAFETY_MODES.has(val)) return null
  return val
}

/**
 * Exact sub-action resolver for the 6 composite RPC methods.
 * Returns null for any missing/invalid/unknown sub-action to trigger fail-closed denial.
 */
export function resolveCompositeSubAction(
  method: string,
  rawParams?: Readonly<Record<string, unknown>> | null
): ResolvedCompositeSubAction | null {
  const params = asRecordParam(rawParams)

  switch (method) {
    case RPC_METHOD.TASK_CHANGE: {
      const action = typeof params.action === 'string' ? params.action : ''
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.TASK_CHANGE]
      if (!Object.hasOwn(table, action)) return null
      const base = table[action]!
      const fields = asRecordParam(params.fields)
      const recurrence = asRecordParam(params.recurrence)
      const requestsBypass =
        fields.launchSafetyMode === 'bypass' || recurrence.launchSafetyMode === 'bypass'
      return {
        subAction: action,
        rule: requestsBypass ? Object.freeze({ ...base, requestsBypass: true }) : base
      }
    }

    case RPC_METHOD.MEMORY: {
      const action = typeof params.action === 'string' ? params.action : ''
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.MEMORY]
      if (!Object.hasOwn(table, action)) return null
      return { subAction: action, rule: table[action]! }
    }

    case RPC_METHOD.AGENT_CREATE: {
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_CREATE]
      const safetyMode = readOptionalSafetyMode(params, 'safetyMode')
      const defaultSafetyMode = readOptionalSafetyMode(params, 'defaultSafetyMode')
      if (safetyMode === null || defaultSafetyMode === null) return null
      if (safetyMode === 'bypass' || defaultSafetyMode === 'bypass') {
        return { subAction: 'bypass', rule: table.bypass! }
      }
      if (
        (typeof params.createdByBotId === 'string' && params.createdByBotId.trim().length > 0) ||
        params.dispatch === true ||
        params.worker === true
      ) {
        return { subAction: 'worker', rule: table.worker! }
      }
      if (typeof params.sideOfSessionId === 'string' && params.sideOfSessionId.trim().length > 0) {
        return { subAction: 'side', rule: table.side! }
      }
      return { subAction: 'standard', rule: table.standard! }
    }

    case RPC_METHOD.AGENT_SET_CONFIG: {
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_SET_CONFIG]
      const configId = typeof params.configId === 'string' ? params.configId.trim() : ''
      if (!configId) return null
      if (configId === 'mode' || configId === 'safetyMode') {
        const value = typeof params.value === 'string' ? params.value.trim() : ''
        if (!value || !VALID_SAFETY_MODES.has(value)) return null
        if (value === 'bypass') {
          return { subAction: 'bypass', rule: table.bypass! }
        }
        return { subAction: 'mode', rule: table.mode! }
      }
      if (KNOWN_CONFIG_OPTION_IDS.has(configId)) {
        return { subAction: 'option', rule: table.option! }
      }
      return null
    }

    case RPC_METHOD.NODE_CALL: {
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.NODE_CALL]
      const input = asRecordParam(params.input)
      const op = typeof input.op === 'string' ? input.op : ''
      if (!Object.hasOwn(table, op)) return null
      const base = table[op]!
      const requestsBypass = op === 'delegate' && input.safetyMode === 'bypass'
      return {
        subAction: op,
        rule: requestsBypass ? Object.freeze({ ...base, requestsBypass: true }) : base
      }
    }

    case RPC_METHOD.AGENT_PLUGINS: {
      const table = COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_PLUGINS]
      const action = params.action === undefined ? 'list' : typeof params.action === 'string' ? params.action : ''
      if (!Object.hasOwn(table, action)) return null
      return { subAction: action, rule: table[action]! }
    }

    default:
      return null
  }
}

export function isCompositeRpcMethod(method: string): method is CompositeRpcMethod {
  return (COMPOSITE_RPC_METHODS as readonly string[]).includes(method)
}

export function isValidAuthzActionRule(rule: AuthzActionRule | undefined): boolean {
  if (!rule || typeof rule !== 'object') return false
  if (typeof rule.isWrite !== 'boolean') return false
  if (rule.access === 'local_only' || rule.access === 'sync_tasks') return true
  if (rule.access === 'capability') {
    const validCap = (c: unknown): c is DeviceCapability =>
      typeof c === 'string' && (DEVICE_CAPABILITIES as readonly string[]).includes(c)
    if (!validCap(rule.capability)) return false
    if (rule.anyOfCapabilities && (!Array.isArray(rule.anyOfCapabilities) || rule.anyOfCapabilities.length === 0 || !rule.anyOfCapabilities.every(validCap))) {
      return false
    }
    if (rule.allOfCapabilities && (!Array.isArray(rule.allOfCapabilities) || rule.allOfCapabilities.length === 0 || !rule.allOfCapabilities.every(validCap))) {
      return false
    }
    return true
  }
  if (rule.access === 'composite') {
    if (!rule.compositeId || !isCompositeRpcMethod(rule.compositeId)) return false
    if (!rule.subActions || typeof rule.subActions !== 'object') return false
    const entries = Object.values(rule.subActions)
    return entries.length > 0 && entries.every((sub) => isValidAuthzActionRule(sub))
  }
  return false
}
