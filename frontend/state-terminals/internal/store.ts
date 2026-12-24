import {
  RPC_METHOD,
  createHarborError,
  err,
  ok,
  resourceHost,
  type Result,
  type AgentEventEnvelope,
  type SessionId,
  type SessionLifecycleEvent,
  type SessionRecord,
  type TerminalControlState,
  type TerminalSnapshot,
  type WorkspaceId
} from '@harbor/contracts'
import { create } from 'zustand'
import { isLanClient, notifyListener, sessionFromReply, sharedProtocolClient, type PtyDataMessage } from '../../protocol-client/index.js'

export interface CreateTerminalParams {
  readonly workspaceId: WorkspaceId
  readonly cols?: number
  readonly rows?: number
  readonly title?: string
  readonly command?: string
  readonly args?: readonly string[]
}

export type SessionCommand =
  | { readonly action: 'rename'; readonly title: string }
  | { readonly action: 'archive' | 'restore' | 'stop' }
  | { readonly action: 'delete'; readonly confirm: true }

const methods = {
  rename: RPC_METHOD.SESSION_RENAME,
  archive: RPC_METHOD.SESSION_ARCHIVE,
  restore: RPC_METHOD.SESSION_RESTORE,
  stop: RPC_METHOD.SESSION_STOP,
  delete: RPC_METHOD.SESSION_DELETE
}

export interface TerminalsState {
  readonly sessions: readonly SessionRecord[]
  readonly controlBySession: Readonly<Record<SessionId, TerminalControlState>>
  readonly fgPgidBySession: Readonly<Record<SessionId, number>>
  readonly error: string | null

  loadSessions: () => Promise<boolean>
  createTerminal: (input: CreateTerminalParams) => Promise<SessionRecord | null>
  attachSession: (
    sessionId: SessionId,
    cols: number,
    rows: number,
    owner?: symbol,
    afterSeq?: number
  ) => Promise<TerminalSnapshot | null>
  detachSession: (sessionId: SessionId, owner?: symbol) => Promise<void>
  isRemote: () => boolean
  applyTerminalControl: (control: TerminalControlState) => void
  clearAllWritable: () => void
  changeTerminalControl: (sessionId: SessionId, action: 'take' | 'release', owner: symbol) => Promise<void>
  sendInput: (sessionId: SessionId, data: string | Uint8Array, owner?: symbol) => void
  resizeTerminal: (sessionId: SessionId, cols: number, rows: number, owner?: symbol) => Promise<void>
  manageSession: (sessionId: SessionId, command: SessionCommand) => Promise<Result<void>>
  applySessionEvent: (event: SessionLifecycleEvent) => SessionRecord | undefined
  applyAgentSessionHint: (envelope: AgentEventEnvelope) => void
  clearError: () => void
  reset: () => void
}

type PtyChunkListener = (chunk: PtyDataMessage) => void

const ptyListenersBySession = new Map<SessionId, Set<PtyChunkListener>>()
const lastSeqBySession = new Map<SessionId, number>()
// Keep removals and exits even before the initial list has populated the store.
type SessionChange = SessionRecord | 'exited' | null
// IDs cannot be reused within a daemon boot. Keep late create replies and
// out-of-order runtime events from recreating a deleted session.
const removed = new Set<SessionId>()
let pendingList: Map<SessionId, SessionChange> | null = null
// An attachment belongs to one view on one socket. A late cleanup cannot detach
// a newly opened instance or issue an RPC on a different connection.
const attachments = new Map<SessionId, {
  owner: symbol | undefined
  released: boolean
  ready: boolean
  pending?: TerminalControlState
  connection: ReturnType<typeof sharedProtocolClient.getConnectionSnapshot>
  settled: Promise<void>
}>()

function isCurrent(sessionId: SessionId, owner?: symbol) {
  const current = attachments.get(sessionId)
  if (!current) return false
  return current.owner === owner && !current.released &&
    current.connection === sharedProtocolClient.getConnectionSnapshot()
}

function canWrite(sessionId: SessionId, owner?: symbol) {
  return isCurrent(sessionId, owner) && useTerminalsStore.getState().controlBySession[sessionId]?.writable === true
}

