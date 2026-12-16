import { z } from 'zod'
import type { HarborError, TraceContext } from '../../primitives/index.js'

export const PROTOCOL_VERSION = 1 as const

export const CLIENT_CAPABILITIES = [
  'binary-frames',
  'agent-events-v1',
  'fenced-write'
] as const

export type ClientCapability = (typeof CLIENT_CAPABILITIES)[number]

export const HelloParamsSchema = z.object({
  protocolVersion: z.number().int().positive(),
  token: z.string().min(1),
  clientKind: z.enum(['cli', 'frontend', 'hook', 'remote']),
  capabilities: z.array(z.string()).default([])
})

export type HelloParams = z.infer<typeof HelloParamsSchema>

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
  DAEMON_SHUTDOWN: 'daemon.shutdown',
  WORKSPACE_DIRECTORIES: 'workspace.directories',
  WORKSPACE_LIST: 'workspace.list',
  WORKSPACE_REGISTER: 'workspace.register',
  WORKSPACE_CREATE: 'workspace.create',
  WORKSPACE_REMOVE: 'workspace.remove',
  WORKSPACE_DIFF: 'workspace.diff',
  SESSION_LIST: 'session.list',
  SESSION_GET: 'session.get',
  SESSION_CAPABILITIES: 'session.capabilities',
  SESSION_RENAME: 'session.rename',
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
  WORKER_SET_KEEP_ALIVE: 'worker.setKeepAlive',
  WORKER_RESOLVE: 'worker.resolve',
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
  SESSION_REQUEST: 'session.request',
  SESSION_RESPOND: 'session.respond',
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
  TASK_CONTEXT: 'task.context',
  TASK_LIST: 'task.list',
  TASK_MATERIAL: 'task.material',
  RESOURCE_READ: 'resource.read',
  TASK_ASSET: 'task.asset',
  TASK_CHANGE: 'task.change',
  BOT_LIST: 'bot.list',
  BOT_CREATE_SESSION: 'bot.createSession',
  BOT_CREATE: 'bot.create',
  BOT_UPDATE: 'bot.update',
  BOT_REMOVE: 'bot.remove',
  MEMORY: 'memory.manage',
  BOT_GET_MEMORY: 'bot.getMemory',
  BOT_SET_MEMORY: 'bot.setMemory'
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

export interface DaemonPidMetadata {
  readonly pid: number
  readonly bootId: string
  readonly protocolVersion: number
  readonly socketPath: string
  readonly wsUrl: string
  readonly startedAtMs: number
}
