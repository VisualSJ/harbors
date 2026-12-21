import { z } from 'zod'
import type { AgentQuotaSnapshot, DefaultsRow } from '../../events/index.js'
import type { DiagnosticsSnapshot } from './diagnostics.js'
import { AgentPluginsParamsSchema, type AgentPluginsResult } from './agent-plugins.js'
import {
  COMPOSITE_RPC_METHODS,
  COMPOSITE_SUB_ACTION_RULES,
  isCompositeRpcMethod,
  isValidAuthzActionRule,
  NON_RPC_AUTHZ_ACTIONS,
  NON_RPC_AUTHZ_RULES,
  resolveCompositeSubAction,
  type AuthzActionRule,
  type ResolvedCompositeSubAction
} from './authz.js'
import { HubManageParamsSchema, type HubInviteResult, type HubStatus } from './hub.js'
import { DaemonAutostartParamsSchema, RPC_METHOD, type DaemonAutostartResult, type RpcMethod } from './rpc-schema.js'

export interface AgentModelOptions {
  kind: string
  input: 'text' | 'catalog'
  models: { name: string; levels: string[] }[]
}

const id = z.string().trim().min(1).max(1024)
const approval = z.object({
  sessionId: id, requestId: id, decision: z.enum(['allow', 'deny']), reason: z.string().optional()
})
const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/)
const schemas = {
  'resource.read': z.object({
    sessionId: id, turnId: id,
    path: z.string().min(1).max(4096), parent: z.string().min(1).max(4096).optional(),
    offset: z.number().int().min(0).max(128 * 1024 * 1024),
    revision: z.string().max(160).optional()
  }).strict(),
  'memory.manage': z.object({
    bot: id, name: z.string().min(1).max(100).optional(),
    action: z.enum(['read', 'save', 'delete', 'search']),
    text: z.string().max(131072).optional(), version: z.string().length(64).optional()
  }).strict().refine(p => p.action !== 'save' || p.text !== undefined),
  'settings.read': z.object({}).strict(),
  'settings.save': z.object({
    scope: z.enum(['global', 'bot']), id: z.string().max(256),
    version: z.number().int().nonnegative().safe(),
    confirmDangerousBypass: z.boolean().optional(),
    values: z.object({
      agent: token.optional(), modelAgent: token.optional(), model: token.optional(),
      effort: z.string().regex(/^[a-z_]{1,32}$/).optional(),
      safetyMode: z.enum(['plan', 'default', 'accept-edits', 'auto', 'bypass']).optional(),
      nativeLaunchMode: z.object({ agent: token, value: token }).strict().optional()
    }).strict()
  }).strict(),
  'workspace.directories': z.object({
    path: z.string().min(1).max(4096).optional(),
    offset: z.number().int().nonnegative().safe().optional()
  }).strict(),
  'agent.approve': approval,
  'agent.plugins': AgentPluginsParamsSchema,
  'hub.status': z.object({}).strict(),
  'hub.manage': HubManageParamsSchema,
  'agent.quota': z.object({
    agentKind: token.optional(),
    refresh: z.boolean().optional()
  }).strict(),
  'daemon.autostart': DaemonAutostartParamsSchema,
  'diagnostics.read': z.object({
    after: z.number().int().nonnegative().safe().optional(),
    limit: z.number().int().positive().max(500).optional()
  }).strict(),
  'evolution.status': z.object({
    bot: id
  }).strict(),
  'evolution.dismiss': z.object({
    bot: id,
    text: z.string().trim().min(1).max(400),
    signature: z.string().trim().min(1).max(160).optional()
  }).strict(),
  'evolution.run': z.object({
    bot: id,
    resume: z.boolean().optional(),
    force: z.boolean().optional()
  }).strict()
}

export interface RequestResults {
  'memory.manage': {
    path: string; files: string[]; name: string; text: string
    version: string; status: string
    results?: { name: string; text: string; version: string; status: string }[]
  }
  'settings.read': {
    rows: DefaultsRow[]
    codex: { name: string; levels: string[] }[]
    modelOptions?: AgentModelOptions[]
  }
  'resource.read': { data: string; size: number; revision: string; mime: string; name: string }
  'settings.save': DefaultsRow
  'workspace.directories': {
    path: string
    parent: string | null
    directories: string[]
    nextOffset: number | null
  }
  'agent.approve': Omit<z.infer<typeof approval>, 'reason'>
  'agent.plugins': AgentPluginsResult
  'hub.status': HubStatus
  'hub.manage': HubStatus & { readonly invite?: HubInviteResult }
  'agent.quota': { readonly quotas: readonly AgentQuotaSnapshot[] }
  'daemon.autostart': DaemonAutostartResult
  'diagnostics.read': DiagnosticsSnapshot
  'evolution.status': {
    botId: string
    enabled: boolean
    running: boolean
    queued: boolean
    pendingCount: number
    paused: boolean
    pausedReason?: string
    consecutiveFailures: number
    lastScannedAtMs: number
    lastRunAtMs?: number
    lastOutcome?: 'extracted' | 'no_signal' | 'empty' | 'skipped' | 'failed'
    lastError?: string
    dismissedCount: number
  }
  'evolution.dismiss': RequestResults['evolution.status']
  'evolution.run': {
    botId: string
    status: 'extracted' | 'no_signal' | 'empty' | 'skipped' | 'failed' | 'paused'
    addedCount: number
    reason?: string
  }
}

