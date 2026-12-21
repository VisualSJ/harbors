import { z } from 'zod'
import { COMPAT_PROTOCOL_VERSION } from '../../compat/index.js'
import type { AutostartState } from '../../events/index.js'
import type { HarborError, TraceContext } from '../../primitives/index.js'

/** Single source of truth: re-exported from `contracts/compat/`. */
export const PROTOCOL_VERSION = COMPAT_PROTOCOL_VERSION

export const WORKBENCH_MANAGEMENT = 'workbench-management-v1'

/** Optional V1 operations require agreement on each independent connection. */
export function needsWorkbenchManagement(method: string, params: unknown): boolean {
  if (method === 'node.call') {
    const input = (params as { input?: { op?: string; method?: string; params?: unknown } })?.input
    if (input?.op !== 'workbench') return false
    method = input.method ?? ''
    params = input.params
  }
  return method === 'daemon.plugins' ||
    (method === 'hub.manage' && (params as { action?: string })?.action === 'confirmDeviceTrust')
}

export const CLIENT_CAPABILITIES = [
  WORKBENCH_MANAGEMENT,
  'binary-frames',
  'agent-events-v1',
  'fenced-write'
] as const

export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number]

export const SERVER_CAPABILITIES = [
  WORKBENCH_MANAGEMENT,
  'binary-frames',
  'agent-events-v1',
  'fenced-write',
  'chat-attachments'
] as const

export type ServerCapability = (typeof SERVER_CAPABILITIES)[number]

export const NODE_CAPABILITIES = [
  WORKBENCH_MANAGEMENT,
  'workbench',
  'terminal-control',
  'chat-attachments',
  'task-sync'
] as const

export type NodeCapability = (typeof NODE_CAPABILITIES)[number]

export const HUB_CAPABILITIES = [
  'e2ee-relay',
  'directory-query',
  'policy-sync'
] as const

export type HubCapability = (typeof HUB_CAPABILITIES)[number]

export const HelloParamsSchema = z.object({
  compatTag: z.string().min(1).max(64).optional(),
  protocolVersion: z.number().int().positive().safe(),
  token: z.string().min(1),
  clientKind: z.enum(['cli', 'frontend', 'hook', 'remote']),
  capabilities: z.array(z.string()).default([]),
  buildId: z.string().min(1).max(128).optional(),
  managedSessionId: z.string().trim().min(1).max(256).optional(),
  managedAgent: z.boolean().optional()
})

export type HelloParams = z.infer<typeof HelloParamsSchema>

/**
 * Explicit schema for `hello` RPC response.
 * Intentionally non-strict so additive fields within the same generation
 * remain readable by older clients.
 */
export const HelloResultSchema = z.object({
  compatTag: z.string().min(1).max(64).optional(),
  protocolVersion: z.number().int().positive().safe(),
  wireVersion: z.number().int().positive().safe().optional(),
  capabilities: z.array(z.string()).default([]),
  authenticated: z.literal(true),
  clientKind: z.enum(['cli', 'frontend', 'hook', 'remote']),
  maxFrameBytes: z.number().int().positive().safe().optional(),
  buildId: z.string().min(1).max(128).optional(),
  buildIdMismatch: z.boolean().optional(),
  bootId: z.string().min(1).max(128).optional(),
  chatAttachments: z.boolean().optional(),
  canManageLan: z.boolean().optional()
})

export type HelloResult = z.infer<typeof HelloResultSchema>

const TraceSchema = z.object({
  traceId: z.string().uuid(), spanId: z.string().uuid(), parentSpanId: z.string().uuid().optional()
})

export const RpcRequestSchema = z.object({
  id: z.string().min(1),
  method: z.string().min(1),
  params: z.unknown().optional(),
  trace: TraceSchema.optional()
})

export type RpcRequest = z.infer<typeof RpcRequestSchema>

export interface RpcResponse<T = unknown> {
  readonly id: string
  readonly trace?: TraceContext
  readonly result?: T
  readonly error?: HarborError
}

