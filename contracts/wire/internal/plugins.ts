import { z } from 'zod'

// Preserve historical V1 status rows. Only task and bot can be toggled.
export const pluginIds = ['task', 'bot', 'chat', 'codex', 'claude', 'antigravity', 'acp'] as const
// Legacy restart/rollback still parse so the host can return a compatible rejection.
export const WorkbenchReleaseRequest = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), businessVersion: z.literal(1).optional() }).strict(),
  z.object({ action: z.literal('restart'), id: z.enum(pluginIds), revision: z.string().uuid() }).strict(),
  z.object({ action: z.literal('rollback'), id: z.enum(pluginIds), revision: z.string().uuid() }).strict(),
  z.object({ action: z.literal('setEnabled'), id: z.enum(['bot', 'task']), businessVersion: z.literal(1),
    enabled: z.boolean(), revision: z.union([z.literal('builtin'), z.string().uuid()]), generation: z.string().uuid() }).strict()
])
export type PluginId = typeof pluginIds[number]
export const pluginProtocol = (id: PluginId) => id === 'task' ? 3 : 1
export const PluginManifest = z.object({
  id: z.enum(pluginIds),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/).max(64),
  sdk: z.literal(1),
  protocol: z.union([z.literal(1), z.literal(3)]),
  frontend: z.object({ js: z.string().min(1), css: z.string() }).strict().optional(),
  backend: z.string().min(1).optional()
}).strict()
  .refine(m => m.protocol === pluginProtocol(m.id), 'Incompatible plugin protocol')
  .refine(m => !!(m.frontend || m.backend) &&
  (!m.frontend || ['task', 'chat', 'bot'].includes(m.id)) &&
  (!m.backend || m.id !== 'chat'))
export type PluginBundle = z.infer<typeof PluginManifest>
export interface PluginStatus {
  /** Negotiated status metadata only. It does not grant management rights. */
  business?: { version: 1; generation: string; enabled: boolean; execution: 1 | null }
  id: PluginId
  frontend?: { version: string; hash: string; integrity: string; cssIntegrity?: string; generation: string }
  backend?: { version: string; hash: string }
  revision: string
  rollback: boolean
}