export type RequestParams<M extends keyof RequestResults> = z.infer<(typeof schemas)[M]>

export function validateRpcParams(method: RpcMethod, params: unknown): boolean {
  if (!Object.hasOwn(schemas, method)) return true // Incremental v1 adoption, dispatcher validates legacy methods.
  return schemas[method as keyof typeof schemas].safeParse(params ?? {}).success
}

export interface RequestPolicy {
  readonly readonly: boolean
  readonly timeoutMs: number
  readonly permission: 'local' | 'authenticated'
  readonly route: 'daemon'
  readonly authzRule: AuthzActionRule
  readonly subActionResolver?: (params?: Readonly<Record<string, unknown>> | null) => ResolvedCompositeSubAction | null
}
const reads = new Set<RpcMethod>([
  'worker.bots','worker.list','worker.get','worker.dispatches',
  'resource.read', 'settings.read', 'hello', 'daemon.status', 'diagnostics.read', 'hub.status', 'lan.status', 'node.status', 'workspace.directories', 'workspace.files', 'workspace.list',
  'session.list', 'session.get', 'session.capabilities', 'agent.catalog', 'agent.commands', 'agent.quota', 'agent.listExternal',
  'agent.readSummary', 'agent.waitTurn', 'agent.history', 'agent.subscribe', 'agent.unsubscribe',
  'task.list', 'task.syncLog', 'task.unmergePreview', 'bot.list', 'bot.getMemory', 'evolution.status'
])
// Allow for process startup, ACP initialize, a 60s session handshake and configuration.
const agentStartup = new Set<RpcMethod>([
  'worker.start', 'worker.send', 'agent.sendTurn', 'agent.create', 'agent.importExternal', 'bot.createSession'
])

function rpcTimeoutMs(method: RpcMethod): number {
  if (method === 'agent.waitTurn' || method === 'worker.wait' || method === 'evolution.run') return 185_000
  if (agentStartup.has(method)) return 90_000
  if (method === 'workspace.create' || method === 'bot.create') return 60_000
  return 15_000
}