function clearControl(sessionId: SessionId) {
  const { [sessionId]: _, ...controlBySession } = useTerminalsStore.getState().controlBySession
  return { controlBySession }
}

export function subscribePtyChunks(sessionId: SessionId, listener: PtyChunkListener): () => void {
  const listeners = ptyListenersBySession.get(sessionId) ?? new Set<PtyChunkListener>()
  ptyListenersBySession.set(sessionId, listeners)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size && ptyListenersBySession.get(sessionId) === listeners) {
      ptyListenersBySession.delete(sessionId)
    }
  }
}

function rememberPosition({ sessionId, seq, fgPgid }: Pick<TerminalSnapshot, 'sessionId' | 'seq' | 'fgPgid'>) {
  lastSeqBySession.set(sessionId, seq)
  if (useTerminalsStore.getState().fgPgidBySession[sessionId] !== fgPgid) {
    useTerminalsStore.setState(state => ({
      fgPgidBySession: { ...state.fgPgidBySession, [sessionId]: fgPgid }
    }))
  }
}

export function dispatchPtyData(msg: PtyDataMessage): void {
  if (removed.has(msg.sessionId)) return
  const lastSeq = lastSeqBySession.get(msg.sessionId) ?? -1
  if (msg.seq <= lastSeq) {
    return
  }
  rememberPosition(msg)
  const listeners = ptyListenersBySession.get(msg.sessionId)
  if (!listeners) return
  for (const listener of listeners) notifyListener(listener, msg, 'pty.data')
}

function extractSessionList(raw: unknown): Map<SessionId, SessionRecord> | null {
  const list = raw && typeof raw === 'object' && 'sessions' in raw ? raw.sessions : raw
  if (!Array.isArray(list)) return null
  const records = new Map<SessionId, SessionRecord>()
  for (const item of list) {
    const record = sessionFromReply(item)
    if (!record || records.has(record.sessionId)) return null
    records.set(record.sessionId, record)
  }
  return records
}

function extractSnapshot(raw: unknown): TerminalSnapshot | null {
  if (!raw || typeof raw !== 'object') return null
  if ('sessionId' in raw && ('snapshotAnsi' in raw || 'deltaBase64' in raw)) return raw as TerminalSnapshot
  if ('snapshot' in raw && (raw as { snapshot?: unknown }).snapshot) {
    return (raw as { snapshot: TerminalSnapshot }).snapshot
  }
  return null
}

export type RemoteSessionOverlayEvent =
  | { readonly type: 'upsert'; readonly session: SessionRecord }
  | { readonly type: 'remove'; readonly sessionId: SessionId }

const remoteSessionListeners = new Set<(event: RemoteSessionOverlayEvent) => void>()

export function subscribeRemoteSessionEvent(listener: (event: RemoteSessionOverlayEvent) => void): () => void {
  remoteSessionListeners.add(listener)
  return () => {
    remoteSessionListeners.delete(listener)
  }
}

function notifyRemoteSessionEvent(event: RemoteSessionOverlayEvent) {
  for (const listener of remoteSessionListeners) listener(event)
}

function upsertSession(
  list: readonly SessionRecord[],
  record: SessionRecord
): readonly SessionRecord[] {
  const idx = list.findIndex((s) => s.sessionId === record.sessionId)
  if (idx === -1) return [...list, record]
  return list.map((s, i) => (i === idx ? record : s))
}

const initialState = {
  sessions: [] as readonly SessionRecord[],
  controlBySession: {} as Readonly<Record<SessionId, TerminalControlState>>,
  fgPgidBySession: {} as Readonly<Record<SessionId, number>>,
  error: null as string | null
}