export const RPC_METHOD = {
  HELLO: 'hello',
  SETTINGS_READ: 'settings.read',
  SETTINGS_SAVE: 'settings.save',
  DIAGNOSTICS_READ: 'diagnostics.read',
  HUB_STATUS: 'hub.status',
  HUB_MANAGE: 'hub.manage',
  NODE_STATUS: 'node.status', NODE_MANAGE: 'node.manage', NODE_CALL: 'node.call',
  LAN_STATUS: 'lan.status',
  LAN_ENABLE: 'lan.enable',
  LAN_DISABLE: 'lan.disable',
  LAN_DECIDE: 'lan.decide',
  LAN_MULTI_HOST: 'lan.multiHost',
  LAN_REVOKE: 'lan.revoke',
  TERMINAL_CONTROL: 'terminal.control',
  DAEMON_PLUGINS: 'daemon.plugins',
  DAEMON_STATUS: 'daemon.status',
  DAEMON_AUTOSTART: 'daemon.autostart',
  DAEMON_SHUTDOWN: 'daemon.shutdown',
  WORKSPACE_DIRECTORIES: 'workspace.directories',
  WORKSPACE_FILES: 'workspace.files',
  WORKSPACE_LIST: 'workspace.list',
  WORKSPACE_REGISTER: 'workspace.register',
  WORKSPACE_CREATE: 'workspace.create',
  WORKSPACE_UPDATE: 'workspace.update',
  WORKSPACE_REMOVE: 'workspace.remove',
  SESSION_LIST: 'session.list',
  SESSION_GET: 'session.get',
  SESSION_CAPABILITIES: 'session.capabilities',
  SESSION_RENAME: 'session.rename',
  SESSION_PROMOTE_SIDE_CHAT: 'session.promoteSideChat',
  SESSION_ARCHIVE: 'session.archive',
  SESSION_RESTORE: 'session.restore',
  SESSION_DELETE: 'session.delete',
  SESSION_STOP: 'session.stop',
  TERMINAL_CREATE: 'terminal.create',
  TERMINAL_ATTACH: 'terminal.attach',
  TERMINAL_DETACH: 'terminal.detach',
  TERMINAL_RESIZE: 'terminal.resize',
  TERMINAL_KILL: 'terminal.kill',
  AGENT_CATALOG: 'agent.catalog',
  AGENT_PLUGINS: 'agent.plugins',
  AGENT_COMMANDS: 'agent.commands',
  AGENT_QUOTA: 'agent.quota',
  WORKER_SET_KEEP_ALIVE: 'worker.setKeepAlive',
  WORKER_RESOLVE: 'worker.resolve',
  WORKER_BOTS: 'worker.bots',
  WORKER_LIST: 'worker.list',
  WORKER_GET: 'worker.get',
  WORKER_START: 'worker.start',
  WORKER_SEND: 'worker.send',
  WORKER_STOP: 'worker.stop',
  WORKER_DISPATCHES: 'worker.dispatches',
  WORKER_READ: 'worker.read',
  WORKER_WAIT: 'worker.wait',
  AGENT_CREATE: 'agent.create',
  AGENT_QUEUE: 'agent.queue',
  AGENT_SEND_TURN: 'agent.sendTurn',
  AGENT_APPROVE: 'agent.approve',
  AGENT_SET_CONFIG: 'agent.setConfig',
  AGENT_HIBERNATE: 'agent.hibernate',
  AGENT_LIST_EXTERNAL: 'agent.listExternal',
  AGENT_IMPORT_EXTERNAL: 'agent.importExternal',
  AGENT_WAIT_TURN: 'agent.waitTurn',
  AGENT_READ_SUMMARY: 'agent.readSummary',
  AGENT_SUBSCRIBE: 'agent.subscribe',
  AGENT_HISTORY: 'agent.history',
  AGENT_UNSUBSCRIBE: 'agent.unsubscribe',
  AGENT_HOOK: 'agent.hook',
  TASK_LIST: 'task.list',
  RESOURCE_READ: 'resource.read',
  TASK_CHANGE: 'task.change',
  TASK_SYNC_LOG: 'task.syncLog',
  TASK_UNMERGE_PREVIEW: 'task.unmergePreview',
  TASK_UNMERGE: 'task.unmerge',
  BOT_LIST: 'bot.list',
  BOT_CREATE_SESSION: 'bot.createSession',
  BOT_CREATE: 'bot.create',
  BOT_UPDATE: 'bot.update',
  BOT_REMOVE: 'bot.remove',
  MEMORY: 'memory.manage',
  BOT_GET_MEMORY: 'bot.getMemory',
  BOT_SET_MEMORY: 'bot.setMemory',
  EVOLUTION_STATUS: 'evolution.status',
  EVOLUTION_DISMISS: 'evolution.dismiss',
  EVOLUTION_RUN: 'evolution.run'
} as const

export type RpcMethod = (typeof RPC_METHOD)[keyof typeof RPC_METHOD]

export const BotSetMemoryParamsSchema = z.object({
  botId: z.string().trim().min(1),
  soulMarkdown: z.string().optional(),
  memoryMarkdown: z.string().optional(),
  expectedSoulHash: z.string().trim().min(1).optional(),
  expectedMemoryHash: z.string().trim().min(1).optional()
})

export type BotSetMemoryParams = z.infer<typeof BotSetMemoryParamsSchema>

export const DaemonAutostartParamsSchema = z
  .object({
    action: z.enum(['status', 'enable', 'disable'])
  })
  .strict()
export type DaemonAutostartParams = z.infer<typeof DaemonAutostartParamsSchema>

export interface DaemonAutostartResult {
  readonly supported: boolean
  readonly enabled: boolean
  readonly state?: AutostartState
  readonly lastError?: string
  readonly platform: string
  readonly servicePath?: string
  readonly reason?: string
}

export interface DaemonPidMetadata {
  readonly pid: number
  readonly bootId: string
  readonly protocolVersion: number
  readonly socketPath: string
  readonly wsUrl: string
  readonly startedAtMs: number
}