const RPC_AUTHZ_RULES: Readonly<Record<RpcMethod, AuthzActionRule>> = Object.freeze({
  [RPC_METHOD.HELLO]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.SETTINGS_READ]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.SETTINGS_SAVE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.DIAGNOSTICS_READ]: Object.freeze({ access: 'local_only', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.HUB_STATUS]: Object.freeze({ access: 'local_only', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.HUB_MANAGE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.NODE_STATUS]: Object.freeze({ access: 'capability', capability: 'multiHost', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.NODE_MANAGE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.NODE_CALL]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'system',
    compositeId: RPC_METHOD.NODE_CALL,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.NODE_CALL]
  }),
  [RPC_METHOD.LAN_STATUS]: Object.freeze({ access: 'local_only', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.LAN_ENABLE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.LAN_DISABLE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.LAN_DECIDE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.LAN_MULTI_HOST]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.LAN_REVOKE]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.TERMINAL_CONTROL]: Object.freeze({ access: 'capability', capability: 'terminalControl', isWrite: true, resourceKind: 'terminal' }),
  [RPC_METHOD.DAEMON_PLUGINS]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'plugin' }),
  [RPC_METHOD.DAEMON_STATUS]: Object.freeze({ access: 'local_only', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.DAEMON_AUTOSTART]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.DAEMON_SHUTDOWN]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.WORKSPACE_DIRECTORIES]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_FILES]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_LIST]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_REGISTER]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_CREATE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_UPDATE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'workspace' }),
  [RPC_METHOD.WORKSPACE_REMOVE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'workspace' }),
  [RPC_METHOD.SESSION_LIST]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_GET]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_CAPABILITIES]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_RENAME]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_ARCHIVE]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_RESTORE]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_DELETE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.SESSION_STOP]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.TERMINAL_CREATE]: Object.freeze({ access: 'capability', capability: 'terminalControl', isWrite: true, resourceKind: 'terminal' }),
  [RPC_METHOD.TERMINAL_ATTACH]: Object.freeze({ access: 'capability', capability: 'terminalRead', anyOfCapabilities: Object.freeze(['terminalRead', 'terminalControl'] as const), isWrite: false, resourceKind: 'terminal' }),
  [RPC_METHOD.TERMINAL_DETACH]: Object.freeze({ access: 'capability', capability: 'terminalRead', anyOfCapabilities: Object.freeze(['terminalRead', 'terminalControl'] as const), isWrite: false, resourceKind: 'terminal' }),
  [RPC_METHOD.TERMINAL_RESIZE]: Object.freeze({ access: 'capability', capability: 'terminalControl', isWrite: true, resourceKind: 'terminal' }),
  [RPC_METHOD.TERMINAL_KILL]: Object.freeze({ access: 'capability', capability: 'terminalControl', isWrite: true, resourceKind: 'terminal' }),
  [RPC_METHOD.AGENT_CATALOG]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'plugin' }),
  [RPC_METHOD.AGENT_PLUGINS]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'plugin',
    compositeId: RPC_METHOD.AGENT_PLUGINS,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_PLUGINS]
  }),
  [RPC_METHOD.AGENT_COMMANDS]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_QUOTA]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'system' }),
  [RPC_METHOD.WORKER_SET_KEEP_ALIVE]: Object.freeze({ access: 'capability', capability: 'taskExecute', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_RESOLVE]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'bot' }),
  [RPC_METHOD.WORKER_BOTS]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'bot' }),
  [RPC_METHOD.WORKER_LIST]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_GET]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_START]: Object.freeze({ access: 'capability', capability: 'taskExecute', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_SEND]: Object.freeze({ access: 'capability', capability: 'taskExecute', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_STOP]: Object.freeze({ access: 'capability', capability: 'taskExecute', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_DISPATCHES]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_READ]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.WORKER_WAIT]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_CREATE]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'session',
    compositeId: RPC_METHOD.AGENT_CREATE,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_CREATE]
  }),
  [RPC_METHOD.AGENT_QUEUE]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_SEND_TURN]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_APPROVE]: Object.freeze({ access: 'capability', capability: 'approvalStandard', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_SET_CONFIG]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'session',
    compositeId: RPC_METHOD.AGENT_SET_CONFIG,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.AGENT_SET_CONFIG]
  }),
  [RPC_METHOD.AGENT_HIBERNATE]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_LIST_EXTERNAL]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_IMPORT_EXTERNAL]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_WAIT_TURN]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_READ_SUMMARY]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_SUBSCRIBE]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_HISTORY]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_UNSUBSCRIBE]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'session' }),
  [RPC_METHOD.AGENT_HOOK]: Object.freeze({ access: 'local_only', isWrite: true, resourceKind: 'system' }),
  [RPC_METHOD.TASK_LIST]: Object.freeze({ access: 'capability', capability: 'taskRead', isWrite: false, resourceKind: 'task' }),
  [RPC_METHOD.RESOURCE_READ]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'workspace' }),
  [RPC_METHOD.TASK_CHANGE]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'task',
    compositeId: RPC_METHOD.TASK_CHANGE,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.TASK_CHANGE]
  }),
  [RPC_METHOD.TASK_SYNC_LOG]: Object.freeze({ access: 'capability', capability: 'taskRead', isWrite: false, resourceKind: 'task' }),
  [RPC_METHOD.TASK_UNMERGE_PREVIEW]: Object.freeze({ access: 'capability', capability: 'taskRead', isWrite: false, resourceKind: 'task' }),
  [RPC_METHOD.TASK_UNMERGE]: Object.freeze({ access: 'capability', capability: 'taskWrite', isWrite: true, resourceKind: 'task' }),
  [RPC_METHOD.BOT_LIST]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'bot' }),
  [RPC_METHOD.BOT_CREATE_SESSION]: Object.freeze({ access: 'capability', capability: 'agentChat', isWrite: true, resourceKind: 'bot' }),
  [RPC_METHOD.BOT_CREATE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'bot' }),
  [RPC_METHOD.BOT_UPDATE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'bot' }),
  [RPC_METHOD.BOT_REMOVE]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'bot' }),
  [RPC_METHOD.MEMORY]: Object.freeze({
    access: 'composite',
    isWrite: true,
    resourceKind: 'memory',
    compositeId: RPC_METHOD.MEMORY,
    subActions: COMPOSITE_SUB_ACTION_RULES[RPC_METHOD.MEMORY]
  }),
  [RPC_METHOD.BOT_GET_MEMORY]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'memory' }),
  [RPC_METHOD.BOT_SET_MEMORY]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'memory' }),
  [RPC_METHOD.EVOLUTION_STATUS]: Object.freeze({ access: 'capability', capability: 'workspaceRead', isWrite: false, resourceKind: 'bot' }),
  [RPC_METHOD.EVOLUTION_DISMISS]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'bot' }),
  [RPC_METHOD.EVOLUTION_RUN]: Object.freeze({ access: 'capability', capability: 'adminSettings', isWrite: true, resourceKind: 'bot' })
})

