import { z } from 'zod'
import { TaskCommandSchema } from './tasks.js'

export const NodeGrant = z.enum(['none', 'read', 'write'])
export type NodeGrant = z.infer<typeof NodeGrant>
const id = z.string().min(1).max(256)
export const NodeOperation = z.discriminatedUnion('op', [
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
              bot: z.string().max(256).optional()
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
  tasks: z.array(
    z.object({
      id: z.number().int().positive(),
      title: z.string(),
      status: id,
      phase: z.string().optional(),
      attention: z.string().optional(),
      version: z.number(),
      archived: z.boolean(),
      bot: z.string(),
      description: z.string(),
      stage: z.string().optional()
    })
  ),
  bots: z.array(z.object({ botId: id, name: id })),
  sessions: z.array(
    z.object({
      sessionId: id,
      botId: id,
      worker: z.boolean(),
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
  enabled: boolean
  discovery: boolean
  nodeId: string
  port: number
  hosts: string[]
  nearby: NodeAddress[]
  peers: {
    nodeId: string
    online: boolean
    grant: NodeGrant
    access: NodeGrant
    address?: string
  }[]
}
