import {
  RPC_METHOD, isSessionAgentEvent,
  type AgentEventEnvelope,
  type AgentHistoryPage,
  type AgentHistoryQuery,
  type SessionId,
  type SessionRecord,
  type TraceContext
} from '@harbor/contracts'
import {
  RetryBudget, foreground, onWake, sharedProtocolClient as client, clientTrace, recordClientDiagnostic, type ConnectionSnapshot
} from '../../protocol-client/index.js'
import {
  createEmptyAgentSession, reduceAgentEvent, type AgentApprovalModel, type AgentSessionModel
} from './agent-reducer.js'
import { HistoryProjection, pageEvents } from './history-projection.js'

export interface AgentHistoryState {
  /** Independent of timeline loading. Only a current live subscription can confirm controls. */
  readonly configReady: boolean
  readonly loading: boolean
  readonly loadingOlder: boolean
  readonly hasOlder: boolean
  readonly partialStart: boolean
  readonly incomplete: boolean
  readonly error: string | null
  readonly olderFailed?: boolean
  /** For inspection only. The active approval controls use bySession[id].approvals. */
  readonly approvals: readonly AgentApprovalModel[]
}

export interface AgentHistoryActions {
  retainHistory(id: SessionId, mode: 'live' | 'readonly', followsTail?: () => boolean): () => void
  loadOlder(id: SessionId): Promise<void>
  retryHistory(id: SessionId): Promise<void>
  setHistoryConnected(connected: boolean): void
  applyAgentEvent(envelope: AgentEventEnvelope, trace?: TraceContext): void
  notifyHistoryGap(id: SessionId, seq: number): void
}

interface Host {
  current(id: SessionId): AgentSessionModel | undefined
  publish(id: SessionId, view: AgentHistoryState, model?: AgentSessionModel): void
  removed(id: SessionId): boolean
}

const initial: AgentHistoryState = {
  configReady: false,
  loading: false, loadingOlder: false, hasOlder: false, partialStart: false, incomplete: false,
  error: null, olderFailed: false, approvals: []
}

export const DEFAULT_HISTORY_PAGE_MAX_BYTES = 2 * 1024 * 1024
const MIN_HISTORY_PAGE_MAX_BYTES = 64 * 1024
const E2EE_FRAME_OVERHEAD_BYTES = 64 * 1024
const MAX_OLDER_PAGES = 4
const AUTO_RETRY_BASE_MS = 1500
const AUTO_RETRY_MAX_SHIFT = 3

export function resolveHistoryPageMaxBytes(
  serverInfo: Readonly<Record<string, unknown>> | null | undefined
): number {
  const rawFrameLimit = serverInfo?.maxFrameBytes
  if (typeof rawFrameLimit === 'number' && Number.isFinite(rawFrameLimit) && rawFrameLimit > 0) {
    const safeBudget = Math.floor(rawFrameLimit * 0.6) - E2EE_FRAME_OVERHEAD_BYTES
    return Math.max(
      MIN_HISTORY_PAGE_MAX_BYTES,
      Math.min(DEFAULT_HISTORY_PAGE_MAX_BYTES, safeBudget)
    )
  }
  return DEFAULT_HISTORY_PAGE_MAX_BYTES
}

// A stalled page request must not retain an unlimited stream. The log is
// authoritative, so overflow can be recovered using the same gap path.
const MAX_QUEUED_FRAMES = 512

interface Delivery {
  readonly envelope: AgentEventEnvelope
  readonly trace?: TraceContext
}

function observe({ envelope, trace }: Delivery, phase: 'applied' | 'dropped') {
  const { event, sessionId, workspaceId, seq } = envelope
  recordClientDiagnostic({
    trace, source: 'client', target: 'state', name: event.type, phase, sessionId, workspaceId, seq,
    approvalId: 'requestId' in event ? event.requestId : undefined,
    turnId: 'turnId' in event ? event.turnId : undefined
  })
}