export const RPC_POLICIES: Readonly<Record<RpcMethod, RequestPolicy>> = Object.freeze(
  Object.fromEntries(Object.values(RPC_METHOD).map(method => {
    const authzRule = RPC_AUTHZ_RULES[method]
    return [method, Object.freeze({
      route: 'daemon',
      permission: /^(daemon|hub|lan|node|diagnostics|memory)\./.test(method) || method === 'workspace.directories' || method === 'agent.hook' ? 'local' : 'authenticated',
      readonly: reads.has(method),
      timeoutMs: rpcTimeoutMs(method),
      authzRule,
      ...(isCompositeRpcMethod(method)
        ? { subActionResolver: (params?: Readonly<Record<string, unknown>> | null) => resolveCompositeSubAction(method, params) }
        : {})
    })]
  })) as Record<RpcMethod, RequestPolicy>
)

export interface RpcPolicyCompletenessResult {
  readonly ok: boolean
  readonly missing: readonly string[]
  readonly extra: readonly string[]
  readonly invalid: readonly string[]
  readonly missingNonRpc: readonly string[]
  readonly extraNonRpc: readonly string[]
  readonly missingComposite: readonly string[]
  readonly invalidComposite: readonly string[]
}

export interface RpcPolicyCompletenessOptions {
  readonly nonRpcActions?: readonly string[]
  readonly nonRpcRules?: Readonly<Record<string, AuthzActionRule | undefined>>
  readonly compositeMethods?: readonly string[]
}

export function validateRpcPolicyCompleteness(
  methods: readonly string[],
  policies: Readonly<Record<string, RequestPolicy | undefined>>,
  options?: RpcPolicyCompletenessOptions
): RpcPolicyCompletenessResult {
  const methodSet = new Set(methods)
  const missing: string[] = []
  const invalid: string[] = []

  for (const method of methodSet) {
    if (!Object.hasOwn(policies, method)) {
      missing.push(method)
      continue
    }
    const policy = policies[method]
    if (
      !policy ||
      typeof policy.readonly !== 'boolean' ||
      typeof policy.timeoutMs !== 'number' ||
      !Number.isFinite(policy.timeoutMs) ||
      policy.timeoutMs <= 0 ||
      (policy.permission !== 'local' && policy.permission !== 'authenticated') ||
      policy.route !== 'daemon' ||
      !isValidAuthzActionRule(policy.authzRule)
    ) {
      invalid.push(method)
    }
  }

  const extra = Object.keys(policies).filter(key => !methodSet.has(key))

  // Composite RPC completeness check
  const compositeMethods = options?.compositeMethods ?? COMPOSITE_RPC_METHODS
  const missingComposite: string[] = []
  const invalidComposite: string[] = []
  for (const method of compositeMethods) {
    if (!Object.hasOwn(policies, method)) {
      missingComposite.push(method)
      continue
    }
    const policy = policies[method]
    if (
      !policy ||
      policy.authzRule?.access !== 'composite' ||
      policy.authzRule.compositeId !== method ||
      typeof policy.subActionResolver !== 'function' ||
      !policy.authzRule.subActions ||
      Object.keys(policy.authzRule.subActions).length === 0 ||
      !Object.values(policy.authzRule.subActions).every(sub => isValidAuthzActionRule(sub))
    ) {
      invalidComposite.push(method)
    }
  }

  // Non-RPC action completeness check
  const nonRpcActions = options?.nonRpcActions ?? Object.values(NON_RPC_AUTHZ_ACTIONS)
  const nonRpcRules: Readonly<Record<string, AuthzActionRule | undefined>> =
    options?.nonRpcRules ?? NON_RPC_AUTHZ_RULES
  const nonRpcSet = new Set(nonRpcActions)
  const missingNonRpc: string[] = []
  for (const action of nonRpcSet) {
    if (!Object.hasOwn(nonRpcRules, action) || !isValidAuthzActionRule(nonRpcRules[action])) {
      missingNonRpc.push(action)
    }
  }
  const extraNonRpc = Object.keys(nonRpcRules).filter(key => !nonRpcSet.has(key))

  return {
    ok:
      missing.length === 0 &&
      extra.length === 0 &&
      invalid.length === 0 &&
      missingNonRpc.length === 0 &&
      extraNonRpc.length === 0 &&
      missingComposite.length === 0 &&
      invalidComposite.length === 0,
    missing,
    extra,
    invalid,
    missingNonRpc,
    extraNonRpc,
    missingComposite,
    invalidComposite
  }
}
