import { createHarborError, defaultAttachmentCapabilities, err, ok } from '@harbor/contracts'
import type {
  AgentKind, AgentStatus, BotId, IEventBus, ISessionStorage, Result, RuntimeKind,
  RuntimeState, SessionAction, SessionId, SessionKind, SessionRecord
} from '@harbor/contracts'

interface OwnershipSnapshot {
  readonly livePtys: ReadonlySet<SessionId>
  readonly botIds?: ReadonlySet<BotId>
}

export interface SessionTypeDefinition {
  readonly kind: SessionKind
  readonly runtimes: readonly RuntimeKind[]
}

export interface SessionRuntime {
  readonly kind: RuntimeKind
  refreshIdleTimer?(id:string):void
  isLive(id: SessionId): boolean
  hasPending?(): boolean
  supportsResume?(kind: AgentKind, id?: SessionId): boolean
  supportsInterrupt?(kind: AgentKind, id?: SessionId): boolean
  supportsConfigure?(id: SessionId, kind: AgentKind): boolean
  attachmentCapabilities?(kind: AgentKind): SessionRecord['attachmentCapabilities']
  hibernate?(id: SessionId): Promise<Result<SessionRecord>>
  stop(id: SessionId, signal?: string): Promise<Result<void>>
}

export const builtInSessionTypes: readonly SessionTypeDefinition[] = [
  { kind: 'terminal', runtimes: ['pty'] },
  { kind: 'agent', runtimes: ['structured', 'pty'] }
]

const conflict = (message: string) => err(createHarborError('CONFLICT', message))
const missing = (id: string) => err(createHarborError('NOT_FOUND', 'Session not found: ' + id))
const runtimeKindOf = (s: SessionRecord) => s.runtimeKind ?? (s.agentMode === 'structured' ? 'structured' : 'pty')
export function stateFor(status: AgentStatus): RuntimeState {
  if (status === 'exited' || status === 'dormant') return status
  return status === 'error' ? 'failed' : 'online'
}

