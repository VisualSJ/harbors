import { validateRpcParams, TaskCommandSchema, type NodeOperation, matchesSelection, WorkbenchModuleStatus, WorkbenchAdapterList, resourceHost, type RpcMethod } from '@harbor/contracts'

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

// Only session-local choices with a known wire shape can skip parent review.
// Switching agents or leaving read-only mode can change execution rights.
function routineSessionChoice(params: unknown): boolean {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return false
  const { sessionId, configId, value, selection } = params as Record<string, unknown>
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof value !== 'string' || !value.trim() ||
      Object.keys(params).some(key => !['sessionId', 'configId', 'value', 'selection'].includes(key))) return false
  if (configId === 'mode') return value === 'plan' && (selection === undefined || selection === 'plan')
  if (configId !== 'model' && configId !== 'thought_level' && configId !== 'speed') return false
  if (selection === undefined) return true
  if (selection && typeof selection === 'object') {
    if (!('adapter' in selection) || typeof selection.adapter !== 'string' || !selection.adapter.trim() ||
        Object.keys(selection).some(key => !['type', 'adapter', 'value'].includes(key))) return false
    return matchesSelection(selection.adapter, configId, value, selection)
  }
  return matchesSelection('', configId, value, selection)
}

// Only the outer envelope may select a peer. Never accept a caller-supplied
// channel, management operation, or another route inside the operation.
const peerMethods = new Set<string>([
  'workspace.list', 'workspace.files', 'workspace.directories', 'workspace.register',
  'workspace.create', 'workspace.update', 'workspace.remove',
  'bot.list', 'bot.create', 'bot.createSession', 'bot.update', 'bot.remove', 'bot.getMemory', 'bot.setMemory',
  'memory.manage', 'evolution.status', 'evolution.dismiss', 'evolution.run',
  'session.list', 'session.get', 'session.rename', 'session.archive', 'session.restore',
  'session.stop', 'session.delete', 'session.promoteSideChat',
  'agent.catalog', 'agent.plugins', 'agent.quota', 'agent.usage', 'agent.commands',
  'agent.create', 'agent.sendTurn', 'agent.queue', 'agent.approve', 'agent.setConfig',
  'agent.subscribe', 'agent.unsubscribe', 'agent.history', 'agent.hibernate', 'agent.readSummary',
  'agent.listExternal', 'agent.importExternal', 'attachment.read', 'attachment.upload',
  'task.list', 'task.change', 'task.approval', 'task.syncLog', 'settings.read', 'settings.save', 'resource.read',
  'worker.list', 'worker.get', 'worker.stop', 'worker.read', 'worker.wait', 'worker.dispatches', 'worker.setKeepAlive',
  'terminal.create', 'terminal.attach', 'terminal.detach', 'terminal.control', 'terminal.resize'
] satisfies Extract<NodeOperation, { op: 'workbench' }>['method'][])

// A task stays on the current ledger. Only typed Bot/session references may
// carry a host, and a session snapshot must describe that same host.
function taskPolicy(value: unknown) {
  const parsed = TaskCommandSchema.safeParse(value)
  if (!parsed.success) return 'deny'
  const { sessionId, sessionSnapshot, fields, ...rest } = parsed.data
  const { assigneeBotId, sessionIds, sessionRefs, ...other } = fields ?? {}
  const valid = (id?: string | null, snapshot?: { hostId?: string }) => {
    const host = resourceHost(id)
    if (host && (id!.length <= 66 || resourceHost(id!.slice(66)))) return false
    if (!snapshot) return true
    const { hostId, ...metadata } = snapshot
    return (!hostId || hostId === host) && inspectParams(metadata) === 'allow'
  }
  if (!valid(sessionId, sessionSnapshot) || !valid(assigneeBotId) ||
      sessionIds?.some(id => !valid(id)) ||
      Object.entries(sessionRefs ?? {}).some(([id, snap]) => !sessionIds?.includes(id) || !valid(id, snap)))
    return 'deny'
  return inspectParams({ ...rest, fields: other })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array)
}

export function peerRequest(value: unknown, self: string) {
  if (!record(value) || Object.keys(value).length !== 2) return
  const { nodeId, input } = value
  if (typeof nodeId !== 'string' || !/^[a-f0-9]{64}$/.test(nodeId) || nodeId === self ||
      !record(input) || input.op !== 'workbench' || Object.keys(input).length !== 3 ||
      typeof input.method !== 'string' || !record(input.params)) return
  return { nodeId, method: input.method, params: input.params }
}

export function bridgePolicy(method: unknown, params: unknown, self = ''): 'allow' | 'confirm' | 'deny' {
  if (method === 'node.call') {
    const peer = peerRequest(params, self)
    if (!peer) return 'deny'
    if (['pty.write', 'pty.flow', 'pty.fencedWrite'].includes(peer.method))
      return inspectParams(peer.params) === 'allow' ? 'allow' : 'deny'
    if (!peerMethods.has(peer.method)) return 'deny'
    if (peer.method === 'settings.save') {
      const { scope, id } = peer.params
      if ((scope !== 'agent' && scope !== 'workspace' && scope !== 'bot') ||
          typeof id !== 'string' || !id.trim() || !validateRpcParams('settings.save', peer.params)) return 'deny'
    }
    return localPolicy(peer.method, peer.params)
  }
  if (method === 'task.change') return taskPolicy(params)
  return localPolicy(method, params)
}

function localPolicy(method: unknown, params: unknown): 'allow' | 'confirm' | 'deny' {
  if (typeof method !== 'string') return 'deny'
  const decision = inspectParams(params)
  if (decision === 'deny') return 'deny'
  if (method === 'daemon.plugins') return WorkbenchModuleStatus.safeParse(params).success ? 'allow' : 'deny'
  if (method === 'agent.plugins') return WorkbenchAdapterList.safeParse(params).success ? 'allow' : 'deny'
  if (method === 'hub.manage') {
    const p = params as Record<string, unknown>
    return p?.action === 'setDirect' && p.enabled === false && Object.keys(p).length === 2 ? 'allow' : 'deny'
  }
  if (method === 'task.approval') {
    const action = (params as { action?: unknown } | null)?.action
    return action === 'list' ? decision : action === 'decide' ? 'confirm' : 'deny'
  }
  if (method === 'agent.setConfig') return decision === 'allow' && routineSessionChoice(params) ? 'allow' : 'confirm'
  if (['agent.approve', 'settings.save', 'bot.update'].includes(method)) return 'confirm'
  if (method === 'attachment.upload' || method === 'attachment.read' || local.has(method)) return decision
  return 'deny'
}
