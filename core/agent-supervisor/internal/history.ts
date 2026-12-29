import {
  createHarborError, err, ok, type AgentKind, type AgentStatus, type BotId, type IEventBus,
  type ISessionStorage, type Result, type SessionId, type SessionRecord, type WorkspaceId
} from '@harbor/contracts'

// Walk only indexed finishes after the latest start. A late finish can
// otherwise hide the current outcome or settle a different turn.
export function latestTurn(storage: Pick<ISessionStorage, 'latestAgentEvent'>, id: string,
  through = Number.MAX_SAFE_INTEGER) {
  const start = storage.latestAgentEvent(id, 'turn.started', through)
  let end = storage.latestAgentEvent(id, 'turn.finished', through)
  if (start?.event.type !== 'turn.started') return { start, end, stale: false }
  let stale = false
  while (end && end.seq > start.seq && end.seq <= through) {
    if (end.event.type === 'turn.finished' && end.event.turnId === start.event.turnId) {
      return { start, end, stale: false }
    }
    stale = true
    through = end.seq - 1
    end = storage.latestAgentEvent(id, 'turn.finished', through)
  }
  return { start, end: undefined, stale }
}

export const DEFAULT_DISPATCH_READ_LIMIT = 32_768
export const MAX_DISPATCH_PAGE_LIMIT = 131_072

export interface AgentTurnSummary {
  readonly sessionId: SessionId
  readonly workspaceId: WorkspaceId
  readonly title: string
  readonly agentKind: AgentKind | null
  readonly status: AgentStatus
  readonly createdBySessionId: SessionId | null
  readonly createdByBotId: BotId | null
  readonly turnId: string | null
  readonly outcome?: 'completed' | 'interrupted' | 'failed'
  readonly userPrompt: string | null
  readonly assistantReply: string
  readonly toolCount: number
  readonly pendingApprovals: number
  readonly errorMessage?: string
  readonly historyIncomplete?: boolean
  readonly lastSeq: number
}

export interface DispatchSummaryOptions {
  readonly fromSeq: number
  readonly throughSeq?: number
  readonly dispatchId?: string
  readonly offset?: number
  readonly limit?: number
}