class Channel {
  constructor(readonly id: SessionId) {}
  readonly followers = new Set<() => boolean>()
  get canReplace() { return !this.view.loadingOlder && [...this.followers].every(check => check()) }
  projection = new HistoryProjection()
  readonly queued = new Map<number, Delivery>()
  readonly applied: Delivery[] = []
  readonly approvalTraces = new Map<string, TraceContext>()
  controller?: AbortController
  view = initial
  live = 0
  readers = 0
  get retained() { return this.live + this.readers > 0 }
  version = 0
  active = false
  registered = false
  ready = false
  first?: number
  cursor = 0
  through = 0
  missed = 0
  syncing = false
  olderFailed = false
  scheduled = false
  retryTimer?: ReturnType<typeof setTimeout>
  readonly budget = new RetryBudget()
  paused = false
  stableAt = Infinity
  wake?: () => void
}

function approvalSnapshot(page: AgentHistoryPage, model: AgentSessionModel) {
  const pending = (page.pendingApprovals ?? []).filter(envelope =>
    envelope.sessionId === page.sessionId && envelope.workspaceId === model.workspaceId &&
    envelope.seq > 0 && envelope.seq <= page.throughSeq &&
    isSessionAgentEvent(envelope.event) && envelope.event.type === 'approval.requested')
  return pending.sort((a, b) => a.seq - b.seq)
    .reduce(reduceAgentEvent, { ...model, lastSeq: 0, approvals: [] } as AgentSessionModel).approvals
}

