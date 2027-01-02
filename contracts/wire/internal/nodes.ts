import { z } from 'zod'
import type { HubLinkState, PeerLinkState, SessionRecord } from '../../events/index.js'
import {
  TaskCommandSchema,
  TaskMutationSchema,
  TaskRecurrenceSafetySchema,
  NativeLaunchModeSchema,
  TaskRefSchema,
  TaskStatusSchema,
  VersionVectorSchema
} from './tasks.js'

const id = z.string().min(1).max(256)
export const NodeOperation = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('workbench'),
      channel: id.optional(),
      method: z.enum([
        'device.rename',
        'hub.status',
        'hub.manage',
        'node.status',
        'node.manage',
        'daemon.status',
        'daemon.autostart',
        'daemon.plugins',
        'diagnostics.read',
        'workspace.directories',
        'workspace.files',
        'workspace.list',
        'workspace.register',
        'workspace.create',
        'workspace.update',
        'workspace.remove',
        'bot.update',
        'bot.remove',
        'bot.getMemory',
        'bot.setMemory',
        'evolution.status',
        'evolution.dismiss',
        'evolution.run',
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
        'agent.plugins',
        'agent.commands',
        'agent.quota',
        'agent.usage',
        'agent.create',
        'agent.listExternal',
        'agent.importExternal',
        'agent.history',
        'agent.subscribe',
        'agent.unsubscribe',
        'agent.queue',
        'agent.sendTurn',
        'agent.approve',
        'agent.setConfig',
        'agent.hibernate',
        'agent.readSummary',
        'session.list',
        'session.get',
        'session.stop',
        'session.archive',
        'session.restore',
        'session.rename',
        'session.promoteSideChat',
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
        'task.approval',
        'task.syncLog',
        'task.unmergePreview',
        'task.unmerge',
        'resource.read',
        'worker.bots',
        'worker.list',
        'worker.get',
        'worker.stop',
        'worker.wait',
        'worker.dispatches',
        'worker.read',
        'worker.resolve',
        'worker.setKeepAlive'
      ]),
      params: z.record(z.string(), z.unknown()).optional()
    })
    .strict(),
  z
    .object({
      op: z.literal('list')
    })
    .strict(),
  z
    .object({
      op: z.literal('progress'),
      sessionId: id
    })
    .strict(),
  z
    .object({
      op: z.literal('send'),
      sessionId: id,
      text: z.string().trim().min(1).max(16000)
    })
    .strict(),
  z
    .object({
      op: z.literal('delegate'),
      action: z.enum(['start', 'send', 'stop', 'status']),
      reservedSessionId: z.string().regex(/^sess_(?:[a-f0-9-]{36}|task_[A-Za-z0-9_-]{1,120})$/).optional(),
      botId: id.optional(),
      sessionId: id.optional(),
      afterSeq: z.number().int().nonnegative().safe().optional(),
      title: z.string().max(160).optional(),
      prompt: z.string().trim().min(1).max(16000).optional(),
      automated: z.boolean().optional(),
      safetyMode: TaskRecurrenceSafetySchema.optional(),
      nativeLaunchMode: NativeLaunchModeSchema.optional(),
      origin: z
        .object({
          hostId: id.optional(),
          hostName: z.string().max(160).optional(),
          botId: id,
          botName: z.string().max(160).optional(),
          sessionId: id
        })
        .strict()
        .optional()
    })
    .strict(),
  z
    .object({
      op: z.literal('taskSync'),
      versionVector: VersionVectorSchema,
      mutations: z.array(TaskMutationSchema).max(500).optional()
    })
    .strict(),
  z
    .object({
      op: z.literal('task'),
      command: TaskCommandSchema.pick({
        id: true,
        version: true,
        note: true,
        sessionId: true
      })
        .extend({
          action: z.enum([
            'create',
            'edit',
            'start',
            'take',
            'backlog',
            'reopen',
            'complete',
            'cancel',
            'archive',
            'restore',
            'comment',
            'link',
            'unlink'
          ]),
          fields: z
            .object({
              title: z.string().trim().min(1).max(160),
              description: z.string().max(16000).optional()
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
      id: TaskRefSchema,
      title: z.string(),
      status: TaskStatusSchema,
      version: z.number(),
      archived: z.boolean(),
      description: z.string()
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
export const NodeDelegateResult = z.object({
  sessionState: z.enum(['missing', 'archived', 'present']).optional(),
  sessionId: id,
  botId: id,
  title: z.string(),
  beforeSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative().optional(),
  status: z.enum(['running', 'waiting_approval', 'waiting_input', 'completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  summary: z
    .object({
      sessionId: id,
      title: z.string(),
      agentKind: z.string().nullable(),
      status: z.string(),
      turnId: z.string().nullable(),
      lastSeq: z.number().int().nonnegative(),
      userPrompt: z.string().optional(),
      assistantReply: z.string(),
      toolCount: z.number().int().nonnegative(),
      errorMessage: z.string().optional()
    })
    .optional()
})
export type NodeDelegateResult = z.infer<typeof NodeDelegateResult>
export interface NodeAddress {
  nodeId: string
  host: string
  port: number
}
export interface NodeDiscoverableHost {
  readonly nodeId: string
  readonly publicKey?: string
  readonly name?: string
  readonly hubId: string
  readonly hubName: string
}

export interface NodeInviteResult {
  readonly inviteId: string
  readonly hubId: string
  readonly hubName: string
  readonly url: string
  readonly link: string
  readonly expiresAtMs: number
  readonly ttlMs: number
  readonly serverTimeMs: number
}

export interface NodeOutgoingPairing {
  readonly targetNodeId: string
  readonly hubId: string
  readonly hubName?: string
  readonly sasCode: string
  readonly state: 'handshaking' | 'pending'
  readonly expiresAtMs?: number
}

export interface NodeStatus {
  defaultHost?: string
  name?: string
  publicKey?: string
  pairingVersion: 3
  enabled: boolean
  linkState?: HubLinkState
  lastError?: string
  securityPersistenceDegraded?: boolean
  securityPersistenceWarning?: string
  discovery: boolean
  nodeId: string
  port: number
  localTaskCount?: number
  taskSyncMode?: 'trusted' | 'confirm' | 'disabled'
  hosts: string[]
  nearby: NodeAddress[]
  discoverable?: NodeDiscoverableHost[]
  outgoingPairings?: NodeOutgoingPairing[]
  peers: {
    nodeId: string
    publicKey?: string
    online: boolean
    linkState?: PeerLinkState
    lastError?: string
    name?: string
    alias?: string
    paused?: boolean
    allowWorkbench?: boolean
    workbench?: boolean
    syncTasks?: boolean
    peerSyncTasks?: boolean
    syncClockDriftMs?: number
    supportsControl: boolean
    address?: string
    activeHubId?: string
    activeHubName?: string
    rttMs?: number
    candidateHubCount?: number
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

const temporaryPrefix = 'ws_temp_'

export function isTemporaryScopeId(id: string) {
  return onHostId(resourceHost(id), id).startsWith(temporaryPrefix)
}

// An opaque scope for one conversation. Registration keeps this id so live
// event streams, history cursors and workbench tabs never need re-keying.
export function temporaryScope(sessionId: string) {
  const host = resourceHost(sessionId)
  return hostKey(host, temporaryPrefix + onHostId(host, sessionId))
}

// This identifies the original session even after registration. Check the
// workspace catalog separately before treating the scope as unregistered.
export function isTemporaryOrigin(session: SessionRecord) {
  return session.workspaceId === temporaryScope(session.sessionId) &&
    session.agentMode === 'structured' && !session.botId && !session.createdBySessionId &&
    !session.createdByBotId && !session.sideOfSessionId && !session.delegatedFrom && !session.launch?.delegatedFrom
}
