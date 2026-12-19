import {
  createHarborError, err, ok, type AgentKind, type AgentStatus, type BotId, type IEventBus,
  type ISessionStorage, type Result, type SessionId, type SessionRecord, type WorkspaceId
} from '@harbor/contracts'

export interface AgentTurnSummary {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly agentKind: AgentKind | null
  readonly status: AgentStatus
  readonly createdBySessionId: SessionId | null
  readonly createdByBotId: BotId | null
  readonly turnId: string | null
  readonly userPrompt: string | null
  readonly assistantReply: string
  readonly toolCount: number
  readonly pendingApprovals: number
  readonly errorMessage?: string
  readonly historyIncomplete?: boolean
  readonly lastSeq: number
}

export function createTurnReader(
  storage: ISessionStorage,
  eventBus: IEventBus,
  pendingApprovalCount: (id: SessionId) => number
) {
  function config(id: SessionId, throughSeq?: number) {
    const event = storage.latestAgentEvent(id, 'config.updated', throughSeq)?.event
    return event?.type === 'config.updated' ? event.options : []
  }

  function commands(id: SessionId, throughSeq?: number) {
    const event = storage.latestAgentEvent(id, 'commands.updated', throughSeq)?.event
    return event?.type === 'commands.updated' ? event.commands : []
  }

  function summary(session: SessionRecord, throughSeq=storage.lastAgentSeq(session.sessionId)): Result<AgentTurnSummary> {
    const { sessionId } = session

    const start = storage.latestAgentEvent(sessionId, 'turn.started', throughSeq)
    const turn = start?.event.type === 'turn.started' ? start.event : undefined
    const chunks: string[] = []
    let replyBytes = 0
    let toolCount = 0
    let errorMessage: string | undefined
    let incomplete = false
    const tooLarge = () => err(createHarborError(
      'BACKPRESSURE', 'Turn summary too large. Read agent.history in pages.'
    ))
    // Only page through the latest Turn at a fixed high-water mark. For a hook
    // without turn boundaries, inspect just the tail instead of the whole log.
    let cursor = start?.seq
    while (cursor === undefined || cursor < throughSeq) {
      const page = storage.readAgentHistory(sessionId, { throughSeq, afterSeq: cursor, limit: 500, maxBytes: 2 * 1024 * 1024 })
      if (page.gaps.some(gap => gap.reason === 'oversized')) return tooLarge()
      if (page.gaps.length || (cursor === undefined && page.hasOlder)) incomplete = true
      for (const { event } of page.events) {
        if (turn && 'turnId' in event && event.turnId !== turn.turnId) continue
        if (event.type === 'message.delta' && event.role === 'assistant') {
          replyBytes += Buffer.byteLength(event.delta)
          if (replyBytes > 2 * 1024 * 1024) return tooLarge()
          chunks.push(event.delta)
        } else if (event.type === 'tool.started') toolCount++
        else if (event.type === 'turn.finished') errorMessage = event.errorMessage
      }
      if (cursor === undefined || page.toSeq <= cursor || !page.hasNewer) break
      cursor = page.toSeq
    }
    return ok({
      sessionId, workspaceId: session.workspaceId, title: session.title, agentKind: session.agentKind,
      createdBySessionId: session.createdBySessionId ?? null,
      status: session.status, createdByBotId: session.createdByBotId ?? null,
      turnId: turn?.turnId ?? null, userPrompt: turn?.userPrompt ?? null,
      assistantReply: chunks.join('').trim(), toolCount, pendingApprovals: pendingApprovalCount(sessionId),
      ...(incomplete ? { historyIncomplete: true } : {}),
      ...(errorMessage ? { errorMessage } : {}), lastSeq: throughSeq
    })
  }

  function readLatestSummary(id: SessionId,throughSeq?:number): Result<AgentTurnSummary> {
    const session = storage.getSession(id)
    return session ? summary(session,throughSeq) : err(createHarborError('NOT_FOUND', 'Session not found: ' + id))
  }

  const waits = new Set<() => void>()
  let disposed = false
  const cancelled = () => err(createHarborError('CANCELLED', 'Supervisor disposed'))

  async function waitForIdle(
    id: SessionId,
    { afterSeq = 0, timeoutMs = 180_000 }: { readonly afterSeq?: number; readonly timeoutMs?: number } = {}
  ): Promise<Result<AgentTurnSummary>> {
    if (disposed) return cancelled()
    const settled = (status: AgentStatus) => status === 'waiting_approval' || status === 'waiting_input' ||
      status === 'error' || status === 'exited' || status === 'dormant' || (afterSeq === 0 && status === 'idle')

    // Both the state snapshot and subscribing are synchronous. Nothing can publish between them.
    const current = storage.getSession(id)
    if (!current) return err(createHarborError('NOT_FOUND', 'Session not found: ' + id))
    if (settled(current.status) ||
        (afterSeq > 0 && (storage.latestAgentEvent(id, 'turn.finished')?.seq ?? 0) > afterSeq)) {
      return summary(current)
    }

    return new Promise<Result<AgentTurnSummary>>((resolve, reject) => {
      const cancel = () => finish(cancelled())
      // turn.finished and status/exit can arrive in the same batch. Read once after it drains.
      const finish = (result?: Result<AgentTurnSummary>) => {
        if (!waits.delete(cancel)) return
        clearTimeout(timer)
        unsubscribe()
        try {
          resolve(result ?? readLatestSummary(id))
        } catch (cause) {
          reject(cause)
        }
      }
      waits.add(cancel)
      const timer = setTimeout(() => {
        finish(err(createHarborError('TIMEOUT', `Timed out after ${timeoutMs}ms waiting for session ${id}`)))
      }, timeoutMs)
      timer.unref?.()

      const unsubscribe = eventBus.subscribe(ev => {
        if (ev.kind === 'agent' && ev.payload.sessionId === id) {
          const { event, seq } = ev.payload
          if ((event.type === 'turn.finished' && seq > afterSeq) ||
              event.type === 'approval.requested' ||
              (event.type === 'agent.exited' && event.confirmed) ||
              (event.type === 'session.status' && settled(event.status))) {
            queueMicrotask(finish)
          }
        } else if (ev.kind === 'session' &&
            (ev.payload.type === 'session.exited' || ev.payload.type === 'session.removed') &&
            ev.payload.sessionId === id) {
          queueMicrotask(finish)
        }
      })
    })
  }

  function dispose() {
    disposed = true
    for (const cancel of waits) cancel()
  }

  return { config, commands, readLatestSummary, waitForIdle, dispose }
}