export const useTerminalsStore = create<TerminalsState>((set, get) => ({
  ...initialState,

  loadSessions: async () => {
    const changes = new Map<SessionId, SessionChange>()
    pendingList = changes
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.SESSION_LIST, { includeArchived: true })
    if (pendingList !== changes) return false
    pendingList = null
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      return false
    }
    const records = res.ok ? extractSessionList(res.value) : null
    if (!records) {
      set({ error: res.ok ? 'Invalid session.list response' : res.error.message })
      return false
    }
    for (const [id, change] of changes) {
      if (change === null) records.delete(id)
      else if (change === 'exited') {
        const session = records.get(id)
        if (session) records.set(id, { ...session, status: 'exited' })
      } else records.set(id, change)
    }
    for (const id of removed) records.delete(id)
    const remoteSessions = get().sessions.filter((s) => Boolean(resourceHost(s.sessionId)))
    // A permanent deletion can occur while this window is disconnected (local host only).
    for (const { sessionId } of get().sessions) {
      if (!resourceHost(sessionId) && !records.has(sessionId)) {
        get().applySessionEvent({ type: 'session.removed', sessionId })
      }
    }
    set({ sessions: [...records.values(), ...remoteSessions] })
    return true
  },

  createTerminal: async (input) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    set({ error: null })
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.TERMINAL_CREATE, {
      workspaceId: input.workspaceId,
      cols: input.cols ?? 120,
      rows: input.rows ?? 34,
      title: input.title,
      command: input.command,
      args: input.args
    })
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const record = sessionFromReply(res.value, input.workspaceId)
    if (!record) {
      set({ error: 'Invalid terminal.create response' })
      return null
    }
    if (removed.has(record.sessionId)) return null
    const existing = get().sessions.find(s => s.sessionId === record.sessionId)
    if (existing) return existing.management === 'archived' ? null : existing
    pendingList?.set(record.sessionId, record)
    set(state => ({ sessions: [...state.sessions, record] }))
    if (resourceHost(record.sessionId)) {
      notifyRemoteSessionEvent({ type: 'upsert', session: record })
    }
    // Only attach owns replay. A late create reply cannot rewind live output.
    return record
  },

  attachSession: async (sessionId, cols, rows, owner, afterSeq) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    // The server balances repeated attaches per connection. Do not overlap
    // two snapshot requests when an instance reopens during its teardown.
    const previous = attachments.get(sessionId)
    const remote = isLanClient()
    const seqParam =
      afterSeq !== undefined && Number.isSafeInteger(afterSeq) && afterSeq >= 0
        ? { afterSeq }
        : {}
    const request = () => sharedProtocolClient.call<unknown>(RPC_METHOD.TERMINAL_ATTACH,
      remote ? { sessionId, ...seqParam } : { sessionId, cols, rows, ...seqParam })
    const reply = previous?.connection === connection
      ? previous.settled.then(async () => {
          if (!isCurrent(sessionId, owner)) return null
          // A fast reopen on the same socket must not inherit mobile input
          // rights from the previous view, even when its cleanup was superseded.
          if (remote) {
            const detached = await sharedProtocolClient.call(RPC_METHOD.TERMINAL_DETACH, { sessionId })
            if (!detached.ok) return detached
          }
          return isCurrent(sessionId, owner) ? request() : null
        })
      : request()
    // Retain only the ordering barrier, never a fulfilled Promise holding ANSI output.
    const attachment = { owner, connection, settled: reply.then(() => {}), released: false, ready: false }
    attachments.set(sessionId, attachment)
    set(clearControl(sessionId))
    const res = await reply
    const current = attachments.get(sessionId)
    if (!res || current !== attachment || !isCurrent(sessionId, owner)) return null
    if (!res.ok) {
      set({ error: res.error.message })
      return null
    }
    const snapshot = extractSnapshot(res.value)
    if (snapshot?.sessionId !== sessionId) return null
    current.ready = true
    const control = snapshot.control ?? { sessionId, writable: !remote, remoteControlled: false, revision: 0 }
    if (control.sessionId === sessionId) get().applyTerminalControl(control)
    if (current.pending) get().applyTerminalControl(current.pending)
    delete current.pending
    if (snapshot.mode === 'snapshot' || snapshot.seq >= (lastSeqBySession.get(sessionId) ?? -1)) {
      rememberPosition(snapshot)
    }
    return snapshot
  },

  detachSession: async (sessionId, owner) => {
    const attachment = attachments.get(sessionId)
    if (!attachment || attachment.owner !== owner || attachment.released) return
    attachment.released = true
    set(clearControl(sessionId))
    // The server registers an attachment only after its snapshot completes.
    await attachment.settled
    if (attachments.get(sessionId) !== attachment) return
    attachments.delete(sessionId)
    if (attachment.connection !== sharedProtocolClient.getConnectionSnapshot()) return
    await sharedProtocolClient.call<unknown>(RPC_METHOD.TERMINAL_DETACH, { sessionId })
  },

  isRemote: () => isLanClient(),

  applyTerminalControl: (control) => {
    const { sessionId, revision } = control
    const current = attachments.get(sessionId)
    if (!current || !isCurrent(sessionId, current.owner)) return
    if (!current.ready) {
      if (!current.pending || revision > current.pending.revision) current.pending = control
      return
    }
    if ((get().controlBySession[sessionId]?.revision ?? -1) >= revision) return
    set(state => ({ controlBySession: { ...state.controlBySession, [sessionId]: control } }))
  },

  clearAllWritable: () => {
    set((state) => {
      const entries = Object.entries(state.controlBySession)
      if (entries.length === 0) return state
      let changed = false
      const next: Record<SessionId, TerminalControlState> = {}
      for (const [id, ctrl] of entries) {
        if (ctrl.writable) {
          changed = true
          next[id] = { ...ctrl, writable: false }
        } else {
          next[id] = ctrl
        }
      }
      return changed ? { controlBySession: next } : state
    })
  },

  changeTerminalControl: async (sessionId, action, owner) => {
    const current = attachments.get(sessionId)
    if (!current?.ready || !isCurrent(sessionId, owner)) return
    const result = await sharedProtocolClient.call<TerminalControlState>(RPC_METHOD.TERMINAL_CONTROL, { sessionId, action })
    if (attachments.get(sessionId) !== current || !isCurrent(sessionId, owner)) return
    if (!result.ok) set({ error: result.error.message })
    else if (result.value.sessionId === sessionId) get().applyTerminalControl(result.value)
  },

  sendInput: (sessionId, data, owner) => {
    if (sharedProtocolClient.getConnectionSnapshot().state !== 'connected') return
    if (!canWrite(sessionId, owner)) return
    const res = sharedProtocolClient.sendPtyWrite(sessionId, data)
    if (!res.ok) {
      set({ error: res.error.message })
    }
  },

  resizeTerminal: async (sessionId, cols, rows, owner) => {
    if (!canWrite(sessionId, owner) || cols <= 0 || rows <= 0) return
    const res = await sharedProtocolClient.call<unknown>(RPC_METHOD.TERMINAL_RESIZE, {
      sessionId,
      cols,
      rows
    })
    if (!res.ok && canWrite(sessionId, owner)) {
      set({ error: res.error.message })
    }
  },

  manageSession: async (sessionId, command) => {
    const connection = sharedProtocolClient.getConnectionSnapshot()
    const before = get().sessions.find(s => s.sessionId === sessionId)
    if (!before) return err(createHarborError('NOT_FOUND', 'Session no longer exists'))
    const { action, ...params } = command
    if (!before.capabilities?.includes(action) ||
        (action === 'delete' && (before.management !== 'archived' || command.confirm !== true))) {
      return err(createHarborError('CONFLICT', 'Session action unavailable'))
    }
    const res = await sharedProtocolClient.call<unknown>(methods[action], { sessionId, ...params })
    if (!res.ok) return res
    if (connection !== sharedProtocolClient.getConnectionSnapshot()) {
      return err(createHarborError('UNAVAILABLE', 'Connection changed'))
    }
    // A broadcast can precede its own reply or another client's newer action.
    // Only apply a fallback result if the original record is still current.
    if (get().sessions.find(s => s.sessionId === sessionId) !== before) return ok(undefined)
    if (action === 'delete') {
      if (!res.value || typeof res.value !== 'object' || !('sessionId' in res.value) ||
          res.value.sessionId !== sessionId) return err(createHarborError('INTERNAL', 'Invalid delete reply'))
      get().applySessionEvent({ type: 'session.removed', sessionId })
    } else {
      const session = sessionFromReply(res.value, before.workspaceId)
      if (session?.sessionId !== sessionId) {
        return err(createHarborError('INTERNAL', 'Invalid session reply'))
      }
      const type = action === 'archive' ? 'session.archived'
        : action === 'restore' ? 'session.restored' : 'session.updated'
      get().applySessionEvent({ type, session })
    }
    return ok(undefined)
  },

  applySessionEvent: (event) => {
    if ('session' in event) {
      const { session } = event
      const { sessionId } = session
      if (removed.has(sessionId)) return
      const current = get().sessions.find(s => s.sessionId === sessionId)
      const archived = session.management === 'archived'
      if (current && (session.workspaceId !== current.workspaceId || event.type === 'session.created' ||
          (event.type === 'session.updated' && archived !== (current.management === 'archived')))) return
      pendingList?.set(sessionId, session)
      set(state => ({ sessions: upsertSession(state.sessions, session) }))
      if (resourceHost(sessionId)) {
        notifyRemoteSessionEvent({ type: 'upsert', session })
      }
      return session
    }
    if (event.type === 'session.exited') {
      const current = get().sessions.find(s => s.sessionId === event.sessionId)
      if (removed.has(event.sessionId) || current?.management === 'archived' || current?.status === 'exited') return
      const pending = pendingList?.get(event.sessionId)
      if (pending !== null) {
        pendingList?.set(event.sessionId, pending && pending !== 'exited'
          ? { ...pending, status: 'exited' }
          : 'exited')
      }
      if (!current) return
      const exited = { ...current, status: 'exited' as const, updatedAtMs: Date.now() }
      set(state => ({ sessions: upsertSession(state.sessions, exited) }))
      if (resourceHost(exited.sessionId)) {
        notifyRemoteSessionEvent({ type: 'upsert', session: exited })
      }
      return exited
    }
    if (event.type === 'session.removed') {
      removed.add(event.sessionId)
      pendingList?.set(event.sessionId, null)
      attachments.delete(event.sessionId)
      lastSeqBySession.delete(event.sessionId)
      ptyListenersBySession.delete(event.sessionId)
      set(state => {
        const { [event.sessionId]: _, ...fgPgidBySession } = state.fgPgidBySession
        return {
          sessions: state.sessions.filter(s => s.sessionId !== event.sessionId),
          ...clearControl(event.sessionId),
          fgPgidBySession
        }
      })
      if (resourceHost(event.sessionId)) {
        notifyRemoteSessionEvent({ type: 'remove', sessionId: event.sessionId })
      }
    }
  },

  applyAgentSessionHint: (envelope) => {
    const ev = envelope.event
    if (ev.type !== 'agent.detected' && ev.type !== 'agent.session_bound' &&
        ev.type !== 'session.status' && ev.type !== 'approval.requested' &&
        ev.type !== 'approval.resolved' &&
        ev.type !== 'turn.started' && ev.type !== 'turn.finished' && ev.type !== 'agent.exited') return
    const isRemote = Boolean(resourceHost(envelope.sessionId))
    let remoteUpdated: SessionRecord | null = null
    const patchRemoteCaps = (
      target: SessionRecord,
      nextStatus: SessionRecord['status'],
      pendingApprovals = target.pendingApprovalCount ?? 0
    ): Partial<SessionRecord> => {
      if (!isRemote || !target.capabilities) return {}
      const activity: SessionRecord['activity'] =
        nextStatus === 'running' || nextStatus === 'waiting_approval' || nextStatus === 'waiting_input'
          ? nextStatus
          : 'idle'
      const runtimeState: SessionRecord['runtimeState'] =
        nextStatus === 'exited' || nextStatus === 'dormant'
          ? nextStatus
          : nextStatus === 'error'
            ? 'failed'
            : 'online'
      const set = new Set(target.capabilities)
      set.add('rename')
      if (nextStatus === 'exited') {
        set.delete('send')
        set.delete('stop')
        set.delete('interrupt')
        set.delete('approve')
        set.delete('hibernate')
        set.add('archive')
      } else if (nextStatus === 'running') {
        set.delete('send')
        set.delete('approve')
        set.delete('archive')
        set.delete('hibernate')
        set.add('stop')
        if (target.agentMode === 'structured') set.add('interrupt')
      } else if (nextStatus === 'waiting_approval') {
        set.delete('send')
        set.delete('archive')
        set.delete('hibernate')
        set.add('stop')
        set.add('approve')
        if (target.agentMode === 'structured') set.add('interrupt')
      } else {
        set.delete('approve')
        set.delete('interrupt')
        if (target.agentMode === 'structured') {
          if (nextStatus !== 'error' || target.resumable || !target.externalSessionId) {
            set.add('send')
          }
        }
        if (nextStatus === 'dormant') {
          set.delete('stop')
          set.delete('hibernate')
          set.add('archive')
        }
      }
      return {
        activity,
        runtimeState,
        pendingApprovalCount: Math.max(0, pendingApprovals),
        capabilities: [...set]
      }
    }
    set((state) => {
      const target = state.sessions.find((s) => s.sessionId === envelope.sessionId)
      // Modern local servers publish authoritative runtime and capability updates.
      // Cross-host peer streams apply live streaming turn/status/capability hints immediately.
      if (!target || target.management === 'archived' || (target.capabilities && !isRemote)) return state

      let updated: SessionRecord | null = null
      if (ev.type === 'agent.detected') {
        updated = {
          ...target,
          agentKind: ev.agentKind,
          agentMode: ev.mode,
          ...(ev.attachmentCapabilities ? { attachmentCapabilities: ev.attachmentCapabilities } : {}),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'agent.session_bound') {
        updated = {
          ...target,
          externalSessionId: ev.externalSessionId,
          resumable: ev.resumable,
          ...(ev.title && ev.title.trim().length > 0 ? { title: ev.title.trim() } : {}),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'session.status') {
        const nextApprovals =
          ev.status === 'dormant' || ev.status === 'exited'
            ? 0
            : (target.pendingApprovalCount ?? 0)
        updated = {
          ...target,
          status: ev.status,
          ...patchRemoteCaps(target, ev.status, nextApprovals),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'approval.requested') {
        const nextApprovals = (target.pendingApprovalCount ?? 0) + 1
        updated = {
          ...target,
          status: 'waiting_approval',
          ...patchRemoteCaps(target, 'waiting_approval', nextApprovals),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'approval.resolved') {
        const nextApprovals = Math.max(0, (target.pendingApprovalCount ?? 1) - 1)
        const nextStatus: SessionRecord['status'] =
          nextApprovals > 0
            ? 'waiting_approval'
            : ev.decision === 'allow'
              ? 'running'
              : 'idle'
        updated = {
          ...target,
          status: nextStatus,
          ...patchRemoteCaps(target, nextStatus, nextApprovals),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'turn.started') {
        updated = {
          ...target,
          status: 'running',
          ...patchRemoteCaps(target, 'running', target.pendingApprovalCount ?? 0),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'turn.finished') {
        const nextStatus: SessionRecord['status'] = ev.outcome === 'failed' ? 'error' : 'idle'
        updated = {
          ...target,
          status: nextStatus,
          ...patchRemoteCaps(target, nextStatus, 0),
          updatedAtMs: envelope.timestampMs
        }
      } else if (ev.type === 'agent.exited' && ev.confirmed) {
        const nextStatus: SessionRecord['status'] =
          target.agentMode === 'structured'
            ? target.resumable
              ? 'dormant'
              : 'exited'
            : 'idle'
        updated = {
          ...target,
          status: nextStatus,
          agentMode: target.agentMode === 'pty' ? 'none' : target.agentMode,
          agentKind: target.agentMode === 'pty' ? null : target.agentKind,
          ...patchRemoteCaps(target, nextStatus, 0),
          updatedAtMs: envelope.timestampMs
        }
      }

      if (!updated) return state
      pendingList?.set(updated.sessionId, updated)
      if (isRemote) remoteUpdated = updated
      return {
        sessions: state.sessions.map((s) => (s.sessionId === envelope.sessionId ? updated : s))
      }
    })
    if (remoteUpdated) {
      notifyRemoteSessionEvent({ type: 'upsert', session: remoteUpdated })
    }
  },

  clearError: () => set({ error: null }),
  reset: () => {
    pendingList = null
    removed.clear()
    attachments.clear()
    lastSeqBySession.clear()
    ptyListenersBySession.clear()
    set(initialState)
  }
}))
