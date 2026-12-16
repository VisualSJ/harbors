import { z } from 'zod'
import { TaskCommandSchema, TaskStatusSchema, TaskPhaseSchema, TaskAttentionSchema } from './tasks.js'

export const NodeGrant = z.enum(['none', 'read', 'write'])
export type NodeGrant = z.infer<typeof NodeGrant>
const id = z.string().min(1).max(256)
export const NodeOperation = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('workbench'),
      channel: id.optional(),
      viaPhone: z.literal(true).optional(),
      method: z.enum([
        'device.rename',
        'workspace.directories',
        'workspace.list',
        'workspace.register',
        'workspace.create',
        'workspace.diff',
        'workspace.remove',
        'bot.update',
        'bot.remove',
        'bot.getMemory',
        'bot.setMemory',
        'session.delete',
        'memory.manage',
        'settings.read',
        'settings.save',
        'attachment.upload',
        'attachment.read',
        'bot.list',
        'bot.create',
        'bot.createSession',
        'agent.catalog',
        'agent.models',
        'agent.create',
        'agent.listExternal',
        'agent.importExternal',
        'agent.history',
        'agent.subscribe',
        'agent.unsubscribe',
        'agent.queue',
        'agent.sendTurn',
        'agent.approve',
        'session.respond',
        'agent.setConfig',
        'agent.hibernate',
        'agent.readSummary',
        'session.list',
        'session.get',
        'session.stop',
        'session.archive',
        'session.restore',
        'session.rename',
        'terminal.create',
        'terminal.attach',
        'terminal.detach',
        'terminal.resize',
        'terminal.control',
        'pty.write',
        'pty.flow',
        'pty.fencedWrite',
        'task.list',
        'task.change',
        'task.context',
        'task.material',
        'resource.read',
        'task.asset',
        'worker.dispatches',
        'worker.read',
        'worker.resolve',
        'worker.setKeepAlive'
      ]),
      params: z.record(z.string(), z.unknown()).optional()
    })
    .strict(),
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('progress'), sessionId: id }).strict(),
  z.object({ op: z.literal('send'), sessionId: id, text: z.string().trim().min(1).max(16000) }).strict(),
  z
    .object({
      op: z.literal('task'),
      command: TaskCommandSchema.pick({
        id: true,
        version: true,
        note: true
      })
        .extend({
          action: z.enum(['create', 'edit', 'start', 'cancel', 'archive', 'restore', 'comment']),
          fields: z
            .object({
              title: z.string().trim().min(1).max(160),
              description: z.string().max(16000).optional(),
              bot: z.string().max(256).optional(),
              project: id.optional()
            })
            .strict()
            .optional()
        })
        .strict()
    })
    .strict()
])
export type NodeOperation = z.infer<typeof NodeOperation>
export const NodeSnapshot = z.object({
  workspaces: z.array(z.object({ workspaceId: id, name: z.string() })).optional(),
  tasks: z.array(
    z.object({
      id: z.number().int().positive(),
      title: z.string(),
      status: TaskStatusSchema,
      phase: TaskPhaseSchema.optional(),
      attention: TaskAttentionSchema.optional(),
      version: z.number(),
      archived: z.boolean(),
      bot: z.string(),
      description: z.string(),
      stage: z.string().optional(),
      project: z.string().optional()
    })
  ),
  bots: z.array(z.object({ botId: id, name: id })),
  sessions: z.array(
    z.object({
      sessionId: id,
      botId: id,
      worker: z.boolean(),
      workspaceId: id.optional(),
      title: z.string(),
      status: id,
      writable: z.boolean()
    })
  )
})
export type NodeSnapshot = z.infer<typeof NodeSnapshot>
export const NodeProgress = z.object({
  prompt: z.string(),
  reply: z.string(),
  tools: z.number(),
  status: id
})
export type NodeProgress = z.infer<typeof NodeProgress>
export interface NodeAddress {
  nodeId: string
  host: string
  port: number
}
export interface NodeStatus {
  defaultHost?: string
  name?: string
  pairingVersion: 2
  enabled: boolean
  discovery: boolean
  nodeId: string
  port: number
  hosts: string[]
  nearby: NodeAddress[]
  peers: {
    nodeId: string
    online: boolean
    name?: string
    alias?: string
    paused?: boolean
    allowWorkbench?: boolean
    workbench?: boolean
    supportsControl: boolean
    address?: string
  }[]
}

// Local IDs stay unchanged. Host-qualified keys exist only on the requesting workbench.
export function hostKey(host: string, id: string) {
  return host && id ? '@' + host + '/' + id : id
}

export function resourceHost(id?: string | null) {
  return id && /^@[a-f0-9]{64}\//.test(id) ? id.slice(1, 65) : ''
}

export function onHostId(host: string, id: string) {
  if (!id) return id
  if (resourceHost(id) !== host) throw Error('资源不属于目标主机')
  return host ? id.slice(66) : id
}
