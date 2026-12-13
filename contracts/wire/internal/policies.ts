import { z } from 'zod'
import type { WorkspaceDiffFile } from '../../events/index.js'
import type { DiagnosticsSnapshot } from './diagnostics.js'
import { RPC_METHOD, type RpcMethod } from './rpc-schema.js'

const id = z.string().trim().min(1).max(1024)
const approval = z.object({
  sessionId: id, requestId: id, decision: z.enum(['allow', 'deny']), reason: z.string().optional()
})
const schemas = {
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
  'hello', 'daemon.status', 'diagnostics.read', 'lan.status', 'workspace.directories', 'workspace.list', 'workspace.diff',
  'session.list', 'session.get', 'session.capabilities', 'agent.catalog', 'agent.listExternal',
  'agent.readSummary', 'agent.waitTurn', 'agent.history', 'agent.subscribe', 'agent.unsubscribe',
  'bot.list', 'bot.getMemory'
])
const longer = new Set<RpcMethod>(['agent.sendTurn', 'agent.create', 'workspace.create', 'bot.create', 'bot.createSession'])
export const RPC_POLICIES: Readonly<Record<RpcMethod, RequestPolicy>> = Object.freeze(
  Object.fromEntries(Object.values(RPC_METHOD).map(method => [method, Object.freeze({
    route: 'daemon',
    permission: /^(daemon|lan|diagnostics)\./.test(method) || method === 'workspace.directories' || method === 'agent.hook' ? 'local' : 'authenticated',
    readonly: reads.has(method),
    timeoutMs: method === 'agent.waitTurn' ? 185000 : longer.has(method) ? 60000 : 15000
  })])) as Record<RpcMethod, RequestPolicy>
)
