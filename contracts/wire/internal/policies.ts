import { z } from 'zod'
import type { AgentQuotaSnapshot, DefaultsRow } from '../../events/index.js'
import type { DiagnosticsSnapshot } from './diagnostics.js'
import { AgentPluginsParamsSchema, type AgentPluginsResult } from './agent-plugins.js'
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
    values: z.object({
      agent: token.optional(), modelAgent: token.optional(), model: token.optional(),
      effort: z.string().regex(/^[a-z_]{1,32}$/).optional(),
      safetyMode: z.enum(['plan', 'default', 'accept-edits', 'auto', 'bypass']).optional()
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
}
const reads = new Set<RpcMethod>([
  'worker.bots','worker.list','worker.get','worker.dispatches',
  'resource.read', 'settings.read', 'hello', 'daemon.status', 'diagnostics.read', 'hub.status', 'lan.status', 'node.status', 'workspace.directories', 'workspace.files', 'workspace.list',
  'session.list', 'session.get', 'session.capabilities', 'agent.catalog', 'agent.commands', 'agent.quota', 'agent.listExternal',
  'agent.readSummary', 'agent.waitTurn', 'agent.history', 'agent.subscribe', 'agent.unsubscribe',
  'task.list', 'task.syncLog', 'task.unmergePreview', 'bot.list', 'bot.getMemory', 'evolution.status'
])
const longer = new Set<RpcMethod>(['worker.start','worker.send','agent.sendTurn', 'agent.create', 'workspace.create', 'bot.create', 'bot.createSession'])
export const RPC_POLICIES: Readonly<Record<RpcMethod, RequestPolicy>> = Object.freeze(
  Object.fromEntries(Object.values(RPC_METHOD).map(method => [method, Object.freeze({
    route: 'daemon',
    permission: /^(daemon|hub|lan|node|diagnostics|memory)\./.test(method) || method === 'workspace.directories' || method === 'agent.hook' ? 'local' : 'authenticated',
    readonly: reads.has(method),
    timeoutMs: method === 'agent.waitTurn' || method === 'worker.wait' || method === 'evolution.run' ? 185000 : longer.has(method) ? 60000 : 15000
  })])) as Record<RpcMethod, RequestPolicy>
)

export interface RpcPolicyCompletenessResult {
  readonly ok: boolean
  readonly missing: readonly string[]
  readonly extra: readonly string[]
  readonly invalid: readonly string[]
}

export function validateRpcPolicyCompleteness(
  methods: readonly string[],
  policies: Readonly<Record<string, RequestPolicy | undefined>>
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
      policy.route !== 'daemon'
    ) {
      invalid.push(method)
    }
  }

  const extra = Object.keys(policies).filter(key => !methodSet.has(key))

  return {
    ok: missing.length === 0 && extra.length === 0 && invalid.length === 0,
    missing,
    extra,
    invalid
  }
}