export function createAgentHistory(host: Host) {
  const channels = new Map<SessionId, Channel>()
  const archived = new Set<SessionId>()
  let connection: ConnectionSnapshot | undefined

  const owns = (channel: Channel, version: number) =>
    channel.version === version && channel.active && connection === client.getConnectionSnapshot()

  function publish(channel: Channel, changes: Partial<AgentHistoryState>, model?: AgentSessionModel) {
    channel.view = { ...channel.view, ...changes, approvals: channel.projection.approvals }
    if (model) {
      for (const id of channel.approvalTraces.keys()) {
        if (!model.approvals.some(item => item.requestId === id)) channel.approvalTraces.delete(id)
      }
    }
    const applied = channel.applied.splice(0)
    host.publish(channel.id, channel.view, model)
    for (const delivery of applied) observe(delivery, 'applied')
  }

  function updateBody(channel: Channel, model = host.current(channel.id)) {
    if (!model) return
    return {
      ...model, lastSeq: channel.cursor, turns: channel.projection.turns,
      approvals: model.approvals.filter(approval => approval.status === 'pending')
    }
  }

  function clearAutoRetry(channel: Channel, resetAttempts = false) {
    if (channel.retryTimer !== undefined) {
      clearTimeout(channel.retryTimer)
      channel.retryTimer = undefined
    }
    channel.wake?.()
    channel.wake = undefined
    if (resetAttempts) {
      channel.budget.reset()
      channel.paused = false
    }
  }

  function scheduleAutoRetry(channel: Channel) {
    if (channel.paused || channel.retryTimer !== undefined || channel.wake) return
    if (!connection || !channel.retained || channels.get(channel.id) !== channel) return
    if (!channel.active || channel.ready || channel.syncing) return
    const remaining = channel.budget.remaining()
    if (!remaining) {
      channel.paused = true
      return
    }
    const version = channel.version
    const retry = () => {
      if (!owns(channel, version) || !channel.retained || channel.ready || channel.syncing || channel.paused) return
      channel.retryTimer = undefined
      if (!foreground()) {
        channel.wake = onWake(retry)
        return
      }
      if (!channel.budget.take()) {
        clearAutoRetry(channel)
        channel.paused = true
        return
      }
      void sync(channel)
    }
    const delayMs = AUTO_RETRY_BASE_MS * 2 ** Math.min(channel.budget.attempts, AUTO_RETRY_MAX_SHIFT)
    const timer = setTimeout(() => {
      if (channel.retryTimer === timer) retry()
    }, Math.min(remaining, delayMs))
    channel.retryTimer = timer
  }

  function suspend(channel: Channel, unsubscribe: boolean, preserveApprovals = false) {
    clearAutoRetry(channel, true)
    channel.version++
    channel.controller?.abort()
    channel.controller = undefined
    if (unsubscribe && channel.registered && connection === client.getConnectionSnapshot()) {
      void client.call(RPC_METHOD.AGENT_UNSUBSCRIBE, { sessionId: channel.id })
    }
    channel.active = channel.registered = channel.ready = channel.syncing = false
    channel.queued.clear()
    channel.applied.length = 0
    channel.approvalTraces.clear()
    channel.missed = 0
    const model = host.current(channel.id)
    publish(channel, { loading: false, loadingOlder: false, configReady: false },
      model ? { ...model, configOptions: [], approvals: preserveApprovals ? model.approvals : [] } : undefined)
  }

  async function request(channel: Channel, version: number, query: AgentHistoryQuery, subscribe = false) {
    if (!owns(channel, version)) return
    if (subscribe) channel.registered = true
    const name = subscribe ? RPC_METHOD.AGENT_SUBSCRIBE : RPC_METHOD.AGENT_HISTORY
    const trace = clientTrace()
    const maxBytes = query.maxBytes ?? resolveHistoryPageMaxBytes(client.getConnectionSnapshot().serverInfo)
    const result = await client.call<AgentHistoryPage>(name,
      { sessionId: channel.id, ...(subscribe ? { paged: true } : {}), ...query, maxBytes },
      undefined, { parent: trace, signal: channel.controller?.signal, retry: false })
    if (!owns(channel, version)) return
    if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
    const page = result.value
    const events = pageEvents(page, channel.id, host.current(channel.id)?.workspaceId)
    if (query.throughSeq !== undefined && page.throughSeq !== query.throughSeq) {
      throw new Error('History snapshot changed')
    }
    if (query.beforeSeq !== undefined) {
      if (page.toSeq !== query.beforeSeq - 1 || !page.fromSeq) throw new Error('Invalid older page')
    } else if (query.afterSeq !== undefined) {
      const empty = !page.toSeq && page.throughSeq === query.afterSeq
      if (!empty && page.fromSeq !== query.afterSeq + 1) throw new Error('Invalid history continuation')
    } else if (page.toSeq !== page.throughSeq) {
      throw new Error('Invalid history tail')
    }
    return { page, events, applied: () => recordClientDiagnostic({
      trace, source: 'client', target: 'state', phase: 'applied', name, sessionId: channel.id, seq: page.toSeq
    }) }
  }

  function fail(channel: Channel, error: unknown, older = false) {
    // A missing event may have resolved an approval. Suspend live authority and
    // arm a bounded exponential backoff retry instead of deadlocking forever.
    if (!older) channel.ready = false
    channel.olderFailed = older && channel.ready
    const model = older ? undefined : host.current(channel.id)
    publish(channel, {
      ...(older ? { loadingOlder: false } : { loading: false, configReady: false }),
      olderFailed: channel.olderFailed,
      error: error instanceof Error ? error.message : String(error)
    }, model?.approvals.length ? { ...model, approvals: [] } : undefined)
    if (!older) {
      if (Date.now() >= channel.stableAt) channel.budget.reset()
      channel.stableAt = Infinity
      const code = (error as { code?: string })?.code
      channel.paused = code !== 'TIMEOUT' && code !== 'UNAVAILABLE' && code !== 'BACKPRESSURE'
      scheduleAutoRetry(channel)
    }
  }

  // Only live, contiguous frames after the subscription snapshot can grant a new
  // approval. A read-only page (including a repair) never grants one by itself.
  function consumeQueued(channel: Channel, initialModel: AgentSessionModel, hasOlder = channel.view.hasOlder) {
    const batch: AgentEventEnvelope[] = []
    let model = initialModel
    for (;;) {
      const delivery = channel.queued.get(channel.cursor + 1)
      if (!delivery) break
      const { envelope: next, trace } = delivery
      channel.queued.delete(++channel.cursor)
      channel.applied.push(delivery)
      if (next.event.type === 'approval.requested' && trace) channel.approvalTraces.set(next.event.requestId, trace)
      if (next.event.type === 'approval.resolved') channel.approvalTraces.delete(next.event.requestId)
      batch.push(next)
      if (next.event.type !== 'message.delta' && next.event.type !== 'tool.started' &&
          next.event.type !== 'tool.finished') model = reduceAgentEvent(model, next)
    }
    if (batch.length) channel.projection.apply(batch, false, hasOlder)
    if (channel.queued.size || channel.missed > channel.cursor) schedule(channel)
    return model
  }

  // A fresh subscription and an incremental reconnect both freeze one upper
  // bound. A long reconnect can start a fresh window at that bound.
  // Repairs within an active window must always prove continuity.
  async function sync(channel: Channel, repairThrough?: number) {
    const version = channel.version
    if (!owns(channel, version) || channel.syncing) return
    const subscribe = channel.live > 0 && !archived.has(channel.id) && repairThrough === undefined
    const initialLoad = channel.first === undefined && repairThrough === undefined
    clearAutoRetry(channel, false)
    channel.syncing = true
    channel.olderFailed = false
    publish(channel, { loading: initialLoad, configReady: false, olderFailed: false, error: null })
    let snapshot: AgentHistoryPage | undefined
    let through = repairThrough
    let refreshPending = false
    try {
      do {
        const query: AgentHistoryQuery = {
          ...(channel.first !== undefined ? { afterSeq: channel.cursor } : {}),
          ...(through !== undefined ? { throughSeq: through } : {})
        }
        const reply = await request(channel, version, query, subscribe && !snapshot)
        if (!reply || !owns(channel, version)) return
        let { page, events } = reply
        const reconnect = !snapshot && !initialLoad && repairThrough === undefined
        snapshot ??= page
        through ??= page.throughSeq
        // Use the first incremental page as a probe. Keep the cached view
        // untouched until a validated tail for this exact snapshot arrives.
        let replaced = false
        if (reconnect && page.toSeq < through && through - channel.cursor > 160 && channel.canReplace) {
          const tail = await request(channel, version, { throughSeq: through })
          if (!tail || !owns(channel, version)) return
          if (channel.canReplace) {
            page = tail.page
            events = tail.events
            channel.projection = new HistoryProjection()
            replaced = true
            tail.applied()
          }
        }
        const first = replaced || channel.first === undefined
        if (first) {
          channel.first = page.fromSeq
          channel.through = page.throughSeq
        }
        const hasOlder = first ? page.hasOlder : channel.view.hasOlder
        channel.projection.apply(events, false, hasOlder)
        channel.cursor = page.toSeq || channel.cursor
        const base = host.current(channel.id) ?? createEmptyAgentSession(channel.id,
          events[0]?.workspaceId ?? snapshot.pendingApprovals?.[0]?.workspaceId ?? '')
        let model = replaced ? { ...base, availableCommands: [] } : base
        for (const envelope of events) {
          if (envelope.event.type === 'session.status' && envelope.event.agentSwitch) {
            model = { ...model, agentKind: envelope.event.agentSwitch.to, availableCommands: [], configOptions: [] }
            if (repairThrough !== undefined) refreshPending = true
          }
          if (envelope.event.type === 'commands.updated') model = reduceAgentEvent(model, envelope)
        }
        if (repairThrough !== undefined) {
          for (const envelope of events) {
            const event = envelope.event
            if (event.type === 'approval.requested' || event.type === 'config.updated') refreshPending = true
            if (event.type === 'approval.resolved' || event.type === 'session.status' || event.type === 'agent.exited') {
              // Repair may revoke authority, never overwrite newer runtime state.
              model = { ...model, approvals: reduceAgentEvent(model, envelope).approvals }
            }
          }
        }
        const caughtUp = channel.cursor === through
        if (subscribe && caughtUp) {
          model = {
            ...model,
            approvals: approvalSnapshot(snapshot, model),
            configOptions: snapshot.configOptions ?? []
          }
        }
        if (caughtUp) {
          for (const [seq, delivery] of channel.queued) {
            if (seq <= channel.cursor) {
              channel.queued.delete(seq)
              observe(delivery, 'dropped')
            }
          }
          channel.ready = true
          channel.stableAt = Date.now() + 3000
          clearAutoRetry(channel)
          // Apply a resolution received during the handshake before exposing
          // its approval snapshot, even to synchronous store subscribers.
          if (!refreshPending) model = consumeQueued(channel, model, hasOlder)
        }
        publish(channel, {
          configReady: caughtUp && channel.registered && !refreshPending &&
            !channel.queued.size && channel.missed <= channel.cursor,
          loading: initialLoad ? !caughtUp : false, hasOlder, partialStart: first ? page.partialStart : channel.view.partialStart,
          incomplete: (!replaced && channel.view.incomplete) || page.gaps.length > 0
        }, updateBody(channel, model))
        reply.applied()
        if (!owns(channel, version)) return
      } while (channel.cursor < through)
      channel.syncing = false
      if (refreshPending) await sync(channel)
    } catch (error) {
      if (owns(channel, version)) {
        channel.syncing = false
        fail(channel, error)
      }
    } finally {
      if (channel.version === version) channel.syncing = false
    }
  }

  // Coalesce React strict-mode mounts, shared consumers and adjacent out-of-order
  // frames. A transient 12-before-11 delivery needs no network round trip.
  function schedule(channel: Channel) {
    if (channel.scheduled) return
    channel.scheduled = true
    queueMicrotask(() => {
      channel.scheduled = false
      if (!connection || !channel.retained || channels.get(channel.id) !== channel) return
      const live = channel.live > 0 && !archived.has(channel.id)
      if (channel.active && live !== channel.registered) suspend(channel, true)
      if (!channel.active) {
        channel.active = true
        channel.controller = new AbortController()
        void sync(channel)
      } else if (channel.ready && !channel.syncing) {
        const target = channel.queued.size ? Math.min(...channel.queued.keys()) - 1 : channel.missed
        if (target > channel.cursor) {
          if (foreground()) void sync(channel, target)
          else channel.wake ??= onWake(() => {
            clearAutoRetry(channel)
            schedule(channel)
          })
        }
      } else if (!channel.ready && !channel.syncing) {
        scheduleAutoRetry(channel)
      }
    })
  }

  async function loadOlder(id: SessionId) {
    const channel = channels.get(id)
    if (!channel?.ready || !channel.first || !channel.view.hasOlder ||
        channel.view.loadingOlder || channel.syncing || channel.view.loading || !connection) return
    const version = channel.version
    channel.olderFailed = false
    publish(channel, { loadingOlder: true, olderFailed: false, error: null })
    try {
      const throughSeq = channel.through
      let beforeSeq = channel.first
      const pages = []
      // Stage the whole prepend so a split turn is replayed and anchored only once.
      // A failed batch leaves the original cursor intact for retry.
      while (pages.length < MAX_OLDER_PAGES) {
        const reply = await request(channel, version, { beforeSeq, throughSeq })
        if (!reply || !owns(channel, version)) return
        pages.push(reply)
        beforeSeq = reply.page.fromSeq
        if (!reply.page.hasOlder || !reply.page.partialStart) break
      }
      const { page } = pages[pages.length - 1]!
      const events = pages.reverse().flatMap(reply => reply.events)
      channel.projection.apply(events, true, page.hasOlder)
      channel.first = page.fromSeq
      publish(channel, {
        hasOlder: page.hasOlder, partialStart: page.partialStart, loadingOlder: false,
        incomplete: channel.view.incomplete || pages.some(reply => reply.page.gaps.length > 0)
      }, updateBody(channel))
      for (const reply of pages) reply.applied()
    } catch (error) {
      if (owns(channel, version)) fail(channel, error, true)
    }
  }

  function liveChannel(id: SessionId) {
    const channel = channels.get(id)
    return channel?.registered && channel.live && !archived.has(id) &&
      connection === client.getConnectionSnapshot() ? channel : undefined
  }

  return {
    approvalTrace(id: SessionId, requestId: string) {
      return liveChannel(id)?.approvalTraces.get(requestId)
    },
    approvalsReady(id: SessionId) {
      const channel = liveChannel(id)
      return !!channel?.ready && !channel.syncing && !channel.view.loading && !channel.queued.size && channel.missed <= channel.cursor
    },
    recheckApprovals(id: SessionId) {
      const channel = liveChannel(id)
      if (!channel) return
      // Drop all authority immediately. Only the next live snapshot may
      // restore actionable requests. Never replay an approval as a retry.
      suspend(channel, true)
      schedule(channel)
    },
    retainHistory(id: SessionId, mode: 'live' | 'readonly', followsTail?: () => boolean) {
      if (host.removed(id)) return () => {}
      const channel = channels.get(id) ?? new Channel(id)
      channels.set(id, channel)
      const counter = mode === 'live' ? 'live' : 'readers'
      if (followsTail) channel.followers.add(followsTail)
      channel[counter]++
      schedule(channel)
      let released = false
      return () => {
        if (released || channels.get(id) !== channel) return
        released = true
        if (followsTail) channel.followers.delete(followsTail)
        channel[counter]--
        if (channel.active && (!channel.retained || (!channel.live && channel.registered))) {
          suspend(channel, true)
          if (channel.retained) schedule(channel)
        }
      }
    },
    loadOlder,
    async retryHistory(id: SessionId) {
      const channel = channels.get(id)
      if (!channel?.active || channel.syncing) return
      if (channel.olderFailed) await loadOlder(id)
      else {
        clearAutoRetry(channel, true)
        await sync(channel)
      }
    },
    setHistoryConnected(connected: boolean) {
      const next = connected ? client.getConnectionSnapshot() : undefined
      if (connection === next) return
      connection = next
      for (const channel of channels.values()) {
        // Keep approvals rendered across transient disconnects; channel.ready = false
        // still blocks approve() until the next live subscribe replaces them atomically.
        if (channel.active) suspend(channel, false, true)
        if (next && channel.retained) schedule(channel)
      }
    },
    applyAgentEvent(envelope: AgentEventEnvelope, trace?: TraceContext) {
      const channel = liveChannel(envelope.sessionId)
      if (!isSessionAgentEvent(envelope.event)) {
        // An unknown live event cannot certify continuity. Only history can resolve the gap.
        if (channel && Number.isSafeInteger(envelope.seq) && envelope.seq > channel.cursor) {
          channel.missed = Math.max(channel.missed, envelope.seq)
          schedule(channel)
        }
        return
      }
      const delivery = { envelope, trace }
      if (!channel || !Number.isSafeInteger(envelope.seq) || envelope.seq <= channel.cursor ||
          channel.queued.has(envelope.seq)) return observe(delivery, 'dropped')
      const current = host.current(channel.id)
      if (current?.workspaceId && current.workspaceId !== envelope.workspaceId) return observe(delivery, 'dropped')
      if (channel.queued.size >= MAX_QUEUED_FRAMES) {
        channel.missed = Math.max(channel.missed, envelope.seq)
        schedule(channel)
        return observe(delivery, 'dropped')
      }
      channel.queued.set(envelope.seq, delivery)
      if (!channel.ready) {
        if (!channel.syncing) scheduleAutoRetry(channel)
        return
      }
      if (channel.syncing || !current) return
      if (envelope.seq !== channel.cursor + 1) schedule(channel)
      else {
        const model = consumeQueued(channel, current)
        publish(channel, { configReady: channel.registered && !channel.queued.size && channel.missed <= channel.cursor },
          updateBody(channel, model))
      }
    },
    notifyHistoryGap(id: SessionId, seq: number) {
      const channel = liveChannel(id)
      if (!channel || !Number.isSafeInteger(seq) || seq <= channel.cursor) return
      channel.missed = Math.max(channel.missed, seq)
      schedule(channel)
    },
    seed(session: SessionRecord) {
      const id = session.sessionId
      const wasArchived = archived.has(id)
      if (session.management === 'archived') archived.add(id)
      else archived.delete(id)
      const channel = channels.get(id)
      if (channel && wasArchived !== archived.has(id)) {
        if (channel.active) suspend(channel, true)
        if (channel.retained) schedule(channel)
      }
    },
    remove(id: SessionId) {
      const channel = channels.get(id)
      if (channel) {
        clearAutoRetry(channel, true)
        if (channel.active) suspend(channel, true)
      }
      channels.delete(id)
      archived.delete(id)
    },
    reset() {
      for (const channel of channels.values()) {
        clearAutoRetry(channel, true)
        if (channel.active) suspend(channel, true)
      }
      channels.clear()
      archived.clear()
      connection = undefined
    }
  }
}