export interface AgentDispatchSummary extends AgentTurnSummary {
  readonly totalChars: number
  readonly truncated: boolean
  readonly offset?: number
  readonly limit?: number
  readonly nextOffset?: number | null
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function safePrefix(input: string, maxLen: number): string {
  if (maxLen <= 0 || input.length === 0) return ''
  if (input.length <= maxLen) return input
  let end = maxLen
  if (isHighSurrogate(input.charCodeAt(end - 1)) && isLowSurrogate(input.charCodeAt(end))) {
    end -= 1
  }
  return end > 0 ? input.slice(0, end) : ''
}

function safeSuffix(input: string, maxLen: number): string {
  if (maxLen <= 0 || input.length === 0) return ''
  if (input.length <= maxLen) return input
  let start = input.length - maxLen
  if (start > 0 && isLowSurrogate(input.charCodeAt(start)) && isHighSurrogate(input.charCodeAt(start - 1))) {
    start += 1
  }
  return start < input.length ? input.slice(start) : ''
}

// The window starts at the requested UTF-16 offset and includes up to two lookahead units.
// Skip a trailing surrogate at the start. Even a one-unit page must return a whole pair.
export function dispatchTextPage(window: string, start: number, limit: number, totalChars: number) {
  const skip = isLowSurrogate(window.charCodeAt(0)) ? 1 : 0
  const offset = Math.min(start + skip, totalChars)
  const text = window.slice(skip)
  const pair = isHighSurrogate(text.charCodeAt(0)) && isLowSurrogate(text.charCodeAt(1))
  const assistantReply = safePrefix(text, limit === 1 && pair ? 2 : limit)
  const end = offset + assistantReply.length
  return {
    assistantReply,
    totalChars,
    truncated: offset > 0 || end < totalChars,
    offset,
    limit,
    nextOffset: end < totalChars ? end : null
  }
}

export function createTurnReader(
  storage: ISessionStorage,
  eventBus: IEventBus,
  pendingApprovalCount: (id: SessionId) => number
) {
  function config(id: SessionId, throughSeq?: number) {
    const launch = storage.getSession(id)?.launch
    const latest = storage.latestAgentEvent(id, 'config.updated', throughSeq)
    if (launch?.switchedAtSeq && (latest?.seq ?? 0) < launch.switchedAtSeq) {
      if (!launch.configSeq) return []
      const saved = storage.latestAgentEvent(id, undefined, launch.configSeq)
      // Permissions follow the current session. Never offer a prior engine's higher mode on return.
      return saved?.seq === launch.configSeq && saved.event.type === 'config.updated'
        ? saved.event.options.filter(option => option.id !== 'mode')
        : []
    }
    return latest?.event.type === 'config.updated' ? latest.event.options : []
  }

  function commands(id: SessionId, throughSeq?: number) {
    const latest = storage.latestAgentEvent(id, 'commands.updated', throughSeq)
    if ((latest?.seq ?? 0) < (storage.getSession(id)?.launch?.switchedAtSeq ?? 0)) return []
    const event = latest?.event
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
    let outcome: 'completed' | 'interrupted' | 'failed' | undefined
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
        else if (event.type === 'turn.finished') {
          outcome = event.outcome
          errorMessage = event.errorMessage
        }
      }
      if (cursor === undefined || page.toSeq <= cursor || !page.hasNewer) break
      cursor = page.toSeq
    }
    return ok({
      sessionId, workspaceId: session.workspaceId, title: session.title, agentKind: session.agentKind,
      createdBySessionId: session.createdBySessionId ?? null,
      status: session.status, createdByBotId: session.createdByBotId ?? null,
      turnId: turn?.turnId ?? null, userPrompt: turn?.userPrompt ?? null,
      ...(outcome ? { outcome } : {}),
      assistantReply: chunks.join('').trim(), toolCount, pendingApprovals: pendingApprovalCount(sessionId),
      ...(incomplete ? { historyIncomplete: true } : {}),
      ...(errorMessage ? { errorMessage } : {}), lastSeq: throughSeq
    })
  }

  function readDispatchSummary(
    id: SessionId,
    options: DispatchSummaryOptions
  ): Result<AgentDispatchSummary> {
    const session = storage.getSession(id)
    if (!session) return err(createHarborError('NOT_FOUND', 'Session not found: ' + id))
    const lastSeq = storage.lastAgentSeq(id)
    const throughSeq = options.throughSeq !== undefined ? Math.min(options.throughSeq, lastSeq) : lastSeq
    const afterStart = Math.max(0, options.fromSeq - 1)
    const pageOffset =
      options.offset !== undefined ? Math.max(0, Math.trunc(options.offset)) : undefined
    const minLimit = pageOffset !== undefined ? 1 : 256
    const maxChars = Math.min(
      MAX_DISPATCH_PAGE_LIMIT,
      Math.max(minLimit, options.limit ?? DEFAULT_DISPATCH_READ_LIMIT)
    )

    let firstPrompt: string | null = null
    let lastTurnId: string | null = null
    let outcome: 'completed' | 'interrupted' | 'failed' | undefined
    let errorMessage: string | undefined
    let toolCount = 0
    let incomplete = false

    let activeTurnWithText: string | null = null
    let hasEmittedTurnText = false

    // Bounded streaming collector (O(maxChars) memory regardless of log size).
    let totalChars = 0
    let headBuf = ''
    let tailBuf = ''
    let windowBuf = ''
    const windowStart = pageOffset ?? 0
    const windowEnd = windowStart + maxChars + 2

    const appendText = (piece: string) => {
      if (!piece) return
      const pieceStart = totalChars
      const pieceEnd = pieceStart + piece.length
      totalChars = pieceEnd

      if (pageOffset !== undefined) {
        if (pieceEnd <= windowStart || pieceStart >= windowEnd) return
        const sliceFrom = Math.max(0, windowStart - pieceStart)
        const sliceTo = Math.min(piece.length, windowEnd - pieceStart)
        if (sliceTo > sliceFrom) {
          windowBuf += piece.slice(sliceFrom, sliceTo)
        }
        return
      }

      if (headBuf.length < maxChars) {
        const needed = maxChars - headBuf.length
        headBuf += piece.length <= needed ? piece : piece.slice(0, needed)
      }
      if (totalChars > maxChars) {
        if (piece.length >= maxChars) {
          tailBuf = piece.slice(piece.length - maxChars)
        } else {
          const combined = (tailBuf || headBuf) + piece
          tailBuf =
            combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined
        }
      }
    }

    let cursor = afterStart
    while (cursor < throughSeq) {
      const page = storage.readAgentHistory(id, {
        afterSeq: cursor,
        throughSeq,
        limit: 500,
        maxBytes: 2 * 1024 * 1024
      })
      if (page.gaps.length > 0) incomplete = true
      for (const { event } of page.events) {
        if (event.type === 'turn.started') {
          lastTurnId = event.turnId
          outcome = undefined
          errorMessage = undefined
          if (firstPrompt === null && event.userPrompt) {
            firstPrompt = event.userPrompt
          }
        } else if (event.type === 'message.delta' && event.role === 'assistant' && event.delta) {
          if (lastTurnId === null) lastTurnId = event.turnId
          if (activeTurnWithText !== null && activeTurnWithText !== event.turnId && hasEmittedTurnText) {
            appendText('\n\n---\n\n')
          }
          activeTurnWithText = event.turnId
          hasEmittedTurnText = true
          appendText(event.delta)
        } else if (event.type === 'tool.started') {
          toolCount += 1
        } else if (event.type === 'turn.finished') {
          if (lastTurnId !== null && lastTurnId !== event.turnId) continue
          lastTurnId = event.turnId
          outcome = event.outcome
          errorMessage = event.errorMessage
        }
      }
      if (page.toSeq <= cursor || !page.hasNewer) break
      cursor = page.toSeq
    }

    if (pageOffset !== undefined) {
      return ok({
        sessionId: id,
        workspaceId: session.workspaceId,
        title: session.title,
        agentKind: session.agentKind,
        createdBySessionId: session.createdBySessionId ?? null,
        status: session.status,
        createdByBotId: session.createdByBotId ?? null,
        turnId: lastTurnId,
        ...(outcome ? { outcome } : {}),
        userPrompt: firstPrompt,
        ...dispatchTextPage(windowBuf, pageOffset, maxChars, totalChars),
        toolCount,
        pendingApprovals: pendingApprovalCount(id),
        ...(incomplete ? { historyIncomplete: true } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        lastSeq: throughSeq
      })
    }

    if (totalChars <= maxChars) {
      const trimmed = headBuf.trim()
      return ok({
        sessionId: id,
        workspaceId: session.workspaceId,
        title: session.title,
        agentKind: session.agentKind,
        createdBySessionId: session.createdBySessionId ?? null,
        status: session.status,
        createdByBotId: session.createdByBotId ?? null,
        turnId: lastTurnId,
        ...(outcome ? { outcome } : {}),
        userPrompt: firstPrompt,
        assistantReply: trimmed,
        totalChars: trimmed.length,
        truncated: false,
        toolCount,
        pendingApprovals: pendingApprovalCount(id),
        ...(incomplete ? { historyIncomplete: true } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        lastSeq: throughSeq
      })
    }

    // Head (~12 KB) + smart truncation banner + Tail (~20 KB), strictly <= maxChars.
    const rawHeadBudget = Math.max(64, Math.floor((maxChars * 12) / 32) - 120)
    const headPart = safePrefix(headBuf, rawHeadBudget)
    const dispatchFlag = options.dispatchId ? ` --dispatch ${options.dispatchId}` : ''
    const placeholderNotice = `\n\n...[Truncated ${totalChars} chars total. Read segments with: harbor worker read${dispatchFlag} --offset ${headPart.length} --limit ${DEFAULT_DISPATCH_READ_LIMIT} --json]...\n\n`
    const tailBudget = Math.max(64, maxChars - headPart.length - placeholderNotice.length - 16)
    const tailPart = safeSuffix(tailBuf, tailBudget)
    const omitted = Math.max(0, totalChars - headPart.length - tailPart.length)
    const banner = `\n\n...[Truncated ${omitted} of ${totalChars} chars. Read middle segments with: harbor worker read${dispatchFlag} --offset ${headPart.length} --limit ${DEFAULT_DISPATCH_READ_LIMIT} --json]...\n\n`
    const finalTail =
      headPart.length + banner.length + tailPart.length <= maxChars
        ? tailPart
        : safeSuffix(tailPart, Math.max(0, maxChars - headPart.length - banner.length))
    const combined = `${headPart}${banner}${finalTail}`

    return ok({
      sessionId: id,
      workspaceId: session.workspaceId,
      title: session.title,
      agentKind: session.agentKind,
      createdBySessionId: session.createdBySessionId ?? null,
      status: session.status,
      createdByBotId: session.createdByBotId ?? null,
      turnId: lastTurnId,
      ...(outcome ? { outcome } : {}),
      userPrompt: firstPrompt,
      assistantReply: combined,
      totalChars,
      truncated: true,
      nextOffset: headPart.length,
      toolCount,
      pendingApprovals: pendingApprovalCount(id),
      ...(incomplete ? { historyIncomplete: true } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      lastSeq: throughSeq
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
        (afterSeq > 0 && (latestTurn(storage, id).end?.seq ?? 0) > afterSeq)) {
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
          if ((event.type === 'turn.finished' && seq > afterSeq && latestTurn(storage, id).end?.seq === seq) ||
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

  return { config, commands, readLatestSummary, readDispatchSummary, waitForIdle, dispose }
}
