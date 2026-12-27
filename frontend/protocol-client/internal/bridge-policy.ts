import { WorkbenchModuleStatus, WorkbenchAdapterList, resourceHost, type RpcMethod } from '@harbor/contracts'

// Deliberately independent of registration. New methods need a bridge review.
const local = new Set<string>([
  'settings.read',
  'diagnostics.read',
  'hub.status',
  'node.status',
  'daemon.status',
  'workspace.directories',
  'workspace.files',
  'workspace.list',
  'workspace.register',
  'workspace.create',
  'workspace.update',
  'workspace.remove',
  'session.list',
  'session.get',
  'session.capabilities',
  'session.rename',
  'session.promoteSideChat',
  'session.archive',
  'session.restore',
  'session.delete',
  'session.stop',
  'session.history',
  'terminal.create',
  'terminal.attach',
  'terminal.detach',
  'terminal.control',
  'terminal.resize',
  'terminal.kill',
  'agent.catalog',
  'agent.commands',
  'agent.usage',
  'agent.quota',
  'agent.create',
  'agent.queue',
  'agent.sendTurn',
  'agent.hibernate',
  'agent.listExternal',
  'agent.importExternal',
  'agent.waitTurn',
  'agent.readSummary',
  'agent.subscribe',
  'agent.history',
  'agent.unsubscribe',
  'task.list',
  'task.change',
  'task.syncLog',
  'resource.read',
  'bot.list',
  'bot.createSession',
  'bot.create',
  'bot.remove',
  'memory.manage',
  'bot.getMemory',
  'bot.setMemory',
  'evolution.status',
  'evolution.dismiss',
  'evolution.run',
  'worker.list',
  'worker.get',
  'worker.dispatches',
  'worker.read',
  'worker.wait',
  'worker.stop',
  'worker.setKeepAlive'
] satisfies RpcMethod[])

function inspectParams(value: unknown, depth = 0): 'allow' | 'confirm' | 'deny' {
  if (depth > 24) return 'deny'
  if (typeof value === 'string') return resourceHost(value.trim()) ? 'deny' : 'allow'
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return 'allow'
  let sensitive = false
  for (const [key, child] of Object.entries(value)) {
    if (
      /^(?:target(?:Host|Node)?(?:Id)?|host(?:Id)?|nodeId|peer(?:Node)?Id|proxy|route|method|__proto__)$/i.test(
        key
      )
    )
      return 'deny'
    if (
      /^(?:defaultSafetyMode|safetyMode|nativeLaunchMode|permissions|approvalPolicy|sandboxMode)$/i.test(key)
    )
      sensitive = true
    if (key === 'content' && typeof child === 'string') continue
    const nested = inspectParams(child, depth + 1)
    if (nested === 'deny') return 'deny'
    if (nested === 'confirm') sensitive = true
  }
  return sensitive ? 'confirm' : 'allow'
}

export function bridgePolicy(method: unknown, params: unknown): 'allow' | 'confirm' | 'deny' {
  if (typeof method !== 'string') return 'deny'
  const decision = inspectParams(params)
  if (decision === 'deny') return 'deny'
  if (method === 'daemon.plugins') return WorkbenchModuleStatus.safeParse(params).success ? 'allow' : 'deny'
  if (method === 'agent.plugins') return WorkbenchAdapterList.safeParse(params).success ? 'allow' : 'deny'
  if (method === 'hub.manage') {
    const p = params as Record<string, unknown>
    return p?.action === 'setDirect' && p.enabled === false && Object.keys(p).length === 2 ? 'allow' : 'deny'
  }
  if (['agent.approve', 'settings.save', 'agent.setConfig', 'bot.update'].includes(method)) return 'confirm'
  if (method === 'attachment.upload' || method === 'attachment.read' || local.has(method)) return decision
  return 'deny'
}