export function createLifecycle(
  storage: ISessionStorage,
  eventBus: IEventBus,
  types: readonly SessionTypeDefinition[],
  archiveBlocker?: (id: string) => string | undefined,
  onSessionArchived?: (session: SessionRecord) => void
) {
  const definitions = new Map(types.map(t => [t.kind, t.runtimes]))
  if (definitions.size !== types.length || types.some(t => !t.runtimes.length)) {
    throw new Error('Invalid or duplicate session type')
  }
  const drivers = new Map<RuntimeKind, SessionRuntime>()
  const exclusive = new Set<SessionId>()
  const users = new Map<SessionId, number>()

  function registerRuntime(runtime: SessionRuntime): () => Result<void> {
    if (drivers.has(runtime.kind)) throw new Error('Duplicate session runtime: ' + runtime.kind)
    drivers.set(runtime.kind, runtime)
    let registered = true
    return () => {
      if (!registered) return ok(undefined)
      if (runtime.hasPending?.() || storage.listSessions().some(s => runtimeKindOf(s) === runtime.kind &&
        (exclusive.has(s.sessionId) || users.has(s.sessionId) || runtime.isLive(s.sessionId)))) {
        return conflict('Cannot unload a runtime with active sessions')
      }
      drivers.delete(runtime.kind)
      registered = false
      return ok(undefined)
    }
  }

  function canStartRuntime(kind: SessionKind, runtime: RuntimeKind) {
    return !!definitions.get(kind)?.includes(runtime) && drivers.has(runtime)
  }

  function canResume(s: SessionRecord) {
    const runtime = drivers.get(runtimeKindOf(s))
    return runtimeKindOf(s) === 'structured' && !!s.resumable && !!s.externalSessionId?.trim() &&
      !!s.agentKind && !!runtime?.supportsResume?.(s.agentKind, s.sessionId)
  }

  function isRuntimeLive(s: SessionRecord): boolean {
    const runtime = drivers.get(runtimeKindOf(s))
    return !!runtime?.isLive(s.sessionId)
  }

  function project(s: SessionRecord, ownership?: OwnershipSnapshot): SessionRecord {
    const runtimeKind = runtimeKindOf(s)
    const sessionKind = s.sessionKind ?? (runtimeKind === 'structured' ? 'agent' : 'terminal')
    const management = s.management ?? 'active'
    const runtime = drivers.get(runtimeKind)
    const live = runtimeKind === 'pty' && ownership
      ? ownership.livePtys.has(s.sessionId)
      : !!runtime?.isLive(s.sessionId)
    const runtimeState = s.runtimeState ?? stateFor(s.status)
    const activity = s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_input'
      ? s.status : 'idle'
    const capabilities: SessionAction[] = []
    if (management === 'archived') {
      const ownerExists = !s.botId || (ownership?.botIds?.has(s.botId) ?? storage.getBot?.(s.botId))
      if (!live && ownerExists) capabilities.push('restore', 'delete')
      else if (!live && !ownerExists) {
        capabilities.push('delete')
      }
    } else {
      capabilities.push('rename')
      if (live) capabilities.push('stop')
      if (runtimeKind === 'pty' && live) capabilities.push('attach')
      if (runtimeKind === 'structured') {
        const resume = canResume(s)
        const fresh = !s.externalSessionId && !s.resumable && (s.status === 'dormant' || s.status === 'error')
        if (live || (runtime && (resume || fresh) && (runtimeState === 'dormant' || runtimeState === 'failed'))) {
          if (activity === 'idle' || activity === 'waiting_input') capabilities.push('send')
          if (activity === 'waiting_approval' && live) capabilities.push('approve')
          if (activity !== 'idle' && live && s.agentKind && runtime?.supportsInterrupt?.(s.agentKind, s.sessionId)) {
            capabilities.push('interrupt')
          }
          if ((activity === 'idle' || activity === 'waiting_approval' || activity === 'waiting_input') && s.agentKind && (fresh || runtime?.supportsConfigure?.(s.sessionId, s.agentKind))) {
            capabilities.push('configure')
          }
          if (live && (s.status === 'idle' || s.status === 'error') && resume && runtime?.hibernate) capabilities.push('hibernate')
        }
      }
      const quiescent = !live && ['dormant', 'stopped', 'exited', 'failed'].includes(runtimeState)
      if (activity === 'idle' && (quiescent || capabilities.includes('hibernate'))) {
        capabilities.push('archive')
      }
      if (s.sideOfSessionId && activity === 'idle') {
        capabilities.push('delete')
      }
    }
    const attachmentCapabilities = runtimeKind === 'pty'
      ? defaultAttachmentCapabilities()
      : s.attachmentCapabilities ??
        defaultAttachmentCapabilities(
          s.agentKind,
          s.agentKind ? runtime?.attachmentCapabilities?.(s.agentKind) : undefined
        )
    return { ...s, attachmentCapabilities, sessionKind, runtimeKind, runtimeState, management, activity, capabilities }
  }

  function save(s: SessionRecord, type: 'session.created' | 'session.updated' | 'session.archived' | 'session.restored') {
    storage.upsertSession(s)
    const session = project(s)
    eventBus.publish({ kind: 'session', payload: { type, session } })
    return session
  }

  function accepts(s: SessionRecord | undefined) {
    return !!s && s.management !== 'archived' && !exclusive.has(s.sessionId) && drivers.has(runtimeKindOf(s))
  }

  function acceptsRuntimeInput(id: SessionId) {
    return accepts(storage.getSession(id))
  }

  function isTransitioning(id: SessionId): boolean {
    return exclusive.has(id)
  }

  // Shared during live calls (including single-flight wake), exclusive for lifecycle transitions.
  // Never queue a destructive command behind a change of state.
  async function withRuntimeUse<T>(id: SessionId, operation: () => Promise<Result<T>>): Promise<Result<T>> {
    const s = storage.getSession(id)
    if (!s) return missing(id)
    if (!accepts(s)) return conflict('Session archived or changing state')
    users.set(id, (users.get(id) ?? 0) + 1)
    try {
      return await operation()
    } finally {
      const count = users.get(id)! - 1
      if (count) users.set(id, count)
      else users.delete(id)
    }
  }

  async function manage<T>(id: SessionId, operation: (s: SessionRecord) => Promise<Result<T>>): Promise<Result<T>> {
    if (exclusive.has(id) || users.has(id)) return conflict('Session has an operation in progress')
    const raw = storage.getSession(id)
    if (!raw) return missing(id)
    exclusive.add(id)
    try {
      return await operation(project(raw))
    } catch (cause) {
      return err(createHarborError('INTERNAL', 'Session operation failed: ' + String(cause)))
    } finally {
      exclusive.delete(id)
    }
  }

  function renameSession(id: SessionId, title: string) {
    return manage<SessionRecord>(id, async s => {
      if (!s.capabilities?.includes('rename')) return conflict('Cannot rename archived session')
      if (!title.trim() || title.trim().length > 120) {
        return err(createHarborError('INVALID_ARGUMENT', 'Title must have 1 to 120 characters'))
      }
      return ok(save({ ...s, title: title.trim(), updatedAtMs: Date.now() }, 'session.updated'))
    })
  }

  function stopSession(id: SessionId, signal?: string) {
    return manage<SessionRecord>(id, async s => {
      if (s.management === 'archived') return conflict('Cannot stop an archived session')
      const runtime = drivers.get(runtimeKindOf(s))
      if (!runtime?.isLive(id) && (s.runtimeState === 'stopped' || s.runtimeState === 'exited')) return ok(s)
      if (!runtime || !s.capabilities?.includes('stop')) return conflict('No process to stop')
      const result = await runtime.stop(id, signal)
      if (!result.ok) return result
      if (runtime.isLive(id)) return conflict('Runtime is still active')
      const current = storage.getSession(id)
      if (!current) return missing(id)
      const stopped = save({ ...current, runtimeState: 'stopped', status: 'exited', updatedAtMs: Date.now() }, 'session.updated')
      if (current.status !== 'exited') {
        eventBus.publish({ kind: 'session', payload: { type: 'session.exited', sessionId: id, exitCode: null } })
      }
      return ok(stopped)
    })
  }

  async function sleep(s: SessionRecord): Promise<Result<SessionRecord>> {
    const runtime = drivers.get(runtimeKindOf(s))
    if (!s.capabilities?.includes('hibernate') || !runtime?.hibernate) return conflict('Cannot hibernate this session')
    const result = await runtime.hibernate(s.sessionId)
    if (!result.ok) return result
    const current = storage.getSession(s.sessionId)
    if (!current) return missing(s.sessionId)
    if (runtime.isLive(s.sessionId) || current.status !== 'dormant') return conflict('Hibernation did not complete')
    return ok(project(current))
  }

  function hibernateSession(id: SessionId) {
    return manage<SessionRecord>(id, s =>
      s.management === 'active' && s.runtimeState === 'dormant' ? Promise.resolve(ok(s)) : sleep(s))
  }

  function reclaimIdleRuntime(id: SessionId, release: () => Promise<Result<void>>) {
    return manage<SessionRecord>(id, async s => {
      if (s.management !== 'active') return conflict('Cannot reclaim an archived session')
      const res = await release()
      if (!res.ok) return res
      const current = storage.getSession(id)
      if (!current) return missing(id)
      const projected = project(current)
      eventBus.publish({ kind: 'session', payload: { type: 'session.updated', session: projected } })
      return ok(projected)
    })
  }

  function setKeepAlive(id:SessionId,keepAlive:boolean){
    return manage<SessionRecord>(id,async s=>{
      if (!s.createdByBotId || s.management!=='active' || runtimeKindOf(s)!=='structured')
        return conflict('Expected an active structured Worker')
      const saved=save({...s,keepAlive,updatedAtMs:Date.now()},'session.updated')
      drivers.get('structured')?.refreshIdleTimer?.(id)
      return ok(saved)
    })
  }

  async function cascadeArchiveChildrenOfParent(parentId: SessionId): Promise<void> {
    for (const child of storage.listSessions()) {
      if (
        child.createdBySessionId !== parentId ||
        child.botId ||
        child.management === 'archived' ||
        child.sideOfSessionId
      ) {
        continue
      }
      if (exclusive.has(child.sessionId) || users.has(child.sessionId)) continue
      if (archiveBlocker?.(child.sessionId)) continue
      let projectedChild = project(child)
      if (projectedChild.activity !== 'idle') continue
      if (projectedChild.capabilities?.includes('hibernate')) {
        const slept = await sleep(projectedChild).catch(() => undefined)
        if (!slept?.ok) continue
        projectedChild = slept.value
      } else if (drivers.get(runtimeKindOf(projectedChild))?.isLive(child.sessionId)) {
        const rt = drivers.get(runtimeKindOf(projectedChild))
        const stopped = await rt?.stop(child.sessionId).catch(() => undefined)
        if (!stopped?.ok || rt?.isLive(child.sessionId)) continue
        const reloaded = storage.getSession(child.sessionId)
        if (!reloaded) continue
        projectedChild = project(reloaded)
      }
      if (
        drivers.get(runtimeKindOf(projectedChild))?.isLive(child.sessionId) ||
        archiveBlocker?.(child.sessionId)
      ) {
        continue
      }
      const latestChild = storage.getSession(child.sessionId)
      if (!latestChild || latestChild.management === 'archived') continue
      const archivedChild = save(
        { ...latestChild, management: 'archived', updatedAtMs: Date.now() },
        'session.archived'
      )
      try {
        onSessionArchived?.(archivedChild)
      } catch {
        // Post-archive cleanup hooks must not abort session lifecycle commits.
      }
    }
  }

  function archiveSession(id: SessionId) {
    return manage<SessionRecord>(id, async s => {
      if (s.management === 'archived') return ok(s)
      const blocker=archiveBlocker?.(id)
      if(blocker)return conflict(blocker)
      if (!s.capabilities?.includes('archive')) return conflict('Finish the task or explicitly stop the process first')
      if (s.capabilities.includes('hibernate')) {
        const result = await sleep(s)
        if (!result.ok) return result
        s = result.value
      }
      if (!s.capabilities?.includes('archive') || drivers.get(runtimeKindOf(s))?.isLive(id)) {
        return conflict('Session cannot be archived')
      }
      const pending = archiveBlocker?.(id)
      if (pending) return conflict(pending)
      const archived = save({ ...s, management: 'archived', updatedAtMs: Date.now() }, 'session.archived')
      try {
        onSessionArchived?.(archived)
      } catch {
        // Post-archive cleanup hooks must not abort session lifecycle commits.
      }
      for (const child of storage.listSessions()) {
        if (child.sideOfSessionId !== id || child.management === 'archived') continue
        if (exclusive.has(child.sessionId) || users.has(child.sessionId)) continue
        const projectedChild = project(child)
        if (projectedChild.capabilities?.includes('hibernate')) {
          await sleep(projectedChild).catch(() => {})
        }
      }
      if (archived.botId) {
        await cascadeArchiveChildrenOfParent(id)
      }
      return ok(archived)
    })
  }

  function restoreSession(id: SessionId) {
    return manage<SessionRecord>(id, async s => {
      if (s.management === 'active') return ok(s)
      if (!s.capabilities?.includes('restore')) return conflict('Cannot restore this session')
      return ok(save({ ...s, management: 'active', updatedAtMs: Date.now() }, 'session.restored'))
    })
  }

  function erase(id: SessionId): Result<void> {
    storage.deleteSession(id)
    eventBus.publish({ kind: 'session', payload: { type: 'session.removed', sessionId: id } })
    return ok(undefined)
  }

  function deleteSession(id: SessionId, confirm: boolean) {
    return manage<void>(id, async s => {
      if (confirm !== true) {
        return conflict('Archive the session and explicitly confirm deletion first')
      }
      if (s.sideOfSessionId) {
        if (s.activity !== 'idle') {
          return conflict('Wait for the side Q&A turn to finish or stop it before clearing')
        }
        const runtime = drivers.get(runtimeKindOf(s))
        if (runtime?.isLive(id)) {
          const stopped = await runtime.stop(id)
          if (!stopped.ok) return stopped
          if (runtime.isLive(id)) return conflict('Runtime is still active')
        }
        return erase(id)
      }
      if (s.management !== 'archived' || !s.capabilities?.includes('delete')) {
        return conflict('Archive the session and explicitly confirm deletion first')
      }
      const sideChildren = storage.listSessions().filter(child => child.sideOfSessionId === id)
      for (const child of sideChildren) {
        const childRuntime = drivers.get(runtimeKindOf(child))
        if (childRuntime?.isLive(child.sessionId)) {
          await childRuntime.stop(child.sessionId).catch(() => {})
        }
        erase(child.sessionId)
      }
      if (s.botId) {
        await cascadeArchiveChildrenOfParent(id)
      }
      return erase(id)
    })
  }

  return {
    withExclusiveRuntime: manage, registerRuntime, canStartRuntime, canResume, project, save, acceptsRuntimeInput, isTransitioning, isRuntimeLive, withRuntimeUse,
    setKeepAlive, renameSession, stopSession, hibernateSession, reclaimIdleRuntime, archiveSession, restoreSession,
    deleteSession
  }
}

export type SessionLifecycle = Omit<ReturnType<typeof createLifecycle>, 'project' | 'save' | 'canResume' | 'isRuntimeLive'>
