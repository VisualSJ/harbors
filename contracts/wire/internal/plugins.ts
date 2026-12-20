import { z } from 'zod'

// SDK 1 has a fixed set of host slots. Bundles cannot add RPC methods.
export const pluginIds = ['task', 'bot', 'chat', 'codex', 'claude', 'antigravity', 'acp'] as const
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
  /** Local status opt-in only. Never a grant to bundle code. */
  business?: { version: 1; generation: string; enabled: boolean; execution: 1 | null }
  id: PluginId
  frontend?: { version: string; hash: string; integrity: string; cssIntegrity?: string; generation: string }
  backend?: { version: string; hash: string }
  revision: string
  rollback: boolean
}
