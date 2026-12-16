import { z } from 'zod'
import type { DefaultsRow, WorkspaceDiffFile } from '../../events/index.js'
import type { DiagnosticsSnapshot } from './diagnostics.js'
import { RPC_METHOD, type RpcMethod } from './rpc-schema.js'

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
export const SessionRequestSchema = z.object({
  sessionId: id,
  kind: z.enum(['confirm', 'review']),
  text: z.string().trim().min(1).max(8000),
  choices: z.array(z.object({
    question: z.string().trim().min(1).max(200),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(6)
      .refine(items => new Set(items).size === items.length),
    reason: z.string().trim().min(1).max(500).optional()
  }).strict()).min(1).max(6).optional(),
  replace: id.optional()
}).strict().refine(p => p.kind === 'confirm' || !p.choices)
export const SessionResponseSchema = z.object({
  sessionId: id, requestId: id,
  action: z.enum(['confirm', 'discuss', 'accept', 'reject']),
  note: z.string().trim().max(4000).optional(),
  selections: z.array(z.union([z.number().int().min(0).max(5), z.string().trim().min(1).max(4000)])).max(6).optional()
}).strict()
const schemas = {
  'session.request': SessionRequestSchema,
  'session.respond': SessionResponseSchema,
  'resource.read': z.object({
    sessionId: id.optional(), turnId: id.optional(),
    taskId: z.number().int().positive().optional(), version: z.number().int().positive().optional(),
    path: z.string().min(1).max(4096), parent: z.string().min(1).max(4096).optional(),
    offset: z.number().int().min(0).max(128 * 1024 * 1024),
    revision: z.string().max(160).optional()
  }).strict().refine(p => p.taskId ? !p.sessionId && !p.turnId : !!p.sessionId && !!p.turnId && !p.version),
  'memory.manage': z.object({
    workspace: id.optional(), bot: id.optional(), name: z.string().min(1).max(100).optional(),
    sessionId: id.optional(), revision: id.optional(),
    action: z.enum(['read','save','delete','enable','disable','associate','lock','unlock','restore',
      'search','update','feedback','forget']),
    text: z.string().max(131072).optional(), version: z.string().length(64).optional(),
    associate: id.optional()
  }).strict().refine(p => p.sessionId
    ? !p.workspace && !p.bot && ['search','save','update','feedback','forget'].includes(p.action)
    : !['update','feedback','forget'].includes(p.action) &&
    (!['lock','unlock','restore'].includes(p.action) || !!p.workspace) &&
    !!p.workspace !== !!p.bot &&
    (p.action !== 'save' || p.text !== undefined) &&
    (p.action !== 'associate' || (!!p.associate && !!p.workspace))),
  'settings.read': z.object({}).strict(),
  'settings.save': z.object({
    scope: z.enum(['global', 'workspace', 'bot', 'worker']), id: z.string().max(256),
    version: z.number().int().nonnegative().safe(),
    values: z.object({
      targetBranch: z.string().trim().min(1).max(240).regex(/^(?![-/])[^\s~^:?*\[\\]+$/).optional(),
      agent: token.optional(), modelAgent: token.optional(), model: token.optional(),
      effort: z.string().regex(/^[a-z_]{1,32}$/).optional()
    }).strict()
  }).strict(),
  'workspace.directories': z.object({
    path: z.string().min(1).max(4096).optional(),
    offset: z.number().int().nonnegative().safe().optional()
  }).strict(),
  'agent.approve': approval,
  'workspace.diff': z.object({ workspaceId: id }),
  'diagnostics.read': z.object({
    after: z.number().int().nonnegative().safe().optional(),
    limit: z.number().int().positive().max(500).optional()
  }).strict()
}

export interface RequestResults {
  'session.request': { requestId: string }
  'session.respond': { ok: boolean }
  'memory.manage': {
    path: string; files: string[]; matches: string[]; name: string; text: string
    version: string; enabled: boolean; status: string
    locked?: boolean; history?: string[]; removed?: string[]; source?: string
    results?: { name:string; text:string; version:string; status:string; locked?:boolean }[]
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
  'workspace.diff': readonly WorkspaceDiffFile[]
  'diagnostics.read': DiagnosticsSnapshot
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
  'worker.list','worker.get','worker.dispatches',
  'resource.read', 'settings.read', 'hello', 'daemon.status', 'diagnostics.read', 'lan.status', 'node.status', 'workspace.directories', 'workspace.list', 'workspace.diff',
  'session.list', 'session.get', 'session.capabilities', 'agent.catalog', 'agent.listExternal',
  'agent.readSummary', 'agent.waitTurn', 'agent.history', 'agent.subscribe', 'agent.unsubscribe',
  'task.list', 'task.material', 'task.asset', 'bot.list', 'bot.getMemory'
])
const longer = new Set<RpcMethod>(['session.respond','worker.start','worker.send','agent.sendTurn', 'agent.create', 'workspace.create', 'bot.create', 'bot.createSession'])
export const RPC_POLICIES: Readonly<Record<RpcMethod, RequestPolicy>> = Object.freeze(
  Object.fromEntries(Object.values(RPC_METHOD).map(method => [method, Object.freeze({
    route: 'daemon',
    permission: /^(daemon|lan|node|diagnostics|memory)\./.test(method) || method === 'workspace.directories' || method === 'agent.hook' || method === 'session.request' ? 'local' : 'authenticated',
    readonly: reads.has(method),
    timeoutMs: method === 'agent.waitTurn' || method==='worker.wait' ? 185000 : longer.has(method) ? 60000 : 15000
  })])) as Record<RpcMethod, RequestPolicy>
)
